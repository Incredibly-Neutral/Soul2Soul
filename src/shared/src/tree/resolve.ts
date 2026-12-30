// ============================================================================
// Resolve an author tree branch from a CAR.
//
// Works for a CAR exported from the root node (root format -> branches[name])
// and from the branch node itself (branch format -> name must match). Pure:
// bytes/structure only, no fetch, no chain, no gate, no author-cli imports.
// Tree nodes are dag-cbor; item leaf blocks (content items on IPFS) are never
// decoded as CBOR and stay retrievable by CID when present.
// ============================================================================

import {
  AUTHOR_TREE_BRANCH_FORMAT,
  AUTHOR_TREE_FORMAT,
  parseAuthorTreeBranch,
  parseAuthorTreeCollection,
  parseAuthorTreeRoot,
  type AuthorTreeBranchNode,
} from './tree';
import { parseAuthorTreeCar, type CarV1 } from './car';
import { decodeDagCbor } from './cbor';
import { canonicalCid } from './cid';

export interface ResolvedAuthorTreeItem {
  key: string;
  genesis: string;
  cid: string;
}

export interface ResolvedAuthorTreeCollection {
  name: string;
  cid: string;
  items: ResolvedAuthorTreeItem[];
}

export interface ResolvedAuthorTreeBranch {
  name: string;
  cid: string;
  collections: ResolvedAuthorTreeCollection[];
  /** Every block in the CAR, including item leaf blocks when present. */
  blocks: ReadonlyMap<string, Uint8Array>;
  /** Raw block bytes by canonical CID, or undefined when absent. */
  block(cid: string): Uint8Array | undefined;
}

export interface ResolveAuthorTreeOptions {
  /** Require the CAR root CID to equal this CID. */
  expectedRoot?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseErrorDetail(error: unknown): string {
  const message = errorMessage(error);
  const match = /^malformed author tree (?:root|branch|collection)(?: "[^"]*")?: (.*)$/.exec(
    message,
  );
  return match ? `malformed node: ${match[1]}` : message;
}

function requireBranchName(branch: string): string {
  if (typeof branch !== 'string' || branch.trim() === '') {
    throw new Error('empty branch name');
  }
  if (branch.includes('/')) {
    throw new Error(`invalid branch name "${branch}": must not contain '/'`);
  }
  return branch;
}

function normalizeCar(car: CarV1 | Uint8Array): CarV1 {
  if (car instanceof Uint8Array) return parseAuthorTreeCar(car);
  const candidate: unknown = car;
  if (typeof candidate !== 'object' || candidate === null) {
    throw new Error('author tree CAR must be parsed CAR bytes { roots, blocks } or a Uint8Array');
  }
  const record = candidate as { roots?: unknown; blocks?: unknown };
  const blocks = record.blocks as { get?: unknown } | null | undefined;
  if (!Array.isArray(record.roots) || typeof blocks?.get !== 'function') {
    throw new Error('author tree CAR must be parsed CAR bytes { roots, blocks } or a Uint8Array');
  }
  return car;
}

type ParsedCar = CarV1;

function pickRootCid(car: ParsedCar, opts?: ResolveAuthorTreeOptions): string {
  if (car.roots.length === 0) {
    throw new Error('author tree CAR has no root');
  }
  if (car.roots.length !== 1) {
    throw new Error(
      `author tree CAR has ${String(car.roots.length)} roots; expected exactly one root: ${car.roots.join(', ')}`,
    );
  }
  const rootCid = canonicalCid(car.roots[0], 'CAR root');
  if (opts?.expectedRoot !== undefined) {
    const expected = canonicalCid(opts.expectedRoot, 'expectedRoot');
    if (rootCid !== expected) {
      throw new Error(
        `author tree CAR root "${rootCid}" does not match expected root "${expected}"`,
      );
    }
  }
  return rootCid;
}

function getBlock(car: ParsedCar, cid: string, missingMessage: string): Uint8Array {
  const raw = car.blocks.get(cid);
  if (raw === undefined) throw new Error(missingMessage);
  return raw;
}

function decodeNode(raw: Uint8Array, invalidPrefix: string): unknown {
  try {
    return decodeDagCbor(raw);
  } catch (error) {
    throw new Error(`${invalidPrefix}: malformed dag-cbor: ${errorMessage(error)}`);
  }
}

function resolveCollections(
  car: ParsedCar,
  branch: AuthorTreeBranchNode,
  branchCid: string,
  ancestors: ReadonlySet<string>,
): ResolvedAuthorTreeCollection[] {
  const collections: ResolvedAuthorTreeCollection[] = [];
  const branchName = branch.name;

  for (const collectionName of Object.keys(branch.collections)) {
    const link = branch.collections[collectionName];
    const collectionCid = canonicalCid(
      link['/'],
      `author tree branch "${branchName}" collection "${collectionName}" link`,
    );
    const path = `${branchName}/${collectionName}`;

    if (ancestors.has(collectionCid)) {
      throw new Error(`cycle detected in author tree at "${path}" (cid "${collectionCid}")`);
    }

    const missingMessage = `missing author tree collection node "${collectionName}" in branch "${branchName}" (cid "${collectionCid}")`;
    const invalidPrefix = `invalid author tree collection node "${collectionName}" in branch "${branchName}"`;
    const raw = getBlock(car, collectionCid, missingMessage);
    const value = decodeNode(raw, `${invalidPrefix} (cid "${collectionCid}")`);

    let collection;
    try {
      collection = parseAuthorTreeCollection(value);
    } catch (error) {
      throw new Error(`${invalidPrefix} (cid "${collectionCid}"): ${parseErrorDetail(error)}`);
    }
    if (collection.name !== collectionName) {
      throw new Error(
        `author tree collection node name "${collection.name}" does not match branch "${branchName}" entry "${collectionName}" (cid "${collectionCid}")`,
      );
    }

    const items: ResolvedAuthorTreeItem[] = collection.items.map((item) => {
      const itemCid = canonicalCid(
        item.cid['/'],
        `author tree item "${item.key}" in collection "${path}" link`,
      );
      // Item leaves are content-item blocks (UnixFS/dag-pb), not dag-cbor:
      // keep their bytes when present but never decode them.
      return { key: item.key, genesis: item.genesis, cid: itemCid };
    });

    collections.push({ name: collectionName, cid: collectionCid, items });
  }

  return collections;
}

function branchResult(
  car: ParsedCar,
  branch: AuthorTreeBranchNode,
  branchCid: string,
  ancestors: ReadonlySet<string>,
): ResolvedAuthorTreeBranch {
  const collections = resolveCollections(car, branch, branchCid, ancestors);
  const blocks = car.blocks;
  return {
    name: branch.name,
    cid: branchCid,
    collections,
    blocks,
    block(cid: string): Uint8Array | undefined {
      return blocks.get(cid);
    },
  };
}

/**
 * Resolve one branch (`drafts` or a publication name) from a CAR exported
 * from either the tree root or the branch node itself.
 */
export function resolveAuthorTreeBranch(
  carInput: CarV1 | Uint8Array,
  branchInput: string,
  opts?: ResolveAuthorTreeOptions,
): ResolvedAuthorTreeBranch {
  const car = normalizeCar(carInput);
  const branchName = requireBranchName(branchInput);
  const rootCid = pickRootCid(car, opts);
  const rootRaw = getBlock(car, rootCid, `missing author tree root node "${rootCid}"`);
  const rootValue = decodeNode(rootRaw, `invalid author tree root node "${rootCid}"`);

  const format =
    typeof rootValue === 'object' && rootValue !== null && !Array.isArray(rootValue)
      ? (rootValue as Record<string, unknown>).format
      : undefined;

  if (format === AUTHOR_TREE_BRANCH_FORMAT) {
    let node: AuthorTreeBranchNode;
    try {
      node = parseAuthorTreeBranch(rootValue);
    } catch (error) {
      throw new Error(
        `invalid author tree branch node "${branchName}" (cid "${rootCid}"): ${parseErrorDetail(error)}`,
      );
    }
    if (node.name !== branchName) {
      throw new Error(
        `author tree branch node name "${node.name}" does not match requested branch "${branchName}" (cid "${rootCid}")`,
      );
    }
    return branchResult(car, node, rootCid, new Set([rootCid]));
  }

  if (format === AUTHOR_TREE_FORMAT) {
    let root;
    try {
      root = parseAuthorTreeRoot(rootValue);
    } catch (error) {
      throw new Error(`invalid author tree root node "${rootCid}": ${parseErrorDetail(error)}`);
    }
    const branchLinks = new Map<string, string>();
    for (const name of Object.keys(root.branches)) {
      branchLinks.set(
        name,
        canonicalCid(root.branches[name]['/'], `author tree root branch "${name}" link`),
      );
    }
    const branchCid = branchLinks.get(branchName);
    if (branchCid === undefined) {
      throw new Error(`missing branch "${branchName}" in author tree root "${rootCid}"`);
    }
    if (branchCid === rootCid) {
      throw new Error(
        `cycle detected in author tree at branch "${branchName}" (cid "${branchCid}")`,
      );
    }
    const missingMessage = `missing author tree branch node "${branchName}" (cid "${branchCid}")`;
    const invalidPrefix = `invalid author tree branch node "${branchName}"`;
    const branchRaw = getBlock(car, branchCid, missingMessage);
    const branchValue = decodeNode(branchRaw, `${invalidPrefix} (cid "${branchCid}")`);
    let node: AuthorTreeBranchNode;
    try {
      node = parseAuthorTreeBranch(branchValue);
    } catch (error) {
      throw new Error(`${invalidPrefix} (cid "${branchCid}"): ${parseErrorDetail(error)}`);
    }
    if (node.name !== branchName) {
      throw new Error(
        `author tree branch node name "${node.name}" does not match root entry "${branchName}" (cid "${branchCid}")`,
      );
    }
    return branchResult(car, node, branchCid, new Set([rootCid, branchCid]));
  }

  throw new Error(
    `invalid author tree CAR root node "${rootCid}": expected format "${AUTHOR_TREE_FORMAT}" or "${AUTHOR_TREE_BRANCH_FORMAT}", got ${JSON.stringify(format)}`,
  );
}

/** Convenience: parse CAR bytes and resolve one branch. */
export function resolveAuthorTreeBranchFromCar(
  bytes: Uint8Array,
  branch: string,
  opts?: ResolveAuthorTreeOptions,
): ResolvedAuthorTreeBranch {
  return resolveAuthorTreeBranch(parseAuthorTreeCar(bytes), branch, opts);
}
