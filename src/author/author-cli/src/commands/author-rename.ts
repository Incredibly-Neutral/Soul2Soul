// ============================================================================
// s2s author rename — the author, its .s2s handle and the store key move
// together.
//
//   s2s author rename <new>            # rename the author and register <new>
//   s2s author rename <new> --check    # availability only, no transaction
//
// The author's name is the handle: the store key and the registry entry are one
// string, so a rename is two writes that must agree. The registry holds one
// name per Safe, and `register` reverts while the Safe still holds another, so
// a Safe holding a name is released first — and that release starts the 90-day
// cooldown on the old name for everyone, including this author.
//
// The new name is validated by the handle rules on the writing path before the
// store is read, and the registry's `check` is asked before the old name is
// released: a taken, cooling or reserved name costs the author nothing. `--check`
// is the exception: it asks the registry about any spelling, so a name the byte
// rules refuse still gets its reason rather than a usage error. The records
// module is resolved before the release for the same reason.
//
// A Safe the key does not solely own gets no transaction: the release and the
// register come back as one `pending-safe` proposal, in that order, and the
// store keeps the old name until the Safe has registered the new one.
//
// Runs without `buildContext` (no Lit keys, no publication), but it does need
// the L2 RPC and the store's active author.
// ============================================================================

import type { Address } from 'viem';

import type { ParsedArgs } from '../lib/args';
import { flagBool, flagString } from '../lib/args';
import type { StoreCommandSpec } from '../lib/command';
import { CliError, UsageError, describeError } from '../lib/errors';
import type { CliOut } from '../lib/out';
import { buildRpcEndpoints } from '../adapters/rpc';
import {
  authorContractsFactory,
  defaultAuthorContractsSeam,
  type SafeCall,
} from '../core/author-contracts';
import { defaultRecordsSeam, resolveRecords, type RecordsResolution } from '../core/author-records';
import {
  asRegistryAddress,
  authorRegistryAddress,
  defaultRegistrySeam,
  defaultRegistryWriteSeam,
  handleReasonLabel,
  handleReasonSentence,
  handleRuleViolation,
  requireRegistryDeployed,
  sendRename,
  ZERO_ADDRESS,
  type HandleCheck,
  type RegistryDeps,
  type RegistryEntry,
} from '../core/author-registry';
import {
  activeAuthorRecord,
  pendingReplacementIn,
  readAuthors,
  renameAuthor,
  type AuthorsStore,
} from '../core/authors';
import { loadConfig, type CliConfig } from '../core/config';

export type AuthorRenameAction = 'author.rename' | 'author.rename.check';

/** The machine block: the store row before and after, and the registry answer. */
export interface AuthorRenameResult {
  action: AuthorRenameAction;
  safe: Address;
  /** The name asked for. */
  name: string;
  /** The store row the rename started from. */
  previous: string;
  /** What the Safe holds after the run; the old name while a proposal is pending. */
  handle: string | null;
  version: number | null;
  records: Address | null;
  available: boolean | null;
  reason: number | null;
  /** True only when the store row moved in this run. */
  changed: boolean;
  /** Present only when the write is a proposal the Safe's owners must sign. */
  state?: 'pending-safe';
  note?: string;
  /** The self-call(s) to propose; present with `state: 'pending-safe'`. */
  safeTxs?: SafeCall[];
}

/** The registry reads, the store move and the one runner seam. */
export interface AuthorRenameDeps extends RegistryDeps {
  store(): AuthorsStore;
  config(): CliConfig;
  /** Config → factory → implementation → the Safe's module. */
  resolveRecords(opts: { safe: Address; rpcUrl: string }): Promise<RecordsResolution>;
  /** The Safe's enabled-module list — the proof the module is installed. */
  readEnabled(opts: { safe: Address; rpcUrl: string }): Promise<Address[]>;
  /** Move the stored row; the real one rewrites `authors.json`. */
  rename(from: string, to: string): void;
}

export function authorRenameDeps(overrides: Partial<AuthorRenameDeps> = {}): AuthorRenameDeps {
  const config = overrides.config ?? (() => loadConfig());
  return {
    ...defaultRegistrySeam,
    ...defaultRegistryWriteSeam,
    store: overrides.store ?? (() => readAuthors()),
    config,
    resolveRecords:
      overrides.resolveRecords ??
      ((opts) =>
        resolveRecords({ ...opts, factory: authorContractsFactory(config()) }, defaultRecordsSeam)),
    readEnabled:
      overrides.readEnabled ??
      (async (opts) => (await defaultAuthorContractsSeam.readEnabled(opts)).modules),
    rename: overrides.rename ?? ((from, to) => void renameAuthor(from, to)),
    ...overrides,
  };
}

/** The active author's Safe, or a usage error naming how to get one. */
function requireAuthor(deps: AuthorRenameDeps): {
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
  return { name: author.name, safe: author.safe as Address, privateKey: author.privateKey };
}

/** The L2 endpoint, or a failure naming the setting that supplies one. */
function requireRpc(config: CliConfig): string {
  const rpcUrl = buildRpcEndpoints(config).L2[0];
  if (!rpcUrl) throw new CliError('no L2 RPC configured — set S2S_RPC_L2 or rpc.l2 in config');
  return rpcUrl;
}

/**
 * The records pointer for the register that follows: the same resolution the
 * install and `author bio` perform, including the enabled-list proof.
 */
async function recordsForRename(
  safe: Address,
  rpcUrl: string,
  override: string | undefined,
  deps: AuthorRenameDeps,
): Promise<{ records: Address; source: 'flag' | undefined }> {
  if (override !== undefined) {
    const records = asRegistryAddress(override, '--records');
    if (!(await deps.readHasCode({ address: records, rpcUrl }))) {
      throw new CliError(
        `--records ${records} has no code — pass the records module this Safe has enabled`,
      );
    }
    return { records, source: 'flag' };
  }

  let resolved: RecordsResolution;
  try {
    resolved = await deps.resolveRecords({ safe, rpcUrl });
  } catch (err) {
    throw new CliError(`could not read the records module for ${safe}: ${describeError(err)}`);
  }
  if (!resolved.deployed) {
    throw new CliError(
      `the author factory ${resolved.factory} is not deployed — run \`s2s author init\` first`,
    );
  }
  if (resolved.implementation === null) {
    throw new CliError(
      `the author factory ${resolved.factory} has no records implementation set — run \`s2s author init\` first`,
    );
  }
  if (resolved.address === null) {
    throw new CliError(
      `the Safe ${safe} has no records module — run \`s2s author init\` to install it`,
    );
  }
  const enabled = await deps.readEnabled({ safe, rpcUrl });
  const installed = enabled.some((entry) => entry.toLowerCase() === resolved.address!.toLowerCase());
  if (!installed) {
    throw new CliError(
      `the records module ${resolved.address} is not enabled on the Safe ${safe} — run \`s2s author init\` to install it`,
    );
  }
  return { records: resolved.address, source: undefined };
}

/** `<name>.s2s` in the human block; the JSON keeps the bare name. */
function displayName(name: string | null): string {
  return name === null ? '(none)' : `${name}.s2s`;
}

function lines(entries: readonly [string, string][]): string {
  return entries
    .map(([label, value]) => (label === '' ? `              ${value}` : `${label.padEnd(12)}: ${value}`))
    .join('\n');
}

/** The note and the self-calls a multisig report hands to the owners. */
function proposalEntries(result: AuthorRenameResult): [string, string][] {
  const entries: [string, string][] = [];
  if (result.note) entries.push(['', `(${result.note})`]);
  const calls = result.safeTxs ?? [];
  calls.forEach((call, index) => {
    entries.push(['', `(Safe call ${String(index + 1)} of ${String(calls.length)})`]);
    entries.push(['  to', call.to]);
    entries.push(['  data', call.data]);
  });
  return entries;
}

export async function runAuthorRename(
  out: CliOut,
  args: ParsedArgs,
  deps: AuthorRenameDeps = authorRenameDeps(),
): Promise<void> {
  const check = flagBool(args.flags, 'check');
  const registryFlag = flagString(args.flags, 'registry');
  const recordsFlag = flagString(args.flags, 'records');
  const name = args.positionals[0];

  if (name === undefined) {
    throw new UsageError('the rename takes one name — run `s2s author rename <new>`');
  }
  if (args.positionals.length > 1) {
    throw new UsageError('the rename takes one name');
  }
  // The writing path refuses a non-handle before the store is read: nothing is
  // written and no transaction is built for a name the registry would reject
  // anyway. --check is deliberately not validated here; see the branch below.
  if (!check) {
    const violation = handleRuleViolation(name);
    if (violation !== null) {
      throw new UsageError(`${violation} — nothing was renamed`);
    }
  }

  const author = requireAuthor(deps);
  const config = deps.config();
  const rpcUrl = requireRpc(config);
  const registry = authorRegistryAddress(config, registryFlag);
  await requireRegistryDeployed(registry, rpcUrl, deps);

  const read = { registry, rpcUrl };
  const base = { safe: author.safe, name, previous: author.name };

  // --check: availability only, and any spelling is a fair question for the
  // registry — a name the local byte rules refuse still reports its reason.
  // Nothing is sent, whatever the answer.
  if (check) {
    const status: HandleCheck = await deps.check({ ...read, handle: name });
    const result: AuthorRenameResult = {
      action: 'author.rename.check',
      ...base,
      handle: null,
      version: null,
      records: null,
      available: status.available,
      reason: status.reason,
      changed: false,
    };
    out.result(
      result,
      lines([
        ['author', author.name],
        ['safe', author.safe],
        ['registry', registry],
        ['name', displayName(name)],
        ['available', status.available ? 'yes' : 'no'],
        ['reason', `${handleReasonLabel(status.reason)} (${String(status.reason)})`],
      ]),
    );
    return;
  }

  // A rotation puts two rows in the store for one Safe, and only one of them
  // holds a key that owns it. Renaming either mid-swap would orphan the other,
  // so v1 refuses until the rotation settles.
  const pending = pendingReplacementIn(deps.store(), author.safe);
  if (pending) {
    throw new CliError(
      `a rotation is in flight on ${author.safe} ('${pending.name}' is filed to replace '${pending.replaces}') — finish it with \`s2s signer confirm\` or re-run \`s2s signer rotate\`; nothing was renamed`,
    );
  }

  const current = await deps.nameOf({ ...read, safe: author.safe });

  // The registry already holding the new name is either the ordinary no-op or
  // a store row that did not follow an earlier successful rename. In the second
  // case the store catches up here: nothing is sent, but the row moves and the
  // run reports `changed: true`.
  if (current === name) {
    const entry: RegistryEntry = await deps.entry({ ...read, handle: name });
    const records = entry.recordsLocation === ZERO_ADDRESS ? null : entry.recordsLocation;
    const stored = author.name;
    if (stored !== name) {
      deps.rename(stored, name);
      const result: AuthorRenameResult = {
        action: 'author.rename',
        ...base,
        handle: name,
        version: entry.version,
        records,
        available: null,
        reason: null,
        changed: true,
      };
      out.result(
        result,
        lines([
          ['author', name],
          ['safe', author.safe],
          ['registry', registry],
          ['name', displayName(name)],
          ['previous', displayName(stored)],
          ['version', String(entry.version)],
          ['records', records ?? '(none)'],
          ['', `(the registry already holds '${name}'; renamed the author from '${stored}')`],
        ]),
      );
      return;
    }
    const result: AuthorRenameResult = {
      action: 'author.rename',
      ...base,
      handle: name,
      version: entry.version,
      records,
      available: null,
      reason: null,
      changed: false,
    };
    out.result(
      result,
      lines([
        ['author', author.name],
        ['safe', author.safe],
        ['registry', registry],
        ['name', displayName(name)],
        ['version', String(entry.version)],
        ['records', records ?? '(none)'],
        ['', `(nothing to do — the author is already '${name}')`],
      ]),
    );
    return;
  }

  // Ask the registry before the old name is touched: a taken, cooling or
  // reserved name must cost the author nothing.
  const status = await deps.check({ ...read, handle: name });
  if (!status.available) {
    throw new CliError(
      `cannot rename to '${name}': ${handleReasonSentence(name, status.reason)}; nothing was sent — the author is still '${author.name}'`,
    );
  }

  // The register needs a records module. Resolving it now keeps a missing
  // module from releasing the old name first.
  const { records, source } = await recordsForRename(author.safe, rpcUrl, recordsFlag, deps);

  out.log(
    current === null
      ? `registering '${name}' on the registry ${registry} and renaming the author…`
      : `releasing '${current}' and registering '${name}' on the registry ${registry}…`,
  );
  const renamed = await sendRename(
    {
      registry,
      safe: author.safe,
      current,
      next: name,
      records,
      config,
      privateKey: author.privateKey,
      rpcUrl,
      ...(source === 'flag' ? { recordsSource: 'flag' as const } : {}),
    },
    deps,
  );

  if (renamed.state === 'pending-safe') {
    const result: AuthorRenameResult = {
      action: 'author.rename',
      ...base,
      handle: renamed.handle,
      version: renamed.version,
      records: renamed.records ?? records,
      available: null,
      reason: null,
      changed: false,
      state: 'pending-safe' as const,
      ...(renamed.note ? { note: renamed.note } : {}),
      ...(renamed.safeTxs ? { safeTxs: renamed.safeTxs } : {}),
    };
    out.result(
      result,
      lines([
        ['author', author.name],
        ['safe', author.safe],
        ['registry', registry],
        ['name', displayName(name)],
        ['previous', displayName(author.name)],
        ['records', records],
        ...proposalEntries(result),
        ['', `(the author store still files '${author.name}' until the Safe registers '${name}')`],
      ]),
    );
    return;
  }

  deps.rename(author.name, name);
  const result: AuthorRenameResult = {
    action: 'author.rename',
    ...base,
    handle: renamed.handle,
    version: renamed.version,
    records: renamed.records ?? records,
    available: null,
    reason: null,
    changed: true,
  };
  const human: [string, string][] = [
    ['author', name],
    ['safe', author.safe],
    ['registry', registry],
    ['name', displayName(renamed.handle)],
    ['previous', displayName(author.name)],
    ['version', renamed.version === null ? '(none)' : String(renamed.version)],
    ['records', renamed.records ?? records],
  ];
  human.push([
    '',
    renamed.released === null
      ? `(registered '${name}' and renamed the author)`
      : `(renamed '${author.name}' to '${name}')`,
  ]);
  if (renamed.released !== null) {
    human.push([
      '',
      `('${renamed.released}' is cooling down for 90 days — nobody can register it, this author included)`,
    ]);
  }
  out.result(result, lines(human));
}

export const authorRename: StoreCommandSpec = {
  name: 'rename',
  summary: "Rename the author and its .s2s handle; the store entry moves with it.",
  params: '<new>',
  needsGateway: true,
  flags: {
    registry: {
      type: 'string',
      summary: 'registry address to use instead of contracts.registry',
      value: '<address>',
    },
    records: {
      type: 'string',
      summary: 'records module to register (must have code; stored as given)',
      value: '<address>',
    },
    check: { type: 'boolean', summary: 'report availability only; send nothing' },
  },
  async run(out: CliOut, args: ParsedArgs) {
    await runAuthorRename(out, args);
  },
};
