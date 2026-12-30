// ============================================================================
// The author tree — the CLI side of the content-addressed author namespace.
//
// The pure tree model lives in `@s2s/soul2soul-shared` (`shared/src/tree/tree.ts`):
// paths are `<branch>/<collection>/<key>`, and root → branch → collection →
// item nodes are dag-json with child links in `{ '/': <cid> }` form. This
// module owns the CLI's document handling around it: expanding note paths,
// parsing and writing notes the way `upload` does, uploading the content items,
// merging leaves into the existing tree, and reading/writing the `tree` record.
//
// Everything external is a seam (`TreeIngestDeps`): encryption, content item
// build, IPFS add/dag, filesystem reads/writes, the clock, and the records
// read/write. Tests run the whole ingest against an in-memory node store and
// record map with no network, chain, Lit or Kubo.
// ============================================================================

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import {
  AUTHOR_TREE_FORMAT,
  authorAddress,
  buildAuthorTree,
  buildContentItem as sharedBuildContentItem,
  COLLECTION_MANIFEST_FILENAME,
  parseMarkdownNote,
  readAuthorTree,
  subdomainOf,
  type AnyS2SContentItem,
  type AuthorTreeInput,
  type AuthorTreeReadBranch,
  type AuthorTreeReadResult,
  type AuthorTreeItemInput,
  type ParsedNote,
  type PublicInputV2,
  type S2SContentBody,
} from '@s2s/soul2soul-shared';
import type { Address } from 'viem';

import { noteSigningInputs } from './note-signing';
import { scheduleDurability } from './durability';
import { buildEncryptFn, type EncryptFn } from './encrypt';
import { authorSafeState } from './author-safe';
import type { CliContext } from './context';
import { frontmatterPublication } from './publications';
import { CliError, UsageError, describeError } from '../lib/errors';
import {
  CID_KEY,
  ENCRYPTED_KEY,
  LEGACY_CID_KEY,
  LEGACY_ENCRYPTED_KEY,
  frontmatterDateToUnix,
  missingPostType,
  nonEmptyString,
  resolveEncryption,
  writeNoteFrontmatter,
} from '../lib/frontmatter';
import type { RecordsCall } from './author-records';

/** The records-module key holding the author tree pointer. */
export const TREE_KEY = 'tree';

/** The `tree` record shape. `format` is the shared tree format. */
export interface TreeRecord {
  format: typeof AUTHOR_TREE_FORMAT;
  root: string;
  branches: Record<string, string>;
  updated: string;
}

/** A record write's result: sent, or waiting for the Safe's owners. */
export interface TreeRecordWriteResult {
  state: 'written' | 'pending-safe';
  safeTxs?: RecordsCall[];
}

/** Per-note result reported by `tree add`. */
export interface TreeAddItem {
  note: string;
  key: string;
  genesis: string;
  cid: string;
  publication: string;
  frontmatterWritten: boolean;
}

export interface TreeAddOptions {
  paths: readonly string[];
  branch: string;
  collection: string;
  publication?: string;
  /** Internal: the command already expanded `paths`; skip a second filesystem pass. */
  pathsExpanded?: boolean;
}

export interface TreeAddOutcome {
  branch: string;
  collection: string;
  items: TreeAddItem[];
  root: string;
  branches: Record<string, string>;
  state: 'written' | 'pending-safe';
  safeTxs?: RecordsCall[];
  updated: string;
}

/** One fire-and-forget durability request: a CID, its JSON, and its attribution. */
export interface TreePinRequest {
  cid: string;
  content: unknown;
  publication: string | null;
  authorSafe: Address;
}

/** The pinning seam: production calls the shared durability helper. */
export type TreePin = (ctx: CliContext, request: TreePinRequest) => void | Promise<void>;

/** The injected world one ingest runs against. */
export interface TreeIngestDeps {
  safeState(ctx: CliContext): Promise<{ address: Address }>;
  readFile(path: string): string;
  writeFrontmatter(
    notePath: string,
    updates: Record<string, string | boolean>,
    remove?: readonly string[],
  ): boolean;
  buildEncrypt(ctx: CliContext, parsed: { encryption: boolean }, notePath?: string): EncryptFn;
  buildContentItem(
    pub: PublicInputV2,
    body: S2SContentBody,
    encryptFn: EncryptFn,
    author: string,
  ): Promise<AnyS2SContentItem>;
  upload(ctx: CliContext, content: string, name: string): Promise<string>;
  dagGet(ctx: CliContext, cid: string): Promise<unknown>;
  dagPut(ctx: CliContext, content: string, name: string): Promise<string>;
  pin: TreePin;
  now(): number;
  readRecord(): Promise<string | null>;
  writeRecord(value: string): Promise<TreeRecordWriteResult>;
}

/** Default seams from the run context; a test overrides the fields it needs. */
export function treeIngestDeps(
  ctx: CliContext,
  overrides: Partial<TreeIngestDeps> = {},
): TreeIngestDeps {
  return {
    safeState: (innerCtx) => authorSafeState(innerCtx),
    readFile: (path) => readFileSync(path, 'utf8'),
    writeFrontmatter: (notePath, updates, remove) =>
      writeNoteFrontmatter(notePath, updates, remove),
    buildEncrypt: (innerCtx, parsed, notePath) => buildEncryptFn(innerCtx, parsed, notePath),
    buildContentItem: (pub, body, encryptFn, author) =>
      sharedBuildContentItem(pub, body, encryptFn, author),
    upload: (innerCtx, content, name) => innerCtx.ipfs.addToKubo(content, name),
    dagGet: (innerCtx, cid) => innerCtx.ipfs.dagGet(cid),
    dagPut: (innerCtx, content, name) => innerCtx.ipfs.dagPut(content, name),
    pin: (innerCtx, request) =>
      scheduleDurability(
        innerCtx,
        request.publication,
        request.content,
        request.cid,
        request.authorSafe,
      ),
    now: () => Math.floor(Date.now() / 1000),
    readRecord: () =>
      Promise.reject(
        new Error('treeIngestDeps readRecord is not configured; runTreeAdd must override it'),
      ),
    writeRecord: () =>
      Promise.reject(
        new Error('treeIngestDeps writeRecord is not configured; runTreeAdd must override it'),
      ),
    ...overrides,
  };
}

/** A non-empty tree name with no slash, or a UsageError naming the flag. */
export function validateTreeSegment(value: string, kind: 'branch' | 'collection'): string {
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new UsageError(`the ${kind} name must not be empty`);
  }
  if (trimmed.includes('/')) {
    throw new UsageError(`the ${kind} name "${value}" must not contain '/'`);
  }
  return trimmed;
}

/** Bytewise filename order: deterministic across locales and Unicode forms. */
function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Expand the positional paths into note files: a file stays itself; a folder
 * expands to its `.md` files in bytewise filename order, skipping the
 * collection manifest (`_collection.md`).
 */
export function expandNotePaths(paths: readonly string[]): string[] {
  if (paths.length === 0) {
    throw new UsageError('s2s tree add <path...> — at least one note or folder is required');
  }
  const expanded: string[] = [];
  for (const path of paths) {
    if (path.trim() === '') {
      throw new UsageError('empty note path');
    }
    let stat;
    try {
      stat = statSync(path);
    } catch {
      throw new UsageError(`note or folder not found: ${path}`);
    }
    if (stat.isDirectory()) {
      const names = readdirSync(path, { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isFile() &&
            entry.name.endsWith('.md') &&
            entry.name !== COLLECTION_MANIFEST_FILENAME,
        )
        .map((entry) => entry.name)
        .sort(compareBytes);
      if (names.length === 0) {
        throw new UsageError(`no markdown notes in folder: ${path}`);
      }
      for (const name of names) expanded.push(join(path, name));
    } else if (stat.isFile()) {
      expanded.push(path);
    } else {
      throw new UsageError(`not a note file or folder: ${path}`);
    }
  }
  return expanded;
}

/**
 * Resolve the publication for one note's content item: the explicit flag,
 * else the note's frontmatter `publications` entry, else the branch name when
 * the branch is not `drafts`. A draft with neither is a usage error.
 */
export function resolveTreePublication(opts: {
  explicit?: string;
  frontmatter: Record<string, unknown>;
  branch: string;
  notePath: string;
}): string {
  const explicit = opts.explicit?.trim();
  if (explicit) return explicit;
  const fromFrontmatter = frontmatterPublication(opts.frontmatter.publications);
  if (fromFrontmatter) return fromFrontmatter;
  if (opts.branch !== 'drafts') return opts.branch;
  throw new UsageError(
    `cannot determine the publication for ${opts.notePath} in branch 'drafts': pass --publication <ens> or set \`publications\` in the note's frontmatter`,
  );
}

/** The member's stable tree key: its frozen slug, or the genesis when blank. */
export function treeItemKey(parsed: Pick<ParsedNote, 'slug'>, genesis: string): string {
  const slug = typeof parsed.slug === 'string' ? parsed.slug.trim() : '';
  return slug !== '' ? slug : genesis;
}

/** True for a plain object (null prototype or Object.prototype), not arrays. */
export function plainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validCid(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/\s/.test(value);
}

/** Parse the `tree` record; null is an absent record, anything malformed throws. */
export function parseTreeRecord(raw: string | null): TreeRecord | null {
  if (raw === null) return null;
  const shown = raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError(
      `the tree record is not JSON (found \`${shown}\`) — refusing to read or overwrite it`,
    );
  }
  if (!plainObject(parsed)) {
    throw new CliError(
      `the tree record is not an object (found \`${shown}\`) — refusing to overwrite it`,
    );
  }
  if (parsed.format !== AUTHOR_TREE_FORMAT) {
    throw new CliError(
      `the tree record has an unknown format (found ${JSON.stringify(parsed.format)}) — refusing to overwrite it`,
    );
  }
  if (!validCid(parsed.root)) {
    throw new CliError(
      `the tree record has no valid root CID (found ${JSON.stringify(parsed.root)}) — refusing to overwrite it`,
    );
  }
  if (!plainObject(parsed.branches)) {
    throw new CliError('the tree record has no branches object — refusing to overwrite it');
  }
  const branches: Record<string, string> = {};
  for (const [name, cid] of Object.entries(parsed.branches)) {
    if (name.trim() === '' || name.includes('/')) {
      throw new CliError(`the tree record has an invalid branch name ${JSON.stringify(name)}`);
    }
    if (!validCid(cid)) {
      throw new CliError(
        `the tree record branch "${name}" has no valid CID (found ${JSON.stringify(cid)})`,
      );
    }
    branches[name] = cid;
  }
  if (typeof parsed.updated !== 'string' || parsed.updated.trim() === '') {
    throw new CliError('the tree record has no updated timestamp — refusing to overwrite it');
  }
  return {
    format: AUTHOR_TREE_FORMAT,
    root: parsed.root,
    branches,
    updated: parsed.updated,
  };
}

/** Serialise the record in its documented key order. */
export function serialiseTreeRecord(record: TreeRecord): string {
  return JSON.stringify({
    format: record.format,
    root: record.root,
    branches: record.branches,
    updated: record.updated,
  });
}

/**
 * Merge leaves into one branch across one or more collections. Other branches,
 * collections and items are preserved; a leaf with the same key in
 * `<branch>/<collection>` is replaced in place, and a new leaf is appended.
 * Existing item and collection order is kept.
 */
export function mergeAuthorTreeCollections(
  existing: AuthorTreeReadResult | null,
  branchName: string,
  incomingByCollection: ReadonlyMap<string, readonly AuthorTreeItemInput[]>,
): AuthorTreeInput {
  const branches = new Map<string, Map<string, AuthorTreeItemInput[]>>();
  if (existing !== null) {
    for (const branch of existing.branches) {
      const collections = new Map<string, AuthorTreeItemInput[]>();
      for (const collection of branch.collections) {
        collections.set(
          collection.name,
          collection.items.map((item) => ({
            key: item.key,
            genesis: item.genesis,
            cid: item.cid,
          })),
        );
      }
      branches.set(branch.name, collections);
    }
  }
  let collections = branches.get(branchName);
  if (collections === undefined) {
    collections = new Map();
    branches.set(branchName, collections);
  }
  for (const [collectionName, incoming] of incomingByCollection) {
    let items = collections.get(collectionName);
    if (items === undefined) {
      items = [];
      collections.set(collectionName, items);
    }
    for (const next of incoming) {
      const index = items.findIndex((item) => item.key === next.key);
      if (index === -1) items.push({ ...next });
      else items[index] = { ...next };
    }
  }
  return {
    branches: [...branches.entries()].map(([name, branchCollections]) => ({
      name,
      collections: [...branchCollections.entries()].map(([collection, collectionItems]) => ({
        name: collection,
        items: collectionItems,
      })),
    })),
  };
}

/**
 * Merge new leaves into one collection of the existing tree. Convenience wrapper
 * over `mergeAuthorTreeCollections` for the single-collection tree add path.
 */
export function mergeAuthorTree(
  existing: AuthorTreeReadResult | null,
  branchName: string,
  collectionName: string,
  incoming: readonly AuthorTreeItemInput[],
): AuthorTreeInput {
  return mergeAuthorTreeCollections(existing, branchName, new Map([[collectionName, incoming]]));
}

function sameBranches(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && a[key] === b[key]);
}

function wrapNoteError(err: unknown, notePath: string): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (message.includes(notePath)) return err instanceof Error ? err : new Error(message);
  if (err instanceof UsageError) return new UsageError(`${notePath}: ${message}`);
  if (err instanceof CliError)
    return new CliError(`${notePath}: ${message}`, err.exitCode, err.code);
  return new CliError(`${notePath}: ${message}`);
}

function treeNodeName(node: unknown): string {
  if (plainObject(node)) {
    if (node.format === AUTHOR_TREE_FORMAT) return 'root.json';
    if (typeof node.name === 'string' && node.name.trim() !== '') {
      return `${node.name}.json`;
    }
  }
  return 'node.json';
}

/** Schedule one pin without letting a failure (sync or async) fail the command. */
function scheduleTreePin(ctx: CliContext, deps: TreeIngestDeps, request: TreePinRequest): void {
  const warn = (err: unknown) => {
    ctx.out.warn(`backup failed: ${describeError(err)}`);
  };
  try {
    const pending = deps.pin(ctx, request);
    if (pending !== undefined && typeof (pending as PromiseLike<void>).then === 'function') {
      void Promise.resolve(pending).catch(warn);
    }
  } catch (err) {
    warn(err);
  }
}

/** A multi-collection leaf write merged into the existing tree record. */
export interface TreeCommitPlan {
  branch: string;
  collections: ReadonlyMap<string, readonly AuthorTreeItemInput[]>;
  /** Publication attributed to a new node; defaults to its branch unless drafts. */
  publicationForBranch?: (branchName: string) => string | null;
  /** Content CIDs already pinned by the upload phase (tree add only). */
  skipPinCids?: ReadonlySet<string>;
  now: number;
}

export interface TreeCommitOutcome {
  root: string;
  branches: Record<string, string>;
  state: 'written' | 'pending-safe';
  safeTxs?: RecordsCall[];
  updated: string;
}

/**
 * Merge leaves into the existing tree, put the rebuilt nodes, schedule their
 * durability and write + prove the record. Shared by `tree add` and the offer
 * path: neither uploads content here, and a failed build writes no record.
 */
export async function commitTreeLeaves(
  ctx: CliContext,
  deps: TreeIngestDeps,
  existing: { record: TreeRecord | null; tree: AuthorTreeReadResult | null },
  plan: TreeCommitPlan,
  authorSafe: Address,
): Promise<TreeCommitOutcome> {
  const input = mergeAuthorTreeCollections(existing.tree, plan.branch, plan.collections);
  const builtNodes: { node: unknown; cid: string }[] = [];
  const treeResult = await buildAuthorTree(input, async (node) => {
    const cid = await deps.dagPut(ctx, JSON.stringify(node), treeNodeName(node));
    builtNodes.push({ node, cid });
    return cid;
  });
  const branches: Record<string, string> = {};
  for (const [name, branchResult] of Object.entries(treeResult.branches)) {
    branches[name] = branchResult.cid;
  }

  // Schedule durability for every newly built tree node (collection, branch,
  // root). A node's publication is its branch name unless the branch is
  // `drafts`, in which case the caller's attribution decides.
  const pinnedCids = new Set(plan.skipPinCids ?? []);
  const nodeBranch = new Map<string, string>();
  for (const [name, branchResult] of Object.entries(treeResult.branches)) {
    nodeBranch.set(branchResult.cid, name);
    for (const collectionResult of Object.values(branchResult.collections)) {
      nodeBranch.set(collectionResult.cid, name);
    }
  }
  for (const built of builtNodes) {
    if (pinnedCids.has(built.cid)) continue;
    pinnedCids.add(built.cid);
    const ownerBranch = nodeBranch.get(built.cid) ?? plan.branch;
    const publication =
      plan.publicationForBranch !== undefined
        ? plan.publicationForBranch(ownerBranch)
        : ownerBranch !== 'drafts'
          ? ownerBranch
          : null;
    scheduleTreePin(ctx, deps, {
      cid: built.cid,
      content: built.node,
      publication,
      authorSafe,
    });
  }

  const updated = new Date(plan.now * 1000).toISOString();
  const record: TreeRecord = {
    format: AUTHOR_TREE_FORMAT,
    root: treeResult.rootCid,
    branches,
    updated,
  };
  const writeResult = await deps.writeRecord(serialiseTreeRecord(record));

  if (writeResult.state === 'written') {
    const readBackRaw = await deps.readRecord();
    const readBack = parseTreeRecord(readBackRaw);
    if (
      readBack?.root !== record.root ||
      readBack.updated !== record.updated ||
      !sameBranches(readBack.branches, record.branches)
    ) {
      throw new CliError(
        `the tree record read back root ${readBack?.root ?? '(missing)'} (branches ${JSON.stringify(
          readBack?.branches ?? null,
        )}), not ${record.root} — the write may not have landed`,
      );
    }
  }

  return {
    root: record.root,
    branches,
    state: writeResult.state,
    ...(writeResult.safeTxs === undefined ? {} : { safeTxs: writeResult.safeTxs }),
    updated,
  };
}

interface PreparedTreeNote {
  notePath: string;
  parsed: ParsedNote;
  contentItem: AnyS2SContentItem;
  publication: string;
  genesis: string;
  key: string;
  creationDate: number;
  identityUpdates: Record<string, string>;
}

/**
 * Parse, upload and register notes in the author tree.
 *
 * Everything that can fail before bytes leave the machine — path expansion,
 * the stored record parse and tree read, note parse, publication resolution,
 * the encryptor's fail-closed configuration, content-item build and duplicate
 * keys — runs before the first upload, node put or record write.
 */
export async function addTreeNotes(
  ctx: CliContext,
  options: TreeAddOptions,
  deps: TreeIngestDeps,
): Promise<TreeAddOutcome> {
  const branch = validateTreeSegment(options.branch, 'branch');
  const collection = validateTreeSegment(options.collection, 'collection');
  const notePaths =
    options.pathsExpanded === true ? [...options.paths] : expandNotePaths(options.paths);
  const now = deps.now();

  // Read the existing pointer and tree before any encryption or upload: a
  // malformed record must not leave uploaded items no record can name.
  const existingRaw = await deps.readRecord();
  const existingRecord = parseTreeRecord(existingRaw);
  const existingTree =
    existingRecord === null
      ? null
      : await readAuthorTree(existingRecord.root, (cid) => deps.dagGet(ctx, cid));

  const author = await deps.safeState(ctx);

  // Phase one: validate and build every item, still without uploading.
  const prepared: PreparedTreeNote[] = [];
  for (const notePath of notePaths) {
    try {
      const raw = deps.readFile(notePath);
      // Basename, never the absolute path: parseMarkdownNote slugifies the
      // filename as the fallback title.
      const parsed = await parseMarkdownNote(raw, basename(notePath));
      parsed.encryption = resolveEncryption(parsed.frontmatter);
      if (missingPostType(parsed.frontmatter)) parsed.postType = 'post';

      const publication = resolveTreePublication({
        ...(options.publication === undefined ? {} : { explicit: options.publication }),
        frontmatter: parsed.frontmatter,
        branch,
        notePath,
      });

      const declaredCreation = parsed.frontmatter['creation_date'];
      const creationDate =
        frontmatterDateToUnix(declaredCreation) ??
        frontmatterDateToUnix(parsed.frontmatter['modified_date']) ??
        now;
      if (
        declaredCreation !== undefined &&
        declaredCreation !== null &&
        declaredCreation !== '' &&
        frontmatterDateToUnix(declaredCreation) === undefined
      ) {
        throw new UsageError(
          `refusing to add ${notePath}: frontmatter \`creation_date\` is ${JSON.stringify(declaredCreation)}, which is not a date. Fix it to \`YYYY-MM-DDTHH:mm:ss\` (UTC) or remove the key.`,
        );
      }

      // Fail closed before any upload or build: missing LIT_USAGE_KEY or
      // protocolInfo.pkp is a UsageError naming this note.
      const encryptFn = deps.buildEncrypt(ctx, parsed, notePath);
      const { pub, body } = noteSigningInputs(parsed, {
        subdomain: subdomainOf(publication),
        creationDate,
        modifiedDate: now,
      });
      const contentItem = await deps.buildContentItem(pub, body, encryptFn, author.address);

      const genesis = parsed.genesis ?? contentItem.objectId;
      const key = treeItemKey(parsed, genesis);
      if (key.trim() === '' || key.includes('/')) {
        throw new UsageError(
          `invalid tree item key ${JSON.stringify(key)} for ${notePath}: item keys must not be empty or contain '/'`,
        );
      }

      const identityUpdates: Record<string, string> = {};
      if (!parsed.genesis) {
        identityUpdates.genesis = genesis;
        identityUpdates.author = author.address;
      }
      const derivedSlug = nonEmptyString(parsed.slug);
      if (derivedSlug && !nonEmptyString(parsed.frontmatter['slug'])) {
        identityUpdates.slug = derivedSlug;
      }
      if (!nonEmptyString(parsed.frontmatter['creation_date'])) {
        identityUpdates.creation_date = new Date(creationDate * 1000).toISOString().slice(0, 19);
      }
      const declaredAuthor = nonEmptyString(parsed.frontmatter['author']);
      if (parsed.genesis && declaredAuthor !== undefined) {
        const bare = authorAddress(declaredAuthor);
        if (bare !== declaredAuthor.toLowerCase()) identityUpdates.author = bare;
      }

      prepared.push({
        notePath,
        parsed,
        contentItem,
        publication,
        genesis,
        key,
        creationDate,
        identityUpdates,
      });
    } catch (err) {
      throw wrapNoteError(err, notePath);
    }
  }

  // Duplicate keys in one run would silently overwrite each other; refuse
  // before uploading anything, naming the key and both files.
  const seenKeys = new Map<string, string>();
  for (const item of prepared) {
    const previous = seenKeys.get(item.key);
    if (previous !== undefined) {
      throw new UsageError(
        `duplicate tree item key "${item.key}" in ${branch}/${collection}: ${previous} and ${item.notePath} — rename one or add them to different collections`,
      );
    }
    seenKeys.set(item.key, item.notePath);
  }

  // Phase two: upload every content item (2-space JSON matches the Filecoin
  // CAR root parity used by upload). Each uploaded CID is scheduled for
  // durability as it lands; the helper is fire-and-forget and only warns.
  const pinnedCids = new Set<string>();
  const uploaded: { prepared: PreparedTreeNote; cid: string }[] = [];
  for (const item of prepared) {
    try {
      const cid = await deps.upload(ctx, JSON.stringify(item.contentItem, null, 2), 'content.json');
      if (typeof cid !== 'string' || cid.trim() === '') {
        throw new CliError(`the upload returned no CID for ${item.notePath}`);
      }
      uploaded.push({ prepared: item, cid });
      if (!pinnedCids.has(cid)) {
        pinnedCids.add(cid);
        scheduleTreePin(ctx, deps, {
          cid,
          content: item.contentItem,
          publication: item.publication,
          authorSafe: author.address,
        });
      }
    } catch (err) {
      throw wrapNoteError(err, item.notePath);
    }
  }

  // Phase three: write each note's frontmatter back exactly as upload does, so
  // a rerun reads the genesis and updates the same leaf.
  const results: TreeAddItem[] = [];
  for (const { prepared: item, cid } of uploaded) {
    try {
      let frontmatterWritten =
        Object.keys(item.identityUpdates).length > 0
          ? deps.writeFrontmatter(item.notePath, item.identityUpdates)
          : false;
      const updates: Record<string, string | boolean> = {
        modified_date: new Date(now * 1000).toISOString().slice(0, 19),
        [CID_KEY]: cid,
        [ENCRYPTED_KEY]: item.parsed.encryption,
      };
      if (missingPostType(item.parsed.frontmatter)) {
        updates.post_type = item.parsed.postType;
      }
      frontmatterWritten =
        deps.writeFrontmatter(item.notePath, updates, [LEGACY_CID_KEY, LEGACY_ENCRYPTED_KEY]) ||
        frontmatterWritten;
      results.push({
        note: item.notePath,
        key: item.key,
        genesis: item.genesis,
        cid,
        publication: item.publication,
        frontmatterWritten,
      });
    } catch (err) {
      throw wrapNoteError(err, item.notePath);
    }
  }

  // Phase four: merge into the tree, put the nodes, then write and prove the
  // record. A failed build never reaches the record write.
  const publicationByItemCid = new Map<string, string>();
  for (const result of results) publicationByItemCid.set(result.cid, result.publication);
  const firstItemPublication = results[0]?.publication ?? null;
  const firstPublicationInBranch = (branchName: string): string | null => {
    const existingBranch = existingTree?.branches.find((entry) => entry.name === branchName);
    if (existingBranch !== undefined) {
      for (const branchCollection of existingBranch.collections) {
        for (const item of branchCollection.items) {
          const publication = publicationByItemCid.get(item.cid);
          if (publication !== undefined) return publication;
        }
      }
    }
    if (branchName === branch) {
      for (const result of results) {
        const publication = publicationByItemCid.get(result.cid);
        if (publication !== undefined) return publication;
      }
    }
    return firstItemPublication;
  };
  const outcome = await commitTreeLeaves(
    ctx,
    deps,
    { record: existingRecord, tree: existingTree },
    {
      branch,
      collections: new Map([
        [
          collection,
          results.map((item) => ({ key: item.key, genesis: item.genesis, cid: item.cid })),
        ],
      ]),
      publicationForBranch: (branchName) =>
        branchName !== 'drafts' ? branchName : firstPublicationInBranch(branchName),
      skipPinCids: pinnedCids,
      now,
    },
    author.address,
  );

  return {
    branch,
    collection,
    items: results,
    root: outcome.root,
    branches: outcome.branches,
    state: outcome.state,
    ...(outcome.safeTxs === undefined ? {} : { safeTxs: outcome.safeTxs }),
    updated: outcome.updated,
  };
}

/** The two display sections `tree show` prints, plus the raw data for JSON. */
export interface TreeShowData {
  root: string | null;
  updated: string | null;
  branches: AuthorTreeReadBranch[];
}

/** Read the record and resolve the root and nodes; absent record is not an error. */
export async function readTreeShow(
  raw: string | null,
  dagGet: (cid: string) => Promise<unknown>,
): Promise<TreeShowData> {
  const record = parseTreeRecord(raw);
  if (record === null) return { root: null, updated: null, branches: [] };
  const tree = await readAuthorTree(record.root, dagGet);
  return { root: record.root, updated: record.updated, branches: tree.branches };
}

/** Human lines for `tree show`: every branch/collection/item path and CID. */
export function treeShowLines(data: TreeShowData): string {
  if (data.root === null) return 'no author tree record yet';
  const lines = [`root ${data.root}`];
  if (data.updated !== null) lines.push(`updated ${data.updated}`);
  for (const branch of data.branches) {
    lines.push(`${branch.name} ${branch.cid}`);
    for (const collection of branch.collections) {
      lines.push(`  ${branch.name}/${collection.name} ${collection.cid}`);
      for (const item of collection.items) {
        lines.push(
          `    ${branch.name}/${collection.name}/${item.key}  genesis ${item.genesis}  cid ${item.cid}`,
        );
      }
    }
  }
  return lines.join('\n');
}
