// ============================================================================
// Automatic author-tree writes after a landed offer.
//
// An offer that lands on-chain is the fact the command promises. The author
// tree is a follow-up: read the publication's config record, fetch its mapping,
// match the offered item against every configured collection, merge one leaf
// under each matching collection in the publication branch, rebuild the tree
// nodes, write the `tree` record and prove it. Nothing here uploads or rebuilds
// the content item — the leaf points at the CID the offer anchored.
//
// Every failure after the offer is fail-open: a warning, no tree outcome, and
// the offer still succeeds. A multisig Safe returns `pending-safe` with the
// `setRecord` call, exactly as `writeAuthorRecord` already does.
// ============================================================================

import type { Address, Hex } from 'viem';
import {
  bodyForKey,
  readAuthorTree,
  type AnyS2SContentItem,
  type ParsedNote,
} from '@s2s/soul2soul-shared';

import type { SafeRunnerHandle } from '../adapters/tx-runner';
import {
  authorContractsFactory,
  defaultAuthorContractsSeam,
  type SafeOwners,
} from './author-contracts';
import {
  defaultRecordsSeam,
  requireInstalledRecords,
  resolveRecords,
  type RecordsCall,
} from './author-records';
import { writeAuthorRecord } from './record-write';
import type { CliConfig } from './config';
import type { CliContext } from './context';
import {
  commitTreeLeaves,
  parseTreeRecord,
  TREE_KEY,
  treeIngestDeps,
  treeItemKey,
  type TreePin,
  type TreeRecordWriteResult,
} from './tree';
import { describeError } from '../lib/errors';

/** The publication mapping record key on the publication's records module. */
const CONFIG_KEY = 'config';

/** One collection definition lifted from `mapping.templateConfig[].collections`. */
export interface CollectionDefinition {
  slug: string;
  filters?: unknown;
}

/** The item view fields the press `toBody` exposes, plus body fields when known. */
export type OfferItemView = Record<string, unknown>;

export interface OfferedTreeItem {
  publication: string;
  service: { configModule?: Address };
  author: Address;
  privateKey?: string;
  contentItem: AnyS2SContentItem;
  objectId: string;
  cid: string;
  parsed: Pick<ParsedNote, 'title' | 'slug' | 'custom'>;
}

export interface OfferTreeOutcome {
  branch: string;
  collections: string[];
  key: string;
  root: string;
  updated: string;
  state: 'written' | 'pending-safe';
  safeTxs?: RecordsCall[];
}

/** The seams one offer tree write needs; a test replaces the fields it needs. */
export interface OfferTreeDeps {
  resolveModule(author: Address, rpcUrl: string, ctx: CliContext): Promise<Address>;
  readRecord(opts: { module: Address; key: string; rpcUrl: string }): Promise<string | null>;
  readOwners(opts: { safe: Address; rpcUrl: string }): Promise<SafeOwners>;
  openRunner(opts: {
    config: CliConfig;
    privateKey: Hex;
    rpcUrl: string;
    safe: Address;
  }): Promise<Pick<SafeRunnerHandle, 'genericTx'>>;
  fetchConfig(ctx: CliContext, cid: string): Promise<unknown>;
  dagGet(ctx: CliContext, cid: string): Promise<unknown>;
  dagPut(ctx: CliContext, content: string, name: string): Promise<string>;
  pin?: TreePin;
  now(): number;
}

export function offerTreeDeps(
  ctx: CliContext,
  overrides: Partial<OfferTreeDeps> = {},
): OfferTreeDeps {
  return {
    resolveModule:
      overrides.resolveModule ??
      (async (author, rpcUrl) => {
        const readiness = {
          resolve: (opts: { safe: Address; rpcUrl: string }) =>
            resolveRecords(
              { ...opts, factory: authorContractsFactory(ctx.config) },
              defaultRecordsSeam,
            ),
          readEnabled: async (opts: { safe: Address; rpcUrl: string }) =>
            (await defaultAuthorContractsSeam.readEnabled(opts)).modules,
        };
        return requireInstalledRecords(author, rpcUrl, readiness);
      }),
    readRecord: overrides.readRecord ?? ((opts) => defaultRecordsSeam.record(opts)),
    readOwners: overrides.readOwners ?? ((opts) => defaultAuthorContractsSeam.readOwners(opts)),
    openRunner: overrides.openRunner ?? ((opts) => defaultAuthorContractsSeam.openRunner(opts)),
    fetchConfig: overrides.fetchConfig ?? ((innerCtx, cid) => innerCtx.ipfs.fetchFromKubo(cid)),
    dagGet: overrides.dagGet ?? ((innerCtx, cid) => innerCtx.ipfs.dagGet(cid)),
    dagPut: overrides.dagPut ?? ((innerCtx, content, name) => innerCtx.ipfs.dagPut(content, name)),
    ...(overrides.pin === undefined ? {} : { pin: overrides.pin }),
    now: overrides.now ?? (() => Math.floor(Date.now() / 1000)),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Lift the collection definitions out of a publication config. Returns null
 * when the config is not an object with `mapping.templateConfig[]`; a valid
 * config with no collections returns an empty list.
 */
export function collectionDefinitionsFromConfig(config: unknown): CollectionDefinition[] | null {
  if (!isPlainObject(config)) return null;
  const mapping = config.mapping;
  if (!isPlainObject(mapping)) return null;
  const templateConfig = mapping.templateConfig;
  if (!Array.isArray(templateConfig)) return null;

  const definitions: CollectionDefinition[] = [];
  for (const entry of templateConfig) {
    if (!isPlainObject(entry)) continue;
    const collections = entry.collections;
    if (!Array.isArray(collections)) continue;
    for (const candidate of collections) {
      if (!isPlainObject(candidate)) continue;
      const slug = candidate.slug;
      if (typeof slug !== 'string') continue;
      const trimmed = slug.trim();
      if (trimmed === '' || trimmed.includes('/')) continue;
      definitions.push({
        slug: trimmed,
        ...(candidate.filters === undefined ? {} : { filters: candidate.filters }),
      });
    }
  }
  return definitions;
}

/**
 * The press collection filter semantics: every filter object must match; each
 * key compares scalar equality, or membership when the item field is an array.
 * Undefined or empty filters match everything.
 */
export function collectionMatches(
  view: OfferItemView,
  collection: Pick<CollectionDefinition, 'filters'>,
): boolean {
  const filters = collection.filters;
  if (filters === undefined) return true;
  if (!Array.isArray(filters)) return false;
  return filters.every((filter) => {
    if (!isPlainObject(filter)) return false;
    return Object.entries(filter).every(([key, value]) => {
      const itemValue = view[key];
      return Array.isArray(itemValue) ? itemValue.includes(value) : itemValue === value;
    });
  });
}

/** Unique slugs whose any definition matches the item. */
export function matchingCollectionSlugs(
  definitions: readonly CollectionDefinition[],
  view: OfferItemView,
): string[] {
  const bySlug = new Map<string, CollectionDefinition[]>();
  for (const definition of definitions) {
    const existing = bySlug.get(definition.slug);
    if (existing === undefined) bySlug.set(definition.slug, [definition]);
    else existing.push(definition);
  }
  const matched: string[] = [];
  for (const [slug, entries] of bySlug) {
    if (entries.some((definition) => collectionMatches(view, definition))) matched.push(slug);
  }
  return matched;
}

/**
 * Build the flat view the press `toBody` exposes. For a plaintext item the
 * stored body carries title/slug/custom; for an encrypted item those are not
 * readable from the stored bytes, so the parsed note supplies them when known.
 */
export function buildOfferItemView(args: {
  contentItem: AnyS2SContentItem;
  objectId: string;
  cid: string;
  parsed?: Pick<ParsedNote, 'title' | 'slug' | 'custom'>;
}): OfferItemView {
  const item = args.contentItem;
  const p = item.public;
  const createdAt = 'createdAt' in p ? p.createdAt : undefined;
  const creationDate = 'creationDate' in p ? p.creationDate : createdAt;
  const modifiedDate = 'modifiedDate' in p ? p.modifiedDate : createdAt;
  const view: OfferItemView = {
    id: args.objectId,
    author: p.author,
    locale: p.locale,
    parent: p.parent,
    position: p.position,
    postType: p.postType,
    creationDate: String(creationDate),
    modifiedDate: String(modifiedDate),
    tags: p.tags,
    attributes: p.attributes,
    publication: p.publication,
    base: p.base,
    cid: args.cid,
    objectId: item.objectId,
    plaintextHash: p.plaintextHash,
    specVersion: p.specVersion,
    mediaType: p.mediaType,
  };

  if (!item.encryption) {
    const body = bodyForKey(item);
    if (typeof body === 'string') {
      try {
        const parsed = JSON.parse(body) as unknown;
        if (isPlainObject(parsed)) {
          if (parsed.title !== undefined) view.title = parsed.title;
          if (parsed.slug !== undefined) view.slug = parsed.slug;
          if (parsed.custom !== undefined) view.custom = parsed.custom;
          if (parsed.collection !== undefined) view.collection = parsed.collection;
          if (parsed.content !== undefined) view.content = parsed.content;
        }
      } catch {
        // A stored non-JSON plaintext body leaves title/slug/custom to the note.
      }
    }
  }
  if (view.title === undefined && args.parsed?.title !== undefined) {
    view.title = args.parsed.title;
  }
  if (view.slug === undefined && args.parsed?.slug !== undefined) {
    view.slug = args.parsed.slug;
  }
  if (view.custom === undefined && args.parsed?.custom !== undefined) {
    view.custom = args.parsed.custom;
  }
  return view;
}

/**
 * Merge one offered item into the author Safe's tree for every matching
 * collection. Never throws: any failure warns and returns undefined so a
 * landed offer stays an offer.
 */
export async function recordOfferedItemInTree(
  ctx: CliContext,
  input: OfferedTreeItem,
  overrides: Partial<OfferTreeDeps> = {},
): Promise<OfferTreeOutcome | undefined> {
  const warn = (reason: string) => {
    ctx.out.warn(`the offer landed but the author tree was not updated — ${reason}`);
  };
  try {
    if (!input.service.configModule) {
      warn('the publication has no config records module');
      return undefined;
    }
    const rpcUrl = ctx.rpcs.L2[0];
    if (!rpcUrl) {
      warn('no L2 RPC endpoint is configured');
      return undefined;
    }
    const deps = offerTreeDeps(ctx, overrides);
    const configCid = await deps.readRecord({
      module: input.service.configModule,
      key: CONFIG_KEY,
      rpcUrl,
    });
    if (configCid === null || configCid.trim() === '') {
      warn(`the publication has no ${CONFIG_KEY} record`);
      return undefined;
    }

    let config: unknown;
    try {
      config = await deps.fetchConfig(ctx, configCid);
    } catch (err) {
      warn(`could not read the publication config ${configCid}: ${describeError(err)}`);
      return undefined;
    }
    const definitions = collectionDefinitionsFromConfig(config);
    if (definitions === null) {
      warn(`the publication config ${configCid} has no readable mapping.templateConfig`);
      return undefined;
    }
    const view = buildOfferItemView({
      contentItem: input.contentItem,
      objectId: input.objectId,
      cid: input.cid,
      parsed: input.parsed,
    });
    const slugs = matchingCollectionSlugs(definitions, view);
    if (slugs.length === 0) {
      warn(`no collection in ${input.publication} matches ${input.objectId}`);
      return undefined;
    }
    const privateKey = input.privateKey;
    if (!privateKey) {
      warn('no private key is configured to write the author records module');
      return undefined;
    }

    const module = await deps.resolveModule(input.author, rpcUrl, ctx);
    const existingRaw = await deps.readRecord({ module, key: TREE_KEY, rpcUrl });
    const existingRecord = parseTreeRecord(existingRaw);
    const existingTree =
      existingRecord === null
        ? null
        : await readAuthorTree(existingRecord.root, (cid) => deps.dagGet(ctx, cid));

    const key = treeItemKey(input.parsed, input.objectId);
    if (key.trim() === '' || key.includes('/')) {
      warn(`invalid tree item key ${JSON.stringify(key)} for ${input.objectId}`);
      return undefined;
    }

    const now = deps.now();
    const leaf = { key, genesis: input.objectId, cid: input.cid };
    const collections = new Map(slugs.map((slug) => [slug, [leaf]]));
    const ingest = treeIngestDeps(ctx, {
      safeState: () => Promise.resolve({ address: input.author }),
      dagGet: (_innerCtx, cid) => deps.dagGet(ctx, cid),
      dagPut: (_innerCtx, content, name) => deps.dagPut(ctx, content, name),
      readRecord: () => deps.readRecord({ module, key: TREE_KEY, rpcUrl }),
      writeRecord: (value: string): Promise<TreeRecordWriteResult> =>
        writeAuthorRecord(
          {
            safe: input.author,
            module,
            key: TREE_KEY,
            value,
            privateKey,
            config: ctx.config,
            rpcUrl,
            out: ctx.out,
          },
          deps,
        ),
      ...(deps.pin === undefined ? {} : { pin: deps.pin }),
      now: () => now,
    });
    const outcome = await commitTreeLeaves(
      ctx,
      ingest,
      { record: existingRecord, tree: existingTree },
      {
        branch: input.publication,
        collections,
        publicationForBranch: () => input.publication,
        now,
      },
      input.author,
    );
    return {
      branch: input.publication,
      collections: slugs,
      key,
      root: outcome.root,
      updated: outcome.updated,
      state: outcome.state,
      ...(outcome.safeTxs === undefined ? {} : { safeTxs: outcome.safeTxs }),
    };
  } catch (err) {
    warn(describeError(err));
    return undefined;
  }
}
