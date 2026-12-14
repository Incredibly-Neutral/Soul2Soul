// ============================================================================
// s2s author init — deploy the author Safe and install the author contracts.
//
// 0xobsidian's `newAuthor` deploys the author Safe on Base on first use, then
// installs the modules the author needs (the drafts module and the protocol's
// records module, which holds the bio only). It does not install the
// owner-history module or its guard: a Safe that already carries them keeps
// them and this command reports them.
// Headless, that is an explicit step: predict (author address), initialize,
// install. Idempotent — running it again on a live Safe with the contracts
// already on it reports and exits.
//
// This is also the recovery path: `s2s author new` degrades every install
// failure to a warning pointing here, and an author whose Safe already exists
// is brought up to date by this command alone.
// ============================================================================

import type { Address } from 'viem';

import type { CliContext } from '../core/context';
import type { CommandSpec } from '../lib/command';
import { initAuthorSafe, type AuthorSafeInitResult } from '../core/author-safe';
import { installAuthorContracts, type InstallState } from '../core/author-contracts';
import { registerOnInstall } from '../core/author-registry';
import { describeError } from '../lib/errors';
import {
  activeAuthorRecord,
  readAuthors,
  rememberAuthorContracts,
  rememberAuthorSafe,
  type AuthorsStore,
} from '../core/authors';
import type { CliOut } from '../lib/out';

/** What the result says about the author contracts. */
export interface ContractsReport {
  factory: string | null;
  drafts: string | null;
  ownerHistory: string | null;
  guard: string | null;
  /** The generic records module on the Safe, or null when it has none. */
  records: string | null;
  /** Why `records` is null or not yet enabled, when there is a reason. */
  recordsNote?: string;
  /** The handle the Safe holds after the run, or null when it holds none. */
  handle: string | null;
  /** Why `handle` is null or was not registered, when there is a reason. */
  handleNote?: string;
  /** The Safe self-calls the owners must propose to register the handle. */
  handleSafeTxs?: { to: string; data: string }[];
  state: InstallState;
  txs: string[];
  /** Why the install is `skipped` or `pending-safe`, as core reported it. */
  note?: string;
  safeTx?: { to: string; data: string };
  /** Every Safe call the owners must propose, in order; `safeTx` is the last. */
  safeTxs?: { to: string; data: string }[];
}

/**
 * The name to register, from the active author in the store. Independent of
 * which layer supplied the key: `S2S_PRIVATE_KEY` and a project file do not
 * carry a name, but the author the store has active still does.
 */
function activeStoredName(store: AuthorsStore = readAuthors()): {
  name?: string;
  note?: string;
} {
  const author = activeAuthorRecord(store);
  if (!author) return { note: 'the author store has no active author' };
  if (!author.name) return { note: 'the active author has no name' };
  return { name: author.name };
}

/**
 * Install the author contracts on the deployed Safe. Never throws: `init` has
 * already done its one job (the Safe), and a failed install leaves the author
 * re-runnable rather than half-created.
 */
async function installContracts(
  out: CliOut,
  ctx: CliContext,
  safe: Address,
  active: { name?: string; note?: string },
): Promise<ContractsReport> {
  const rpcUrl = ctx.rpcs.L2[0];
  if (!rpcUrl) {
    // Unreachable in practice (initAuthorSafe needs the same endpoint), kept so
    // the install can never turn a deployed Safe into a failed command.
    out.warn('author contracts not installed — no L2 RPC configured');
    return {
      factory: null,
      drafts: null,
      ownerHistory: null,
      guard: null,
      records: null,
      handle: null,
      ...(active.name !== undefined
        ? { handleNote: `the name '${active.name}' was not registered: no L2 RPC configured` }
        : { handleNote: `the name was not registered: ${active.note ?? 'no active author name'}` }),
      state: 'skipped',
      txs: [],
    };
  }
  let report: ContractsReport;
  try {
    const result = await installAuthorContracts({
      config: ctx.config,
      safe,
      rpcUrl,
      privateKey: ctx.config.privateKey as `0x${string}`,
      out,
    });

    if (result.state === 'installed' || result.state === 'already') {
      const name = ctx.config.author?.name ?? null;
      if (name) {
        try {
          // `author list` / `switch` report the contracts offline. Only the three
          // addresses: the records module is read from the chain, never cached.
          rememberAuthorContracts(name, {
            drafts: result.drafts,
            ownerHistory: result.ownerHistory,
            guard: result.guard,
            ...(result.guardUnread ? { guardUnread: true } : {}),
          });
        } catch (err) {
          out.warn(
            `could not record the author contracts in the authors file: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
      if (result.note) out.warn(result.note);
    } else if (result.state === 'skipped') {
      out.warn(
        `author contracts not installed${result.note ? ` — ${result.note}` : ''}; re-run \`s2s author init\``,
      );
    } else {
      // `pending-safe` is not "undeployed": core returns it for a Safe the key
      // does not solely own, or a self-call that may have reverted. The note
      // says which, and it must be the thing we print. Only the multisig case
      // carries a call to propose.
      const note = result.note ?? 'the Safe owners must enable the drafts module';
      const calls = result.safeTxs?.length ?? (result.safeTx ? 1 : 0);
      out.log(calls > 0 ? `${note} — the calls to propose are below` : note);
    }

    report = {
      factory: result.factory,
      drafts: result.drafts,
      ownerHistory: result.ownerHistory,
      guard: result.guard,
      records: result.records,
      ...(result.recordsNote ? { recordsNote: result.recordsNote } : {}),
      handle: null,
      state: result.state,
      txs: result.txs,
      ...(result.note ? { note: result.note } : {}),
      ...(result.safeTx ? { safeTx: result.safeTx } : {}),
      ...(result.safeTxs ? { safeTxs: result.safeTxs } : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    out.warn(`author contracts not installed: ${message} — re-run \`s2s author init\``);
    return {
      factory: null,
      drafts: null,
      ownerHistory: null,
      guard: null,
      records: null,
      handle: null,
      ...(active.name !== undefined
        ? { handleNote: `the name '${active.name}' was not registered: ${message}` }
        : { handleNote: `the name was not registered: ${active.note ?? 'no active author name'}` }),
      state: 'skipped',
      txs: [],
      note: message,
    };
  }

  // The active author's name is its handle, registered only when the Safe holds
  // none. It is an addition after the install, never a new way to fail: its own
  // try means nothing it throws can rewrite a successful install as skipped.
  // With no stored name there is nothing to register, so the step says why.
  let handleReport: Awaited<ReturnType<typeof registerOnInstall>>;
  try {
    handleReport =
      active.name === undefined
        ? {
            handle: null,
            handleNote: `the name was not registered: ${active.note ?? 'no active author name'}`,
          }
        : await registerOnInstall({
            config: ctx.config,
            safe,
            records: report.records === null ? null : (report.records as Address),
            privateKey: ctx.config.privateKey as string,
            rpcUrl,
            name: active.name,
          });
  } catch (err) {
    handleReport = {
      handle: null,
      handleNote: `the name '${active.name ?? '(none)'}' was not registered: ${describeError(err)}`,
    };
  }
  return { ...report, ...handleReport };
}

/** Every call a multisig's owners must propose, in order. */
function proposedCalls(report: ContractsReport): { to: string; data: string }[] {
  if (report.safeTxs && report.safeTxs.length > 0) return report.safeTxs;
  return report.safeTx ? [report.safeTx] : [];
}

/**
 * The human block for `contracts` — the state, then what it installed.
 * Exported so the records line and its note have a test.
 */
export function initContractsLines(report: ContractsReport): string[] {
  const state =
    report.state === 'installed'
      ? 'installed'
      : report.state === 'already'
        ? 'already installed'
        : report.state === 'pending-safe'
          ? `pending — ${report.note ?? 'the Safe owners must enable the drafts module'}`
          : 'skipped (re-run `s2s author init` once the cause is fixed)';
  const lines = [`contracts   : ${state}`];
  if (report.state === 'skipped') return lines;

  lines.push(`factory     : ${report.factory ?? '(unknown)'}`);
  lines.push(`drafts      : ${report.drafts ?? '(none)'}`);
  lines.push(`ownerHistory: ${report.ownerHistory ?? '(none)'}`);
  lines.push(`guard       : ${report.guard ?? '(none)'}`);
  lines.push(`records     : ${report.records ?? '(none)'}`);
  if (report.recordsNote) lines.push(`records note: ${report.recordsNote}`);
  // `installed` / `already` can carry a note too: a guard slot that could not
  // be read is reported as absent, and the note says why.
  if (report.note && report.state !== 'pending-safe') lines.push(`note        : ${report.note}`);
  lines.push(`handle      : ${report.handle ?? '(none)'}`);
  if (report.handleNote) lines.push(`handle note : ${report.handleNote}`);
  for (const [index, call] of (report.handleSafeTxs ?? []).entries()) {
    lines.push(`              propose Safe call ${String(index + 1)} for the handle:`);
    lines.push(`              to   ${call.to}`);
    lines.push(`              data ${call.data}`);
  }
  if (report.txs.length > 0) lines.push(`contract txs: ${report.txs.join(', ')}`);
  const calls = proposedCalls(report);
  if (report.state === 'pending-safe' && calls.length > 0) {
    lines.push('              propose these Safe calls, in this order:');
    for (const [index, call] of calls.entries()) {
      lines.push(`              ${String(index + 1)}. to   ${call.to}`);
      lines.push(`                 data ${call.data}`);
    }
  }
  return lines;
}

/**
 * The one-line headline for `author init`.
 *
 * The provenance is read from `safeSource`, the field that names it, not
 * inferred from `salt`: a salt is null exactly when the Safe is given today,
 * but that is a consequence of the record shape, not its spelling. A given Safe
 * that is *not* deployed never reaches this line — `initAuthorSafe` refuses it
 * first — so there is no arm for it here.
 *
 * Exported so every arm this can take has a test.
 */
export function initHeadline(result: AuthorSafeInitResult): string {
  if (result.safeSource === 'given') return `author Safe ${result.address} (given) is deployed`;
  if (result.txHash) {
    return result.deployed
      ? `author Safe deployed at ${result.address}`
      : `deployment submitted for ${result.address} — not confirmed yet`;
  }
  return `author Safe already deployed at ${result.address}`;
}

export const authorInit: CommandSpec = {
  name: 'init',
  summary: 'Deploy the author Safe, install the author contracts, and register its name (idempotent).',
  flags: {},
  async run(ctx) {
    const result = await initAuthorSafe(ctx);
    // Keep the store current: `author list` / `switch` report the Safe offline.
    rememberAuthorSafe(ctx.config.author, result.address, (message) => {
      ctx.out.warn(message);
    });

    // The install is an addition, never a new way to fail: the Safe is the
    // command's one requirement, and it is deployed by now.
    const contracts = await installContracts(
      ctx.out,
      ctx,
      result.address,
      activeStoredName(),
    );

    // A given Safe has no salt and is never deployed by this CLI, so neither
    // "already deployed" nor a salt line can be claimed for it.
    const given = result.safeSource === 'given';
    const headline = initHeadline(result);
    ctx.out.result(
      { action: 'author.init', ...result, contracts, author: ctx.config.author?.name ?? null },
      [
        headline,
        `author safe : ${result.address}`,
        `eoa (owner) : ${result.eoa}`,
        `salt        : ${result.salt ?? '(given Safe — no salt)'}`,
        `chain       : ${result.chain}`,
        `tx          : ${
          result.txHash ??
          (given
            ? '(none — a given Safe is deployed by its owners, not here)'
            : '(none — already deployed)')
        }`,
        ...initContractsLines(contracts),
      ].join('\n'),
    );
  },
};
