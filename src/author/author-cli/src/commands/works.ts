// ============================================================================
// s2s works — the author's curated list of published works.
//
//   s2s works [--json]                         read the record
//   s2s works append <note> [--path <path>]    render a note and record it
//   s2s works remove <genesis> [--publication <address>]
//
// The list is one JSON record on the author Safe's records module under `works`.
// `append` renders through `authorWrite` with the same options as `preview`, so
// the record names the same genesis, publication module and page path the
// preview produced; it does not offer, publish or append a draft.
//
// The write is a Safe self-call. A key that solely owns the Safe sends it; on a
// multisig the call is returned in `safeTxs` and nothing is sent (`pending-safe`).
// Every sent write is proved by reading the record back, never by its hash.
// ============================================================================

import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { flagBool, flagString } from '../lib/args';
import type { ParsedArgs } from '../lib/args';
import type { CommandSpec, StoreCommandSpec } from '../lib/command';
import { CliError, UsageError } from '../lib/errors';
import type { CliOut } from '../lib/out';
import { buildRpcEndpoints } from '../adapters/rpc';
import type { SafeRunnerHandle } from '../adapters/tx-runner';
import { authorSafeState } from '../core/author-safe';
import {
  authorContractsFactory,
  defaultAuthorContractsSeam,
  solelyOwned,
  type SafeOwners,
} from '../core/author-contracts';
import {
  defaultRecordsSeam,
  requireInstalledRecords,
  resolveRecords,
  sendRecordCall,
  setRecordCall,
  WORKS_KEY,
  type RecordsCall,
  type RecordsResolution,
} from '../core/author-records';
import { authorWrite, type AuthorWriteOptions, type AuthorWriteResult } from '../core/author';
import { activeAuthorRecord, readAuthors, type AuthorsStore } from '../core/authors';
import { loadConfig, type CliConfig } from '../core/config';
import type { CliContext } from '../core/context';
import {
  findWork,
  normaliseGenesis,
  normalisePath,
  parseWorks,
  removeWorks,
  serialiseWorks,
  upsertWork,
  type WorkEntry,
  type WorksRecord,
} from '../core/works';
import { NOTE_FLAGS } from './flags';
import { requireNotePath, resolvePublication } from './helpers';

/** Where a write ended: sent and read back, or waiting for the Safe's owners. */
type WriteState = 'written' | 'pending-safe';

/** The reads, the write and the sources of ambient state; a test replaces them whole. */
export interface WorksDeps {
  store(): AuthorsStore;
  config(): CliConfig;
  /** Config → factory → implementation → the Safe's module. */
  resolve(opts: { safe: Address; rpcUrl: string }): Promise<RecordsResolution>;
  readRecord(opts: { module: Address; key: string; rpcUrl: string }): Promise<string | null>;
  /** The Safe's enabled-module list — the proof the module is installed. */
  readEnabled(opts: { safe: Address; rpcUrl: string }): Promise<Address[]>;
  /** Owners and threshold — what tells a sole-owner Safe from a multisig. */
  readOwners(opts: { safe: Address; rpcUrl: string }): Promise<SafeOwners>;
  openRunner(opts: {
    config: CliConfig;
    privateKey: Hex;
    rpcUrl: string;
    safe: Address;
  }): Promise<Pick<SafeRunnerHandle, 'genericTx'>>;
  /** The active author's Safe and the key that signs for it (`append`). */
  safe(ctx: CliContext): Promise<{ address: Address; privateKey: string }>;
  write(
    ctx: CliContext,
    notePath: string,
    publication: string,
    opts: AuthorWriteOptions,
  ): Promise<AuthorWriteResult>;
}

export function worksDeps(overrides: Partial<WorksDeps> = {}): WorksDeps {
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
    write: overrides.write ?? authorWrite,
  };
}

/** The active author's Safe, or a usage error naming how to get one. */
function requireAuthor(deps: WorksDeps): { name: string; safe: Address; privateKey: string } {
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

/** Read and parse the record after the module has been proved. */
async function readWorks(module: Address, rpcUrl: string, deps: WorksDeps): Promise<WorksRecord> {
  const raw = await deps.readRecord({ module, key: WORKS_KEY, rpcUrl });
  return parseWorks(raw);
}

/**
 * One write, routed by who owns the Safe. A sole owner sends the self-call and
 * the record is read back afterwards. On a multisig nothing is sent: the call is
 * returned for the owners to propose, because one key cannot complete it.
 */
async function writeWorks(
  args: {
    safe: Address;
    module: Address;
    value: string;
    privateKey: string;
    config: CliConfig;
    rpcUrl: string;
    out: CliOut;
  },
  deps: WorksDeps,
): Promise<{ state: WriteState; safeTxs?: RecordsCall[] }> {
  const eoa = privateKeyToAccount(args.privateKey as Hex).address;
  const owners = await deps.readOwners({ safe: args.safe, rpcUrl: args.rpcUrl });
  const call = setRecordCall(args.module, WORKS_KEY, args.value);
  if (!solelyOwned(owners, eoa)) {
    args.out.log(
      `the Safe ${args.safe} is not solely owned by this key; its owners must propose the write:`,
    );
    args.out.log(`  to:   ${call.to}`);
    args.out.log(`  data: ${call.data}`);
    return { state: 'pending-safe', safeTxs: [call] };
  }
  args.out.log(`writing the works record on ${args.module}…`);
  await sendRecordCall(
    args.module,
    'setRecord',
    [WORKS_KEY, args.value],
    { safe: args.safe, privateKey: args.privateKey },
    args.config,
    args.rpcUrl,
    deps,
  );
  return { state: 'written' };
}

function pathOf(entry: WorkEntry): string {
  return entry.path ?? '(none)';
}

/** `s2s works` — read the record. */
export async function runWorksRead(out: CliOut, deps: WorksDeps = worksDeps()): Promise<void> {
  const author = requireAuthor(deps);
  const config = deps.config();
  const rpcUrl = requireRpc(config);
  const module = await requireInstalledRecords(author.safe, rpcUrl, deps);
  const record = await readWorks(module, rpcUrl, deps);

  if (record.works.length === 0) {
    out.result({ action: 'works', safe: author.safe, records: module, works: [] }, 'no works yet');
    return;
  }
  out.result(
    { action: 'works', safe: author.safe, records: module, works: record.works },
    [
      `${String(record.works.length)} work${record.works.length === 1 ? '' : 's'} on ${author.safe}`,
      ...record.works.map((entry) => `  ${entry.genesis}  ${entry.publication}  ${pathOf(entry)}`),
    ].join('\n'),
  );
}

/** `s2s works append <note>` — render, then record the result. */
export async function runWorksAppend(
  ctx: CliContext,
  args: ParsedArgs,
  deps: WorksDeps = worksDeps(),
): Promise<void> {
  if (args.positionals.length > 1) {
    throw new UsageError('`works append` takes one <note>');
  }
  const notePath = requireNotePath(args);
  const publication = await resolvePublication(ctx, args, notePath);

  // A bad `--path` must fail before the render: the render uploads the note and
  // rewrites its frontmatter, so validating afterwards would leave both behind.
  const pathFlag = flagString(args.flags, 'path');
  const pathOverride =
    pathFlag === undefined ? undefined : pathFlag === '' ? undefined : normalisePath(pathFlag);

  const write = await deps.write(ctx, notePath, publication, {
    render: true,
    publish: false,
    offer: false,
    allowPlaintext: flagBool(args.flags, 'allow-plaintext'),
  });
  if (!write.module) {
    throw new CliError(
      `the publication ${publication} resolved no module address — the work was not recorded`,
    );
  }

  const genesis = normaliseGenesis(write.objectId);
  const path =
    pathFlag !== undefined
      ? pathOverride
      : write.render
        ? normalisePath(write.render.path)
        : undefined;

  const entry: WorkEntry = { genesis, publication: getAddress(write.module) };
  if (path !== undefined) entry.path = path;

  const { address: safe, privateKey } = await deps.safe(ctx);
  const rpcUrl = requireRpc(deps.config());
  const module = await requireInstalledRecords(safe, rpcUrl, deps);
  const existing = await readWorks(module, rpcUrl, deps);
  const next = upsertWork(existing, entry);
  const value = serialiseWorks(next);
  const written = await writeWorks(
    { safe, module, value, privateKey, config: deps.config(), rpcUrl, out: ctx.out },
    deps,
  );

  if (written.state === 'pending-safe') {
    ctx.out.result(
      {
        action: 'works.append',
        genesis,
        publication: entry.publication,
        ...(path !== undefined ? { path } : {}),
        count: next.works.length,
        entry,
        state: 'pending-safe',
        safeTxs: written.safeTxs,
      },
      [
        `Proposed ${genesis} for ${entry.publication}`,
        `  path  : ${pathOf(entry)}`,
        `  works : ${String(next.works.length)}`,
        "  state : pending-safe — the Safe's owners must propose the call above",
      ].join('\n'),
    );
    return;
  }

  const readBack = await readWorks(module, rpcUrl, deps);
  const stored = findWork(readBack, genesis, entry.publication);
  if (stored.path !== entry.path) {
    throw new CliError(
      `the works record read back path ${pathOf(stored)} for ${genesis}, not ${pathOf(entry)} — the write may not have landed`,
    );
  }
  ctx.out.result(
    {
      action: 'works.append',
      genesis,
      publication: stored.publication,
      ...(stored.path !== undefined ? { path: stored.path } : {}),
      count: readBack.works.length,
      entry: stored,
    },
    [
      `Recorded ${genesis} for ${stored.publication}`,
      `  path  : ${pathOf(stored)}`,
      `  works : ${String(readBack.works.length)}`,
    ].join('\n'),
  );
}

/** `s2s works remove <genesis>` — drop one work, or one publication pair. */
export async function runWorksRemove(
  out: CliOut,
  args: ParsedArgs,
  deps: WorksDeps = worksDeps(),
): Promise<void> {
  if (args.positionals.length !== 1) {
    throw new UsageError('`works remove` takes one <genesis>');
  }
  const genesisArg = args.positionals[0];
  if (genesisArg === undefined) {
    throw new UsageError('`works remove` takes one <genesis>');
  }
  const genesis = normaliseGenesis(genesisArg);
  const publicationFlag = flagString(args.flags, 'publication');
  if (publicationFlag !== undefined && !isAddress(publicationFlag)) {
    throw new UsageError(`--publication is not an address: ${publicationFlag}`);
  }
  const publication = publicationFlag !== undefined ? getAddress(publicationFlag) : undefined;

  const author = requireAuthor(deps);
  const config = deps.config();
  const rpcUrl = requireRpc(config);
  const module = await requireInstalledRecords(author.safe, rpcUrl, deps);
  const existing = await readWorks(module, rpcUrl, deps);
  const next = removeWorks(existing, genesis, publication);
  const removed = existing.works.length - next.works.length;
  if (removed === 0) {
    out.result(
      { action: 'works.remove', genesis, publication, removed: 0 },
      `no work ${genesis}${publication ? ` for ${publication}` : ''} on ${author.safe} — nothing to remove`,
    );
    return;
  }

  const value = serialiseWorks(next);
  const written = await writeWorks(
    { safe: author.safe, module, value, privateKey: author.privateKey, config, rpcUrl, out },
    deps,
  );

  if (written.state === 'pending-safe') {
    out.result(
      {
        action: 'works.remove',
        genesis,
        ...(publication !== undefined ? { publication } : {}),
        removed,
        state: 'pending-safe',
        safeTxs: written.safeTxs,
      },
      [
        `Proposed removing ${String(removed)} ${removed === 1 ? 'entry' : 'entries'} for ${genesis}`,
        "  state : pending-safe — the Safe's owners must propose the call above",
      ].join('\n'),
    );
    return;
  }

  const readBack = await readWorks(module, rpcUrl, deps);
  const stillThere = readBack.works.some(
    (entry) =>
      entry.genesis === genesis &&
      (publication === undefined || entry.publication.toLowerCase() === publication.toLowerCase()),
  );
  if (stillThere) {
    throw new CliError(
      `the works record still lists ${genesis}${publication ? ` for ${publication}` : ''} after the write — it may not have landed`,
    );
  }
  out.result(
    {
      action: 'works.remove',
      genesis,
      ...(publication !== undefined ? { publication } : {}),
      removed,
      count: readBack.works.length,
    },
    [
      `Removed ${String(removed)} ${removed === 1 ? 'entry' : 'entries'} for ${genesis}`,
      `  works : ${String(readBack.works.length)}`,
    ].join('\n'),
  );
}

export const worksRead: StoreCommandSpec = {
  name: 'works',
  summary: 'Read the curated works list on the active author Safe.',
  flags: {},
  run: (out) => runWorksRead(out),
};

export const worksAppend: CommandSpec = {
  name: 'append',
  summary: 'Render a note and record it in the works list.',
  params: '<note>',
  detail:
    "Renders the publication's current version with this note, like `s2s author preview`, then writes the genesis, publication module and render path as one entry. Makes no offer and appends no draft.",
  flags: {
    ...NOTE_FLAGS,
    path: {
      type: 'string',
      value: '<path>',
      summary: 'record this page path instead of the render path; an empty value records none',
    },
  },
  run: (ctx, args) => runWorksAppend(ctx, args),
};

export const worksRemove: StoreCommandSpec = {
  name: 'remove',
  summary: 'Drop a work, or one publication pair, from the works list.',
  params: '<genesis>',
  flags: {
    publication: {
      type: 'string',
      value: '<address>',
      summary: "remove only this publication module's entry for the genesis",
    },
  },
  run: (out, args) => runWorksRemove(out, args),
};
