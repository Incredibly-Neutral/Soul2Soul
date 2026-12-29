// ============================================================================
// s2s tree — the author-side author tree commands.
//
//   s2s tree add <path...> --branch <name> --collection <name> [--publication <ens>] [--json]
//   s2s tree show [--json]
//
// The tree is a content-addressed DAG (root → branch → collection → leaf) whose
// pointer is one small JSON record under the author Safe's records module key
// `tree`. `add` uploads content items and rebuilds the tree; `show` reads the
// record and resolves every node through `dagGet`. Neither appends a draft,
// offers, renders or writes anything to a publication's chain log.
//
// `show` is a store command (no CliContext): it needs the active author Safe,
// its records module and the configured IPFS read path, like `works list`.
// `add` needs a context for encryption and Kubo writes.
// ============================================================================

import { getAddress, type Address, type Hex } from 'viem';

import { flagString } from '../lib/args';
import type { ParsedArgs } from '../lib/args';
import type { CommandSpec, StoreCommandSpec } from '../lib/command';
import { CliError, UsageError } from '../lib/errors';
import type { CliOut } from '../lib/out';
import type { SafeRunnerHandle } from '../adapters/tx-runner';
import { createIpfs } from '../adapters/ipfs';
import { buildRpcEndpoints } from '../adapters/rpc';
import { authorSafeState } from '../core/author-safe';
import {
  authorContractsFactory,
  defaultAuthorContractsSeam,
  type SafeOwners,
} from '../core/author-contracts';
import {
  defaultRecordsSeam,
  requireInstalledRecords,
  resolveRecords,
  type RecordsResolution,
} from '../core/author-records';
import { activeAuthorRecord, readAuthors, type AuthorsStore } from '../core/authors';
import { loadConfig, type CliConfig } from '../core/config';
import type { CliContext } from '../core/context';
import { writeAuthorRecord } from '../core/record-write';
import {
  addTreeNotes,
  expandNotePaths,
  readTreeShow,
  TREE_KEY,
  treeIngestDeps,
  treeShowLines,
  validateTreeSegment,
  type TreeAddOutcome,
  type TreeAddOptions,
  type TreeIngestDeps,
  type TreeShowData,
} from '../core/tree';

/** The reads, the write and the sources of ambient state for `tree add`. */
export interface TreeAddDeps {
  store(): AuthorsStore;
  config(): CliConfig;
  resolve(opts: { safe: Address; rpcUrl: string }): Promise<RecordsResolution>;
  readRecord(opts: { module: Address; key: string; rpcUrl: string }): Promise<string | null>;
  readEnabled(opts: { safe: Address; rpcUrl: string }): Promise<Address[]>;
  readOwners(opts: { safe: Address; rpcUrl: string }): Promise<SafeOwners>;
  openRunner(opts: {
    config: CliConfig;
    privateKey: Hex;
    rpcUrl: string;
    safe: Address;
  }): Promise<Pick<SafeRunnerHandle, 'genericTx'>>;
  safe(ctx: CliContext): Promise<{ address: Address; privateKey: string }>;
  /** Ingest seams a test replaces (upload/dag/files/encrypt/record read-write). */
  ingest?: Partial<TreeIngestDeps>;
}

export function treeAddDeps(overrides: Partial<TreeAddDeps> = {}): TreeAddDeps {
  const config = overrides.config ?? (() => loadConfig());
  return {
    store: overrides.store ?? (() => readAuthors()),
    config,
    resolve:
      overrides.resolve ??
      ((opts) =>
        resolveRecords({ ...opts, factory: authorContractsFactory(config()) }, defaultRecordsSeam)),
    readRecord: overrides.readRecord ?? ((opts) => defaultRecordsSeam.record(opts)),
    readEnabled:
      overrides.readEnabled ??
      (async (opts) => (await defaultAuthorContractsSeam.readEnabled(opts)).modules),
    readOwners: overrides.readOwners ?? ((opts) => defaultAuthorContractsSeam.readOwners(opts)),
    openRunner: overrides.openRunner ?? ((opts) => defaultAuthorContractsSeam.openRunner(opts)),
    safe:
      overrides.safe ??
      (async (ctx) => {
        const state = await authorSafeState(ctx);
        const privateKey = ctx.config.privateKey;
        if (privateKey === undefined) {
          throw new CliError(
            'no private key configured — run `s2s author new` or set S2S_PRIVATE_KEY',
          );
        }
        return { address: state.address, privateKey };
      }),
    ...(overrides.ingest === undefined ? {} : { ingest: overrides.ingest }),
  };
}

/** The reads `tree show` needs; a test replaces them whole. */
export interface TreeShowDeps {
  store(): AuthorsStore;
  config(): CliConfig;
  resolve(opts: { safe: Address; rpcUrl: string }): Promise<RecordsResolution>;
  readRecord(opts: { module: Address; key: string; rpcUrl: string }): Promise<string | null>;
  readEnabled(opts: { safe: Address; rpcUrl: string }): Promise<Address[]>;
  dagGet(cid: string): Promise<unknown>;
}

export function treeShowDeps(overrides: Partial<TreeShowDeps> = {}): TreeShowDeps {
  const config = overrides.config ?? (() => loadConfig());
  return {
    store: overrides.store ?? (() => readAuthors()),
    config,
    resolve:
      overrides.resolve ??
      ((opts) =>
        resolveRecords({ ...opts, factory: authorContractsFactory(config()) }, defaultRecordsSeam)),
    readRecord: overrides.readRecord ?? ((opts) => defaultRecordsSeam.record(opts)),
    readEnabled:
      overrides.readEnabled ??
      (async (opts) => (await defaultAuthorContractsSeam.readEnabled(opts)).modules),
    dagGet: overrides.dagGet ?? ((cid) => createIpfs(config()).dagGet(cid)),
  };
}

/** The active author's Safe, or a usage error naming how to get one. */
function requireAuthor(deps: { store(): AuthorsStore; config(): CliConfig }): {
  name: string;
  safe: Address;
  privateKey: string;
} {
  const author = activeAuthorRecord(deps.store());
  if (!author) {
    throw new UsageError('no active author — run `s2s author new <name>` to add one');
  }
  if (!author.safe) {
    throw new CliError(
      `author '${author.name}' has no Safe address yet — run \`s2s author init\` first`,
    );
  }
  return { name: author.name, safe: getAddress(author.safe), privateKey: author.privateKey };
}

/** The L2 endpoint, or a failure naming the setting that supplies one. */
function requireRpc(config: CliConfig): string {
  const rpcUrl = buildRpcEndpoints(config).L2[0];
  if (!rpcUrl) throw new CliError('no L2 RPC configured — set S2S_RPC_L2 or rpc.l2 in config');
  return rpcUrl;
}

function requireTreeFlag(args: ParsedArgs, name: 'branch' | 'collection'): string {
  const value = flagString(args.flags, name);
  if (value === undefined || value.trim() === '') {
    throw new UsageError(`missing required flag: --${name} <name>`);
  }
  return validateTreeSegment(value, name);
}

function validateAddArgs(args: ParsedArgs): { branch: string; collection: string } {
  if (args.positionals.length === 0) {
    throw new UsageError(
      's2s tree add <path...> --branch <name> --collection <name> — at least one note or folder is required',
    );
  }
  return {
    branch: requireTreeFlag(args, 'branch'),
    collection: requireTreeFlag(args, 'collection'),
  };
}

function treeAddHuman(outcome: TreeAddOutcome, module: Address): string {
  const count = outcome.items.length;
  return [
    `Added ${String(count)} ${count === 1 ? 'note' : 'notes'} to ${outcome.branch}/${outcome.collection}`,
    ...outcome.items.flatMap((item) => [
      `  ${item.note}`,
      `    key     : ${item.key}`,
      `    genesis : ${item.genesis}`,
      `    cid     : ${item.cid}`,
      `    publication : ${item.publication}`,
      `    frontmatter : ${item.frontmatterWritten ? 'written' : 'unchanged'}`,
    ]),
    `  root   : ${outcome.root}`,
    outcome.state === 'pending-safe'
      ? "  state  : pending-safe — the Safe's owners must propose the call above"
      : `  record : written on ${module} (read back)`,
  ].join('\n');
}

/** `s2s tree add <path...> --branch <name> --collection <name> [--publication <ens>]`. */
export async function runTreeAdd(
  ctx: CliContext,
  args: ParsedArgs,
  deps: TreeAddDeps = treeAddDeps(),
): Promise<void> {
  const { branch, collection } = validateAddArgs(args);
  // Expand early so a bad path fails before any chain read for the record route.
  const paths = expandNotePaths(args.positionals);
  const publicationFlag = flagString(args.flags, 'publication');

  const author = await deps.safe(ctx);
  const config = deps.config();
  const rpcUrl = requireRpc(config);
  const module = await requireInstalledRecords(author.address, rpcUrl, deps);

  const options: TreeAddOptions = {
    paths,
    branch,
    collection,
    pathsExpanded: true,
    ...(publicationFlag === undefined ? {} : { publication: publicationFlag }),
  };
  const ingest = treeIngestDeps(ctx, {
    ...deps.ingest,
    safeState: deps.ingest?.safeState ?? (() => Promise.resolve({ address: author.address })),
    readRecord:
      deps.ingest?.readRecord ?? (() => deps.readRecord({ module, key: TREE_KEY, rpcUrl })),
    writeRecord:
      deps.ingest?.writeRecord ??
      ((value) =>
        writeAuthorRecord(
          {
            safe: author.address,
            module,
            key: TREE_KEY,
            value,
            privateKey: author.privateKey,
            config,
            rpcUrl,
            out: ctx.out,
          },
          deps,
        )),
  });

  const outcome = await addTreeNotes(ctx, options, ingest);
  const result = {
    action: 'tree.add',
    branch: outcome.branch,
    collection: outcome.collection,
    items: outcome.items,
    root: outcome.root,
    branches: outcome.branches,
    updated: outcome.updated,
    safe: author.address,
    records: { key: TREE_KEY, module, state: outcome.state },
    state: outcome.state,
    ...(outcome.safeTxs === undefined ? {} : { safeTxs: outcome.safeTxs }),
  };
  ctx.out.result(result, treeAddHuman(outcome, module));
}

/** `s2s tree show [--json]` — read the record and resolve the tree via dagGet. */
export async function runTreeShow(
  out: CliOut,
  args: ParsedArgs,
  deps: TreeShowDeps = treeShowDeps(),
): Promise<void> {
  if (args.positionals.length > 0) {
    throw new UsageError('`tree show` takes no arguments');
  }
  const author = requireAuthor(deps);
  const config = deps.config();
  const rpcUrl = requireRpc(config);
  const module = await requireInstalledRecords(author.safe, rpcUrl, deps);
  const raw = await deps.readRecord({ module, key: TREE_KEY, rpcUrl });
  const data: TreeShowData = await readTreeShow(raw, (cid) => deps.dagGet(cid));
  const result = {
    action: 'tree.show',
    safe: author.safe,
    records: module,
    root: data.root,
    updated: data.updated,
    branches: data.branches,
  };
  out.result(result, treeShowLines(data));
}

export const treeAdd: CommandSpec = {
  name: 'add',
  summary: 'Upload notes and add them to the author tree on the active author Safe.',
  params: '<path...>',
  detail:
    'Expands folders to their .md files (skipping _collection.md), uploads each note as a content item, writes its frontmatter back, and rebuilds the tree record under the records key `tree`. Makes no draft append, offer, render or publication write.',
  flags: {
    branch: {
      type: 'string',
      value: '<name>',
      summary: 'tree branch name (drafts or a publication name)',
    },
    collection: {
      type: 'string',
      value: '<name>',
      summary: 'collection name inside the branch (for example posts)',
    },
    publication: {
      type: 'string',
      value: '<ens>',
      summary:
        "publication ENS for the content items (default: note frontmatter, else the branch when it is not 'drafts')",
    },
  },
  validate: (args) => {
    validateAddArgs(args);
  },
  async run(ctx, args) {
    await runTreeAdd(ctx, args);
  },
};

export const treeShow: StoreCommandSpec = {
  name: 'show',
  summary: 'Print the author tree from the active author Safe.',
  flags: {},
  async run(out, args) {
    await runTreeShow(out, args);
  },
};
