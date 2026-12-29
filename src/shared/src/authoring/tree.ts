// ============================================================================
// Author tree — a path-keyed namespace stored as a content-addressed DAG.
//
// Paths are `<branch>/<collection>/<key>`: the branch is `drafts` or a
// publication name, the collection is a group such as `posts`, and the key is
// the member's stable key (slug or genesis). The tree is three node levels —
// root, branch, collection — each stored as dag-json with child references in
// the IPLD link form `{ '/': <cid> }`, so a CAR export from the root walks
// branches, collections and item leaves in one export.
//
// Pure: no I/O, no built-in modules, no zod. The caller supplies `putNode` /
// `getNode`; item leaves are already-uploaded content CIDs.
// ============================================================================

export const AUTHOR_TREE_FORMAT = 's2s-author-tree/1' as const;
export const AUTHOR_TREE_BRANCH_FORMAT = 's2s-author-tree/branch/1' as const;
export const AUTHOR_TREE_COLLECTION_FORMAT = 's2s-author-tree/collection/1' as const;

/** An IPLD link in dag-json form. */
export interface AuthorTreeLink {
  '/': string;
}

export interface AuthorTreeItemInput {
  key: string;
  genesis: string;
  cid: string;
}

export interface AuthorTreeCollectionInput {
  name: string;
  items: AuthorTreeItemInput[];
}

export interface AuthorTreeBranchInput {
  name: string;
  collections: AuthorTreeCollectionInput[];
}

export interface AuthorTreeInput {
  branches: AuthorTreeBranchInput[];
}

export interface AuthorTreeItemNode {
  key: string;
  genesis: string;
  cid: AuthorTreeLink;
}

export interface AuthorTreeCollectionNode {
  format: typeof AUTHOR_TREE_COLLECTION_FORMAT;
  name: string;
  items: AuthorTreeItemNode[];
}

export interface AuthorTreeBranchNode {
  format: typeof AUTHOR_TREE_BRANCH_FORMAT;
  name: string;
  collections: Record<string, AuthorTreeLink>;
}

export interface AuthorTreeRootNode {
  format: typeof AUTHOR_TREE_FORMAT;
  branches: Record<string, AuthorTreeLink>;
}

export interface AuthorTreeCollectionResult {
  cid: string;
}

export interface AuthorTreeBranchResult {
  cid: string;
  collections: Record<string, AuthorTreeCollectionResult>;
}

export interface AuthorTreeResult {
  rootCid: string;
  branches: Record<string, AuthorTreeBranchResult>;
}

export interface AuthorTreeReadItem {
  key: string;
  genesis: string;
  cid: string;
}

export interface AuthorTreeReadCollection {
  name: string;
  cid: string;
  items: AuthorTreeReadItem[];
}

export interface AuthorTreeReadBranch {
  name: string;
  cid: string;
  collections: AuthorTreeReadCollection[];
}

export interface AuthorTreeReadResult {
  rootCid: string;
  branches: AuthorTreeReadBranch[];
}

/** Compare by UTF-16 code unit: deterministic and locale-independent. */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  what: string,
): void {
  const keys = Object.keys(value);
  const ok =
    keys.length === expected.length &&
    expected.every((key) => Object.prototype.hasOwnProperty.call(value, key));
  if (!ok) {
    throw new Error(`${what}: expected keys ${expected.join(', ')}`);
  }
}

function requireName(
  value: unknown,
  kind: 'branch' | 'collection' | 'item key',
  where?: string,
): string {
  const suffix = where ? ` ${where}` : '';
  const label = kind === 'item key' ? kind : `${kind} name`;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`empty ${label}${suffix}`);
  }
  if (value.includes('/')) {
    throw new Error(`invalid ${label} "${value}"${suffix}: must not contain '/'`);
  }
  return value;
}

function requireGenesis(value: unknown, key: string, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`empty genesis for item "${key}" in collection "${path}"`);
  }
  return value;
}

/** Conservative CID check: non-empty string with no whitespace. */
function requireCid(value: unknown, what: string): string {
  if (typeof value !== 'string') {
    throw new Error(`invalid cid for ${what}: expected a string`);
  }
  if (value.trim() === '') {
    throw new Error(`empty cid for ${what}`);
  }
  if (/\s/.test(value)) {
    throw new Error(`invalid cid "${value}" for ${what}: contains whitespace`);
  }
  return value;
}

/** The dag-json link for a CID. */
export function treeLink(cid: string): AuthorTreeLink {
  return { '/': requireCid(cid, 'tree link') };
}

/** The CID of a `{ '/': cid }` link, or null when the value is not one. */
export function linkCid(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== '/') return null;
  const cid = value['/'];
  if (typeof cid !== 'string' || cid.trim() === '' || /\s/.test(cid)) return null;
  return cid;
}

export function authorTreePath(branch: string, collection: string, key: string): string {
  const branchName = requireName(branch, 'branch');
  const collectionName = requireName(collection, 'collection', `in branch "${branchName}"`);
  const itemKey = requireName(key, 'item key', `in collection "${branchName}/${collectionName}"`);
  return `${branchName}/${collectionName}/${itemKey}`;
}

export function parseAuthorTreeRoot(value: unknown): AuthorTreeRootNode {
  if (!isRecord(value)) {
    throw new Error('malformed author tree root: expected an object');
  }
  if (value.format !== AUTHOR_TREE_FORMAT) {
    throw new Error(
      `malformed author tree root: expected format "${AUTHOR_TREE_FORMAT}", got ${JSON.stringify(value.format)}`,
    );
  }
  assertExactKeys(value, ['format', 'branches'], 'malformed author tree root');
  if (!isRecord(value.branches)) {
    throw new Error('malformed author tree root: branches must be an object');
  }
  const entries: [string, AuthorTreeLink][] = [];
  for (const rawName of Object.keys(value.branches)) {
    const name = requireName(rawName, 'branch');
    const cid = linkCid(value.branches[rawName]);
    if (!cid) {
      throw new Error(
        `malformed author tree root: branch "${name}" is not a { '/': cid } link`,
      );
    }
    entries.push([name, treeLink(cid)]);
  }
  entries.sort(([a], [b]) => compareNames(a, b));
  return { format: AUTHOR_TREE_FORMAT, branches: Object.fromEntries(entries) };
}

export function parseAuthorTreeBranch(value: unknown): AuthorTreeBranchNode {
  if (!isRecord(value)) {
    throw new Error('malformed author tree branch: expected an object');
  }
  if (value.format !== AUTHOR_TREE_BRANCH_FORMAT) {
    throw new Error(
      `malformed author tree branch: expected format "${AUTHOR_TREE_BRANCH_FORMAT}", got ${JSON.stringify(value.format)}`,
    );
  }
  assertExactKeys(value, ['format', 'name', 'collections'], 'malformed author tree branch');
  const name = requireName(value.name, 'branch');
  if (!isRecord(value.collections)) {
    throw new Error(`malformed author tree branch "${name}": collections must be an object`);
  }
  const entries: [string, AuthorTreeLink][] = [];
  for (const rawName of Object.keys(value.collections)) {
    const collectionName = requireName(rawName, 'collection', `in branch "${name}"`);
    const cid = linkCid(value.collections[rawName]);
    if (!cid) {
      throw new Error(
        `malformed author tree branch "${name}": collection "${collectionName}" is not a { '/': cid } link`,
      );
    }
    entries.push([collectionName, treeLink(cid)]);
  }
  entries.sort(([a], [b]) => compareNames(a, b));
  return { format: AUTHOR_TREE_BRANCH_FORMAT, name, collections: Object.fromEntries(entries) };
}

export function parseAuthorTreeCollection(value: unknown): AuthorTreeCollectionNode {
  if (!isRecord(value)) {
    throw new Error('malformed author tree collection: expected an object');
  }
  if (value.format !== AUTHOR_TREE_COLLECTION_FORMAT) {
    throw new Error(
      `malformed author tree collection: expected format "${AUTHOR_TREE_COLLECTION_FORMAT}", got ${JSON.stringify(value.format)}`,
    );
  }
  assertExactKeys(value, ['format', 'name', 'items'], 'malformed author tree collection');
  const name = requireName(value.name, 'collection');
  if (!Array.isArray(value.items)) {
    throw new Error(`malformed author tree collection "${name}": items must be an array`);
  }
  const seen = new Set<string>();
  const items: AuthorTreeItemNode[] = [];
  for (let i = 0; i < value.items.length; i++) {
    const rawItem = value.items[i];
    if (!isRecord(rawItem)) {
      throw new Error(
        `malformed author tree collection "${name}": item at index ${i} must be an object`,
      );
    }
    assertExactKeys(
      rawItem,
      ['key', 'genesis', 'cid'],
      `malformed author tree collection "${name}" item at index ${i}`,
    );
    const key = requireName(rawItem.key, 'item key', `in collection "${name}"`);
    if (seen.has(key)) {
      throw new Error(`duplicate item key "${key}" in collection "${name}"`);
    }
    seen.add(key);
    const genesis = requireGenesis(rawItem.genesis, key, name);
    const cid = linkCid(rawItem.cid);
    if (!cid) {
      throw new Error(
        `malformed author tree collection "${name}": item "${key}" is not a { '/': cid } link`,
      );
    }
    items.push({ key, genesis, cid: treeLink(cid) });
  }
  return { format: AUTHOR_TREE_COLLECTION_FORMAT, name, items };
}

interface NormalizedItem {
  key: string;
  genesis: string;
  cid: string;
}

interface NormalizedCollection {
  name: string;
  items: NormalizedItem[];
}

interface NormalizedBranch {
  name: string;
  collections: NormalizedCollection[];
}

/**
 * Build the tree bottom-up: collections first, then branches, then root.
 * Item leaves are not put — their CIDs are already-uploaded content items.
 */
export async function buildAuthorTree(
  input: AuthorTreeInput,
  putNode: (node: unknown) => Promise<string>,
): Promise<AuthorTreeResult> {
  if (!isRecord(input)) {
    throw new Error('author tree input must be an object');
  }
  if (!Array.isArray(input.branches)) {
    throw new Error('author tree input: branches must be an array');
  }

  const branches: NormalizedBranch[] = [];
  const branchSeen = new Set<string>();
  for (let bi = 0; bi < input.branches.length; bi++) {
    const rawBranch = input.branches[bi];
    if (!isRecord(rawBranch)) {
      throw new Error(`malformed branch entry at index ${bi}: expected an object`);
    }
    const name = requireName(rawBranch.name, 'branch');
    if (branchSeen.has(name)) {
      throw new Error(`duplicate branch "${name}"`);
    }
    branchSeen.add(name);
    if (!Array.isArray(rawBranch.collections)) {
      throw new Error(`branch "${name}": collections must be an array`);
    }

    const collections: NormalizedCollection[] = [];
    const collectionSeen = new Set<string>();
    for (let ci = 0; ci < rawBranch.collections.length; ci++) {
      const rawCollection = rawBranch.collections[ci];
      if (!isRecord(rawCollection)) {
        throw new Error(
          `malformed collection entry in branch "${name}" at index ${ci}: expected an object`,
        );
      }
      const collectionName = requireName(
        rawCollection.name,
        'collection',
        `in branch "${name}"`,
      );
      if (collectionSeen.has(collectionName)) {
        throw new Error(`duplicate collection "${collectionName}" in branch "${name}"`);
      }
      collectionSeen.add(collectionName);
      if (!Array.isArray(rawCollection.items)) {
        throw new Error(`collection "${name}/${collectionName}": items must be an array`);
      }

      const items: NormalizedItem[] = [];
      const itemSeen = new Set<string>();
      for (let ii = 0; ii < rawCollection.items.length; ii++) {
        const rawItem = rawCollection.items[ii];
        const path = `${name}/${collectionName}`;
        if (!isRecord(rawItem)) {
          throw new Error(
            `malformed item in collection "${path}" at index ${ii}: expected an object`,
          );
        }
        const key = requireName(rawItem.key, 'item key', `in collection "${path}"`);
        if (itemSeen.has(key)) {
          throw new Error(`duplicate item key "${key}" in collection "${path}"`);
        }
        itemSeen.add(key);
        const genesis = requireGenesis(rawItem.genesis, key, path);
        const cid = requireCid(rawItem.cid, `item "${key}" in collection "${path}"`);
        items.push({ key, genesis, cid });
      }
      collections.push({ name: collectionName, items });
    }
    branches.push({ name, collections });
  }

  branches.sort((a, b) => compareNames(a.name, b.name));

  const branchLinks: [string, AuthorTreeLink][] = [];
  const branchResults: [string, AuthorTreeBranchResult][] = [];
  for (const branch of branches) {
    branch.collections.sort((a, b) => compareNames(a.name, b.name));

    const collectionLinks: [string, AuthorTreeLink][] = [];
    const collectionResults: [string, AuthorTreeCollectionResult][] = [];
    for (const collection of branch.collections) {
      const collectionNode: AuthorTreeCollectionNode = {
        format: AUTHOR_TREE_COLLECTION_FORMAT,
        name: collection.name,
        items: collection.items.map((item) => ({
          key: item.key,
          genesis: item.genesis,
          cid: treeLink(item.cid),
        })),
      };
      const collectionCid = requireCid(
        await putNode(collectionNode),
        `collection node "${branch.name}/${collection.name}"`,
      );
      collectionLinks.push([collection.name, treeLink(collectionCid)]);
      collectionResults.push([collection.name, { cid: collectionCid }]);
    }

    const branchNode: AuthorTreeBranchNode = {
      format: AUTHOR_TREE_BRANCH_FORMAT,
      name: branch.name,
      collections: Object.fromEntries(collectionLinks),
    };
    const branchCid = requireCid(
      await putNode(branchNode),
      `branch node "${branch.name}"`,
    );
    branchLinks.push([branch.name, treeLink(branchCid)]);
    branchResults.push([
      branch.name,
      { cid: branchCid, collections: Object.fromEntries(collectionResults) },
    ]);
  }

  const rootNode: AuthorTreeRootNode = {
    format: AUTHOR_TREE_FORMAT,
    branches: Object.fromEntries(branchLinks),
  };
  const rootCid = requireCid(await putNode(rootNode), 'root node');

  return { rootCid, branches: Object.fromEntries(branchResults) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Walk the tree from the root through injected link resolution. Only the
 * root, branch and collection nodes are fetched; item leaves are not.
 */
export async function readAuthorTree(
  rootCid: string,
  getNode: (cid: string) => Promise<unknown>,
): Promise<AuthorTreeReadResult> {
  const resolvedRootCid = requireCid(rootCid, 'author tree root');

  const rootRaw = await getNode(resolvedRootCid);
  if (rootRaw === undefined || rootRaw === null) {
    throw new Error(`missing author tree root node "${resolvedRootCid}"`);
  }
  let root: AuthorTreeRootNode;
  try {
    root = parseAuthorTreeRoot(rootRaw);
  } catch (error) {
    throw new Error(
      `invalid author tree root node "${resolvedRootCid}": ${errorMessage(error)}`,
    );
  }

  const branches: AuthorTreeReadBranch[] = [];
  for (const branchName of Object.keys(root.branches)) {
    const branchCid = root.branches[branchName]['/'];
    const branchRaw = await getNode(branchCid);
    if (branchRaw === undefined || branchRaw === null) {
      throw new Error(
        `missing author tree branch node "${branchName}" (cid "${branchCid}")`,
      );
    }
    let branch: AuthorTreeBranchNode;
    try {
      branch = parseAuthorTreeBranch(branchRaw);
    } catch (error) {
      throw new Error(
        `invalid author tree branch node "${branchName}" (cid "${branchCid}"): ${errorMessage(error)}`,
      );
    }
    if (branch.name !== branchName) {
      throw new Error(
        `author tree branch node name "${branch.name}" does not match root entry "${branchName}" (cid "${branchCid}")`,
      );
    }

    const collections: AuthorTreeReadCollection[] = [];
    for (const collectionName of Object.keys(branch.collections)) {
      const collectionCid = branch.collections[collectionName]['/'];
      const collectionRaw = await getNode(collectionCid);
      if (collectionRaw === undefined || collectionRaw === null) {
        throw new Error(
          `missing author tree collection node "${collectionName}" in branch "${branchName}" (cid "${collectionCid}")`,
        );
      }
      let collection: AuthorTreeCollectionNode;
      try {
        collection = parseAuthorTreeCollection(collectionRaw);
      } catch (error) {
        throw new Error(
          `invalid author tree collection node "${collectionName}" in branch "${branchName}" (cid "${collectionCid}"): ${errorMessage(error)}`,
        );
      }
      if (collection.name !== collectionName) {
        throw new Error(
          `author tree collection node name "${collection.name}" does not match branch "${branchName}" entry "${collectionName}" (cid "${collectionCid}")`,
        );
      }
      collections.push({
        name: collectionName,
        cid: collectionCid,
        items: collection.items.map((item) => ({
          key: item.key,
          genesis: item.genesis,
          cid: item.cid['/'],
        })),
      });
    }

    branches.push({ name: branchName, cid: branchCid, collections });
  }

  return { rootCid: resolvedRootCid, branches };
}
