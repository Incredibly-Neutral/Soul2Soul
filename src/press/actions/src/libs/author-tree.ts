// ============================================================================
// Optional author-tree item-text loader for press actions.
//
// Fail-open: a press read tries this fast path only when there are enough
// entries to amortise one CAR export, and always falls back to catFile per
// item. Nothing here throws to callers; every failure resolves to null.
// ============================================================================

import {
  AUTHOR_TREE_FORMAT,
  parseCidString,
  resolveAuthorTreeBranchFromCar,
  type ResolvedAuthorTreeBranch,
} from '@s2s/soul2soul-shared/lit-actions';
import { evmRead } from './evm';
import { fetchWithTimeout } from './helpers';
import { catFile } from './ipfs.factory';
import { decodeContentItemLeaf } from './unixfs';

/** Minimum entries before an action pays for one author-tree CAR export. */
export const AUTHOR_TREE_MIN_ENTRIES = 4;

/** ERC-165 interface id of IS2SRecordsModuleV0_1. */
export const S2S_RECORDS_MODULE_INTERFACE_ID = '0xebd94196';

const RECORDS_TREE_KEY = 'tree';
const SENTINEL = '0x0000000000000000000000000000000000000001';
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const PAGE_SIZE = 100;
const MAX_PAGES = 32;
const CAR_EXPORT_TIMEOUT_MS = 30_000;

const GET_MODULES_ABI = [
  'function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)',
];
const SUPPORTS_INTERFACE_ABI = [
  'function supportsInterface(bytes4 interfaceId) view returns (bool)',
];
const GET_RECORD_ABI = ['function getRecord(string key) view returns (string value)'];

export interface TreeItemEntry {
  genesis: string;
  author: string;
  cid: string;
}

export type TreeItemLoader = (entry: TreeItemEntry) => Promise<string | null>;

interface AuthorTreeRecord {
  format: typeof AUTHOR_TREE_FORMAT;
  root: string;
  branches: Record<string, string>;
  updated: string;
}

const isAddress = (value: unknown): value is string =>
  typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value);

const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

const isZeroish = (value: unknown): boolean =>
  !isAddress(value) || sameAddress(value, ZERO_ADDRESS) || sameAddress(value, SENTINEL);

const isTrueAnswer = (value: unknown): boolean =>
  value === true || value === 'true' || value === 1 || value === '1';

const plainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const canonicalCidOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string' || value.trim() === '' || /\s/.test(value)) return null;
  try {
    return parseCidString(value).toString();
  } catch {
    return null;
  }
};

const redactUrls = (message: string): string => message.replace(/https?:\/\/\S+/g, '<url>');

const errorSummary = (error: unknown): string =>
  redactUrls(error instanceof Error ? error.message : String(error));

const validCidString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '' && !/\s/.test(value);

interface Utf8Decoder {
  decode(bytes: Uint8Array): string;
}

let utf8Decoder: Utf8Decoder | undefined;

function decodeUtf8Fallback(bytes: Uint8Array): string {
  const out: string[] = [];
  let i = 0;
  const continuation = (min: number, max: number): number => {
    if (i >= bytes.length) throw new Error('invalid UTF-8 in author tree item');
    const byte = bytes[i++];
    if (byte < min || byte > max) throw new Error('invalid UTF-8 in author tree item');
    return byte;
  };
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out.push(String.fromCharCode(b0));
      continue;
    }
    let codePoint: number;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = continuation(0x80, 0xbf);
      codePoint = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      const b1 = continuation(b0 === 0xe0 ? 0xa0 : 0x80, b0 === 0xed ? 0x9f : 0xbf);
      const b2 = continuation(0x80, 0xbf);
      codePoint = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      const b1 = continuation(b0 === 0xf0 ? 0x90 : 0x80, b0 === 0xf4 ? 0x8f : 0xbf);
      const b2 = continuation(0x80, 0xbf);
      const b3 = continuation(0x80, 0xbf);
      codePoint = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
    } else {
      throw new Error('invalid UTF-8 in author tree item');
    }
    out.push(String.fromCodePoint(codePoint));
  }
  return out.join('');
}

function decodeItemUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    utf8Decoder ??= new TextDecoder('utf-8', { fatal: true });
    try {
      return utf8Decoder.decode(bytes);
    } catch {
      throw new Error('invalid UTF-8 in author tree item');
    }
  }
  return decodeUtf8Fallback(bytes);
}

function parseTreeRecord(raw: unknown): AuthorTreeRecord | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!plainObject(parsed)) return null;
  if (parsed.format !== AUTHOR_TREE_FORMAT) return null;
  if (!validCidString(parsed.root)) return null;
  if (!plainObject(parsed.branches)) return null;
  const branches: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed.branches)) {
    if (name.trim() === '' || name.includes('/')) return null;
    if (!validCidString(value)) return null;
    branches[name] = value;
  }
  if (typeof parsed.updated !== 'string' || parsed.updated.trim() === '') return null;
  return {
    format: AUTHOR_TREE_FORMAT,
    root: parsed.root,
    branches,
    updated: parsed.updated,
  };
}

function readPage(raw: unknown): { list: string[]; next: unknown } | null {
  if (!Array.isArray(raw) || raw.length < 2) return null;
  if (!Array.isArray(raw[0])) return null;
  const list = raw[0].filter(isAddress);
  return { list, next: raw[1] };
}

/**
 * Build a per-invocation item-text loader for one publication.
 *
 * Module resolution is cached per author Safe; a branch CAR is fetched at most
 * once per (author, publication) for this loader's lifetime, and a failed load
 * stays a negative result for the rest of the invocation.
 */
export function createAuthorTreeLoader(
  publication: string,
  gateway: string | undefined,
  rpcs?: string[],
): TreeItemLoader {
  const modulePromises = new Map<string, Promise<string | null>>();
  const recordPromises = new Map<string, Promise<AuthorTreeRecord | null>>();
  const branchPromises = new Map<string, Promise<ResolvedAuthorTreeBranch | null>>();
  const warned = new Set<string>();

  const warnOnce = (key: string, message: string): void => {
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(message);
  };

  const resolveRecordsModule = async (safe: string): Promise<string | null> => {
    try {
      const enabled: string[] = [];
      let cursor: unknown = SENTINEL;
      for (let page = 0; page < MAX_PAGES; page++) {
        const raw: unknown = await evmRead(
          'L2',
          safe,
          GET_MODULES_ABI,
          'getModulesPaginated',
          [cursor, PAGE_SIZE],
          rpcs,
        );
        const decoded = readPage(raw);
        if (!decoded) return null;
        for (const module of decoded.list) {
          if (!enabled.some((seen) => sameAddress(seen, module))) enabled.push(module);
        }
        if (isZeroish(decoded.next)) break;
        if (decoded.list.length === 0) break;
        cursor = decoded.next;
      }
      if (enabled.length === 0) return null;

      const answers = await Promise.all(
        enabled.map(async (module) => {
          try {
            return isTrueAnswer(
              await evmRead(
                'L2',
                module,
                SUPPORTS_INTERFACE_ABI,
                'supportsInterface',
                [S2S_RECORDS_MODULE_INTERFACE_ID],
                rpcs,
              ),
            );
          } catch {
            return false;
          }
        }),
      );
      const claimants = enabled.filter((_, index) => answers[index]);
      if (claimants.length !== 1) return null;
      return claimants[0];
    } catch {
      return null;
    }
  };

  const moduleFor = (safe: string): Promise<string | null> => {
    const key = safe.toLowerCase();
    let pending = modulePromises.get(key);
    if (!pending) {
      pending = resolveRecordsModule(safe);
      modulePromises.set(key, pending);
    }
    return pending;
  };

  const recordFor = (safe: string): Promise<AuthorTreeRecord | null> => {
    const key = safe.toLowerCase();
    let pending = recordPromises.get(key);
    if (!pending) {
      pending = (async () => {
        const module = await moduleFor(safe);
        if (!module) return null;
        try {
          const raw: unknown = await evmRead(
            'L2',
            module,
            GET_RECORD_ABI,
            'getRecord',
            [RECORDS_TREE_KEY],
            rpcs,
          );
          return parseTreeRecord(raw);
        } catch {
          return null;
        }
      })();
      recordPromises.set(key, pending);
    }
    return pending;
  };

  const branchFor = (
    safe: string,
    publicationName: string,
  ): Promise<ResolvedAuthorTreeBranch | null> => {
    const key = `${safe.toLowerCase()}\n${publicationName}`;
    let pending = branchPromises.get(key);
    if (!pending) {
      pending = (async () => {
        const record = await recordFor(safe);
        if (!record) return null;
        const rawBranch = record.branches[publicationName];
        if (!rawBranch) return null;
        const branchCid = canonicalCidOrNull(rawBranch);
        if (!branchCid) return null;
        try {
          if (typeof gateway !== 'string' || gateway.trim() === '') {
            throw new Error('gateway missing');
          }
          const url = `${gateway}/api/v0/dag/export?arg=${branchCid}`;
          const response = await fetchWithTimeout(url, { method: 'POST' }, CAR_EXPORT_TIMEOUT_MS);
          if (!response.ok) {
            throw new Error(`HTTP ${String(response.status)}`);
          }
          const bytes = new Uint8Array(await response.arrayBuffer());
          return resolveAuthorTreeBranchFromCar(bytes, publicationName, {
            expectedRoot: branchCid,
          });
        } catch (error) {
          warnOnce(
            `branch:${key}`,
            `author tree: branch CAR load failed for ${publicationName} (${branchCid}): ${errorSummary(error)}`,
          );
          return null;
        }
      })();
      branchPromises.set(key, pending);
    }
    return pending;
  };

  return async (entry: TreeItemEntry | null | undefined): Promise<string | null> => {
    try {
      if (
        !entry ||
        typeof entry.genesis !== 'string' ||
        typeof entry.author !== 'string' ||
        typeof entry.cid !== 'string' ||
        entry.genesis === '' ||
        entry.author === '' ||
        entry.cid === ''
      ) {
        return null;
      }
      const branch = await branchFor(entry.author, publication);
      if (!branch) return null;
      const entryCid = canonicalCidOrNull(entry.cid);
      if (!entryCid) return null;
      const entryGenesis = entry.genesis.toLowerCase();

      let itemCid: string | null = null;
      for (const collection of branch.collections) {
        for (const item of collection.items) {
          if (item.genesis.toLowerCase() !== entryGenesis) continue;
          const canonical = canonicalCidOrNull(item.cid);
          if (canonical !== entryCid) continue;
          itemCid = canonical;
          break;
        }
        if (itemCid) break;
      }
      if (!itemCid) return null;

      if (!branch.block(itemCid)) return null;
      const bytes = decodeContentItemLeaf(branch.blocks, itemCid);
      return decodeItemUtf8(bytes);
    } catch (error) {
      warnOnce(
        `item:${String(entry?.author).toLowerCase()}:${String(entry?.genesis)}:${String(entry?.cid)}`,
        `author tree: item ${String(entry?.genesis)} not readable from tree: ${errorSummary(error)}`,
      );
      return null;
    }
  };
}

/**
 * Try the optional tree loader for one entry, then fall back to catFile.
 * The fallback is per item: a tree miss never drops the entry.
 */
export async function readItemTextWithFallback(
  entry: TreeItemEntry,
  gateway: string,
  loader?: TreeItemLoader,
): Promise<string> {
  if (loader) {
    try {
      const text = await loader(entry);
      if (typeof text === 'string') return text;
    } catch {
      // fail open to the content-addressed read below
    }
  }
  return catFile(gateway, entry.cid);
}
