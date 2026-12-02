// ============================================================================
// The drafts log on the author Safe — which module answers for it, and what it
// holds.
//
// A drafts module is one UUPS proxy per author Safe, holding an append-only list
// of genesis ids and their versions. Two facts decide where it is:
//
//   1. the Safe's own enabled-module list, classified by ERC-165 (the list a
//      gate reads, and the only record of adoption); and
//   2. failing that, the factory index (`getDraftsModulesForSafe`), which is
//      permissionless and therefore a lead, not a proof.
//
// The enabled list wins whenever it answers, because `enableModule` is
// `onlySelf`: an entry there is the Safe's own statement — of enabling a module,
// not necessarily of holding this Safe's log, so the module's own `safe()` is
// read too. The index is read only when the list has no drafts module bound to
// this Safe, and the result says which answered (`source`), so a human can tell
// an installed author from a proxy somebody created for that Safe.
//
// The log itself is read COUNT-then-PAGES. `fetchAll` builds the whole list in
// one `eth_call` and fails once the log is big enough to matter; `fetchAllPaged`
// is the read a UI is meant to use (SPEC-author-drafts, "Reads"). Pages are 100
// entries, a short page ends the run, and the count stops the walk, so a log that
// is an exact multiple of the page size costs no empty call.
//
// The writes are `appendDraft` — one version per real upload, sent by the
// author Safe, because the module accepts `append` from its own Safe and from
// nothing else — and `setDraftLabel`, which writes the manuscript's display name
// after a real upload or on the `s2s drafts label` backfill. A read never
// appends, and a preview never uploads.
//
// The row identifier is the genesis id. V2 adds `label` to `Entry`, so the page
// read decodes with the V2 ABI first; a V1 proxy answers five fields where the
// V2 ABI expects six, so a failed page read is retried with the V1 ABI and every
// label is absent. `labelOf` is the one question that tells the two ABIs apart
// for a write: it answers null on a module with no label function.
// ============================================================================

import { base } from 'viem/chains';
import {
  BaseError,
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  type Address,
  type Hex,
} from 'viem';

import { DraftsModuleV1, DraftsModuleV2 } from '@s2s/author-contracts';
import { toBytes32Id } from '@s2s/soul2soul-shared';

import type { AuthorContracts, EnabledAuthorModules, SafeOwners } from './author-contracts';
import {
  authorContractsFactory,
  readAuthorContracts,
  readDraftsCount,
  readDraftsModuleSafe,
  readEnabledAuthorModules,
  readSafeOwners,
  solelyOwned,
} from './author-contracts';
import { authorSafeState } from './author-safe';
import type { CliConfig } from './config';
import type { CliContext } from './context';
import { CliError, UsageError, errorText } from '../lib/errors';

/** Entries per `fetchAllPaged` call. A page is one `eth_call`. */
export const DRAFTS_PAGE_SIZE = 100;

/** The label cap, in UTF-8 bytes — the contract's `MAX_LABEL_BYTES`. */
export const DRAFT_LABEL_MAX_BYTES = 128;

/** Where a drafts module was found. */
export type DraftsModuleSource = 'enabled' | 'factory';

export interface ResolvedDraftsModule {
  address: Address;
  source: DraftsModuleSource;
  /**
   * Whether `address` is in the Safe's own enabled-module list, whichever branch
   * answered. A factory-index module can still be enabled on the Safe: it is just
   * not the module this run took for the drafts role.
   */
  onEnabledList: boolean;
}

/** One row of the log: the latest version of one genesis. */
export interface DraftEntry {
  genesis: Hex;
  cid: string;
  author: Address;
  /** Block time at the latest append, seconds since the epoch. */
  timestamp: number;
  /** Versions logged for this genesis. */
  versionCount: number;
  /** V2's display name for the genesis; absent on a V1 module or an empty label. */
  label?: string;
}

/** One entry as the ABI hands it back, before the numbers are widened. */
export interface RawDraftEntry {
  genesis: Hex;
  author: Address;
  cid: string;
  timestamp: bigint;
  versionCount: bigint;
  /** V2 only; a V1 ABI returns no such field. */
  label?: string;
}

export interface ResolveDraftsModuleOptions {
  safe: Address;
  rpcUrl: string;
  factory: Address;
}

export interface ReadDraftsOptions {
  address: Address;
  rpcUrl: string;
}

export interface ReadDraftsPageOptions {
  address: Address;
  rpcUrl: string;
  offset: bigint;
  limit: bigint;
}

/** Which ABI a page read decodes with. V1 has no label field. */
export type DraftsAbiVersion = 'v1' | 'v2';

// ===========================================================================
// The seam
// ===========================================================================

/**
 * Everything this module reads, as one injectable object — the same shape as
 * `AuthorContractsSeam`: the reads that leave the process live here, so a test
 * fakes the decision without a chain.
 */
export interface DraftsSeam {
  /** The Safe's enabled modules, classified by ERC-165 role. */
  readEnabled(opts: { safe: Address; rpcUrl: string }): Promise<EnabledAuthorModules>;
  /** `module.safe()` — the Safe a module was minted for; null when it answers none. */
  readModuleSafe(opts: { module: Address; rpcUrl: string }): Promise<Address | null>;
  /** The factory index (`getDraftsModulesForSafe` and siblings). */
  readFactory(opts: ResolveDraftsModuleOptions): Promise<AuthorContracts>;
  /** `count()` — the number of genesis ids in the log. */
  readCount(opts: { address: Address; rpcUrl: string }): Promise<bigint>;
  /**
   * `fetchAllPaged`, decoded with the named ABI. The default is V2; V1 returns
   * five fields where V2 expects six, so a V2 decode failure is what triggers
   * the fallback.
   */
  readPage(opts: ReadDraftsPageOptions, abi?: DraftsAbiVersion): Promise<RawDraftEntry[]>;
  /** `versionCount(genesis)` — versions logged for one genesis. */
  readVersionCount(opts: { address: Address; rpcUrl: string; genesis: Hex }): Promise<bigint>;
  /**
   * `labelOf(genesis)` — the V2 label, or null when the module has no label
   * function (a V1 proxy). An empty string is a genesis with no label.
   */
  readLabel(opts: { address: Address; rpcUrl: string; genesis: Hex }): Promise<string | null>;
}

function clientFor(rpcUrl: string) {
  return createPublicClient({ chain: base, transport: http(rpcUrl) });
}

export const defaultDraftsSeam: DraftsSeam = {
  readEnabled: (opts) => readEnabledAuthorModules(opts),
  readModuleSafe: (opts) => readDraftsModuleSafe(opts),
  readFactory: (opts) => readAuthorContracts(opts),
  // The same `count()` an install reads, so the two cannot spell it differently.
  readCount: async (opts) => await readDraftsCount({ module: opts.address, rpcUrl: opts.rpcUrl }),
  readPage: async (opts, abi = 'v2') => {
    const client = clientFor(opts.rpcUrl);
    if (abi === 'v1') {
      return Array.from(
        (await client.readContract({
          address: opts.address,
          abi: DraftsModuleV1,
          functionName: 'fetchAllPaged',
          args: [opts.offset, opts.limit],
        })) as readonly RawDraftEntry[],
      );
    }
    return Array.from(
      (await client.readContract({
        address: opts.address,
        abi: DraftsModuleV2,
        functionName: 'fetchAllPaged',
        args: [opts.offset, opts.limit],
      })) as readonly RawDraftEntry[],
    );
  },
  readVersionCount: async (opts) =>
    await clientFor(opts.rpcUrl).readContract({
      address: opts.address,
      abi: DraftsModuleV1,
      functionName: 'versionCount',
      args: [opts.genesis],
    }),
  readLabel: async (opts) => {
    try {
      return await clientFor(opts.rpcUrl).readContract({
        address: opts.address,
        abi: DraftsModuleV2,
        functionName: 'labelOf',
        args: [opts.genesis],
      });
    } catch (err) {
      // A V1 proxy delegates to code with no `labelOf`; the call reverts or
      // returns no data. That is an answer (there are no labels), not a
      // transport failure, and the two must not be confused.
      if (answersNoLabelFunction(err)) return null;
      throw err;
    }
  },
};

/**
 * Whether a failed read means "this module has no such function", as opposed to
 * a node or transport failing. A revert or empty return is an answer; a dead RPC
 * is not, and must propagate.
 */
function answersNoLabelFunction(err: unknown): boolean {
  if (err instanceof ContractFunctionRevertedError) return true;
  if (err instanceof ContractFunctionZeroDataError) return true;
  if (err instanceof ContractFunctionExecutionError) return answersNoLabelFunction(err.cause);
  return false;
}

// ===========================================================================
// Which module answers
// ===========================================================================

/**
 * The drafts module that answers for `safe`.
 *
 * The enabled list first — that is adoption, and a gate reads the same list.
 * The factory index second, and only when the list has nothing: the index is
 * append-only and forgeable, so its newest entry is a proxy the Safe may never
 * have used. Nothing answering both means no install, and the remedy is the
 * command that installs one.
 *
 * An enabled module is checked against the Safe it was minted for. `enableModule`
 * is `onlySelf`, so the entry is this Safe's own call, but the call names any
 * address: a drafts module created for another Safe answers the role id too, and
 * its log is that Safe's. `safe()` is proxy storage fixed by `initialize` and no
 * setter exists, so a module bound elsewhere is not adopted and the resolution
 * falls through to the index.
 */
export async function resolveDraftsModule(
  opts: ResolveDraftsModuleOptions,
  seam: DraftsSeam = defaultDraftsSeam,
): Promise<ResolvedDraftsModule> {
  const enabled = await seam.readEnabled({ safe: opts.safe, rpcUrl: opts.rpcUrl });
  const onSafe = enabled.drafts;
  let rejected: { module: Address; bound: Address | null } | null = null;
  if (onSafe !== null) {
    const bound = await seam.readModuleSafe({ module: onSafe, rpcUrl: opts.rpcUrl });
    if (bound !== null && bound.toLowerCase() === opts.safe.toLowerCase()) {
      return { address: getAddress(onSafe.toLowerCase()), source: 'enabled', onEnabledList: true };
    }
    // Kept for the error: this Safe does enable a drafts module, and saying it
    // enables none would deny the one the read just saw.
    rejected = { module: getAddress(onSafe.toLowerCase()), bound };
  }

  const index = await seam.readFactory(opts);
  const created = index.drafts;
  if (created !== null) {
    return {
      address: getAddress(created.toLowerCase()),
      source: 'factory',
      onEnabledList: enabled.modules.some(
        (module) => module.toLowerCase() === created.toLowerCase(),
      ),
    };
  }

  throw new CliError(noModuleMessage(opts.safe, rejected), 1, 'no_drafts_module');
}

/**
 * Why no module answered, in the state the read actually found: a Safe that
 * enables nothing, or a Safe that enables a drafts module bound to a different
 * one. The second names the module, because the remedy is to install one of its
 * own, not to enable a draft module it already has.
 */
function noModuleMessage(
  safe: Address,
  rejected: { module: Address; bound: Address | null } | null,
): string {
  if (rejected === null) {
    return `no enabled drafts module on author Safe ${safe} — run: s2s author init`;
  }
  const why =
    rejected.bound === null
      ? 'answers no safe(), so this run cannot tell whose log it holds'
      : `is bound to ${rejected.bound}, not to this Safe`;
  return `no drafts module bound to author Safe ${safe} — the drafts module enabled here (${rejected.module}) ${why}; run: s2s author init`;
}

// ===========================================================================
// The log
// ===========================================================================

/** The factory this config points at — the same one the install uses. */
export function draftsFactory(config: CliConfig): Address {
  return authorContractsFactory(config);
}

/** One page's entry, with the two `uint256`s narrowed to JS numbers. */
function toDraft(entry: RawDraftEntry): DraftEntry {
  return {
    genesis: entry.genesis,
    cid: entry.cid,
    author: getAddress(entry.author.toLowerCase()),
    timestamp: Number(entry.timestamp),
    versionCount: Number(entry.versionCount),
    // An absent field (V1) and an empty string (V2, no label) are the same
    // fact to a reader, so neither becomes a key with an empty value.
    ...(entry.label ? { label: entry.label } : {}),
  };
}

/**
 * Every draft in the log, in insertion order.
 *
 * `count()` bounds the run and a short page ends it: `fetchAllPaged` clamps a
 * limit past the end rather than reverting, so the last page is short exactly
 * when the log ran out. `type(uint256).max` is never asked for — that is the
 * whole-log call this avoids — and a count of zero sends no call at all.
 *
 * The V2 ABI is asked first. A Safe still on a V1 proxy answers a five-field
 * `Entry` where V2 declares six, so the decode fails; the same page is then
 * read with the V1 ABI and every later page stays on it. A V1 read has no label
 * field, which is the truthful answer for that module.
 */
export async function readDrafts(
  opts: ReadDraftsOptions,
  seam: DraftsSeam = defaultDraftsSeam,
): Promise<DraftEntry[]> {
  const count = await seam.readCount({ address: opts.address, rpcUrl: opts.rpcUrl });
  const total = Number(count);
  if (total === 0) return [];

  let abi: DraftsAbiVersion = 'v2';
  const drafts: DraftEntry[] = [];
  for (let offset = 0; ; offset += DRAFTS_PAGE_SIZE) {
    const read = {
      address: opts.address,
      rpcUrl: opts.rpcUrl,
      offset: BigInt(offset),
      limit: BigInt(DRAFTS_PAGE_SIZE),
    };
    let page: RawDraftEntry[];
    try {
      page = await seam.readPage(read, abi);
    } catch (err) {
      if (abi === 'v1') throw err;
      try {
        page = await seam.readPage(read, 'v1');
        abi = 'v1';
      } catch {
        // The V1 retry is the fallback, not a second opinion: when both fail the
        // original error is the one that names the failed read.
        throw err;
      }
    }
    for (const entry of page) drafts.push(toDraft(entry));
    if (page.length < DRAFTS_PAGE_SIZE) break;
    if (offset + DRAFTS_PAGE_SIZE >= total) break;
  }
  return drafts;
}

// ===========================================================================
// One read of the log, for every command that reads it
// ===========================================================================

/** The log as a command sees it: whose it is, what answered, and the rows. */
export interface DraftsLog {
  safe: Address;
  module: ResolvedDraftsModule;
  drafts: DraftEntry[];
}

/** The two reads a log read makes before it touches the module; faked whole in tests. */
export interface DraftsLogDeps {
  seam: DraftsSeam;
  /** The author id: the Safe, predicted or stored, and whether it has code. */
  safeState(ctx: CliContext): Promise<{ address: Address; deployed: boolean }>;
}

export function draftsLogDeps(overrides: Partial<DraftsLogDeps> = {}): DraftsLogDeps {
  return {
    seam: overrides.seam ?? defaultDraftsSeam,
    safeState: overrides.safeState ?? authorSafeState,
  };
}

/**
 * The Safe, the module that answers for it, and every row in its log.
 *
 * One function for `list`, `fetch` and `pull`, because the three must agree on
 * which module holds the log — a fetch that resolved a different proxy than the
 * listing it was given an order from would read a different log's row.
 *
 * The two refusals are the ones every reader shares: no L2 endpoint, and an
 * author Safe with no code (nothing can be enabled on a Safe that is not there,
 * and viem reports its empty returns as raw errors).
 */
export async function readDraftsLog(
  ctx: CliContext,
  overrides: Partial<DraftsLogDeps> = {},
): Promise<DraftsLog> {
  const deps = draftsLogDeps(overrides);
  const rpcUrl = ctx.rpcs.L2[0];
  if (!rpcUrl) {
    throw new UsageError('no L2 RPC endpoint configured — set S2S_RPC_L2 (or BASE_RPC_URL)');
  }

  const { address: safe, deployed } = await deps.safeState(ctx);
  if (!deployed) {
    throw new CliError(
      `the author Safe ${safe} is not deployed yet — run: s2s author init`,
      1,
      'safe_not_deployed',
    );
  }

  const module = await resolveDraftsModule(
    { safe, rpcUrl, factory: draftsFactory(ctx.config) },
    deps.seam,
  );
  const drafts = await readDrafts({ address: module.address, rpcUrl }, deps.seam);
  return { safe, module, drafts };
}

// ===========================================================================
// The write — one append per real upload
// ===========================================================================

/** One version appended, as the write path and `s2s drafts append` report it. */
export interface AppendedDraft {
  /** The module that took the append. */
  module: Address;
  /** The genesis the version belongs to, as the caller spelled it. */
  genesis: string;
  cid: string;
  /**
   * Versions logged for `genesis`, read back after the append. Absent when that
   * read failed: the append landed, the count is unknown.
   */
  versionCount?: number;
  txHash: string;
}

export interface AppendDraftOptions {
  genesis: string;
  cid: string;
  /**
   * A module the caller already resolved. The publish path resolves it before
   * pinning, so a run that is going to fail at the append fails with nothing
   * uploaded; absent, the append resolves its own target.
   */
  module?: ResolvedDraftsModule;
}

/** The `append` call, with both spellings of the genesis: the string and its bytes32. */
export interface SimulateAppendCall {
  module: Address;
  safe: Address;
  genesis: string;
  id: Hex;
  cid: string;
}

/**
 * The append's dependencies: the reads, the Safe resolution and the pre-flight
 * call. One object, so a test drives the write with no chain — the same shape
 * `DraftsSeam` gives the reads.
 */
export interface AppendDraftDeps {
  seam: DraftsSeam;
  /** The author Safe and whether it has code. */
  safeState(ctx: CliContext): Promise<{ address: Address; deployed: boolean }>;
  /** `append` as the Safe, before it is sent, so a revert is named and not paid for. */
  simulate(ctx: CliContext, call: SimulateAppendCall): Promise<void>;
}

export function appendDraftDeps(overrides: Partial<AppendDraftDeps> = {}): AppendDraftDeps {
  return {
    seam: overrides.seam ?? defaultDraftsSeam,
    safeState: overrides.safeState ?? authorSafeState,
    simulate: overrides.simulate ?? simulateAppend,
  };
}

/**
 * The two lines every failed append shares.
 *
 * The upload already happened by the time an append is attempted, so the one
 * fact the author must not have to rediscover is that the bytes are pinned: the
 * command failed, the content did not. The retry is the command that appends
 * without uploading again.
 */
function notAppended(opts: AppendDraftOptions, why: string): CliError {
  return new CliError(
    `the bytes are pinned at ${opts.cid}, but the drafts log was not appended: ${why}\n` +
      `  retry once that is fixed: s2s drafts append ${opts.genesis} ${opts.cid}`,
    1,
    'drafts_not_appended',
  );
}

/** What the module's own custom errors mean, named rather than left decoded. */
function appendRevertHint(reason: string): string {
  if (/\bOnlySafe\b/.test(reason)) {
    return ' — OnlySafe(): the module sends `append` for the Safe it was initialised with, and this run is not that Safe';
  }
  if (/\bZeroHash\b/.test(reason)) return ' — ZeroHash(): the genesis id is bytes32 zero';
  if (/\bEmptyCid\b/.test(reason)) return ' — EmptyCid(): the cid is empty';
  return '';
}

/**
 * Simulate `append` as the author Safe, exactly as `src/core/service.ts` does
 * for `makeOffer`: viem never decodes revert data for a raw send, so a reverted
 * append would arrive as "execution reverted for an unknown reason", and the
 * eth_call's `from` is the msg.sender of the deployed userOp — the Safe — so a
 * module that is the wrong Safe's refuses before gas is spent.
 */
async function simulateAppend(ctx: CliContext, call: SimulateAppendCall): Promise<void> {
  try {
    await ctx.l2.simulateContract({
      address: call.module,
      abi: DraftsModuleV1,
      functionName: 'append',
      args: [call.id, call.cid],
      account: call.safe,
    });
  } catch (err) {
    const reason = err instanceof BaseError ? err.shortMessage : errorText(err);
    throw notAppended(
      { genesis: call.genesis, cid: call.cid },
      `the append from author Safe ${call.safe} would revert — ${reason}${appendRevertHint(reason)}`,
    );
  }
}

/**
 * Append one version to the author Safe's drafts log.
 *
 * The module is resolved the way `s2s drafts list` resolves it (the Safe's own
 * enabled list first, the factory index second), the genesis is converted by
 * shared's `toBytes32Id` so the id is the same bytes the publication module
 * would see, and the write is sent by the author Safe through the ERC-4337
 * runner — `append` is `onlySafe`, so an EOA send can never work. The count
 * returned is read back from the module after the send: it is the log's answer,
 * not the caller's arithmetic, and it is the one part of the result a failed
 * read may drop.
 */
export async function appendDraft(
  ctx: CliContext,
  opts: AppendDraftOptions,
  overrides: Partial<AppendDraftDeps> = {},
): Promise<AppendedDraft> {
  const deps = appendDraftDeps(overrides);
  const rpcUrl = ctx.rpcs.L2[0];
  if (!rpcUrl) {
    throw new UsageError('no L2 RPC endpoint configured — set S2S_RPC_L2 (or BASE_RPC_URL)');
  }

  const { address: safe, deployed } = await deps.safeState(ctx);
  if (!deployed) {
    throw notAppended(
      opts,
      `the author Safe ${safe} is not deployed yet, so it enables no module — run: s2s author init`,
    );
  }

  let resolved: ResolvedDraftsModule;
  if (opts.module) {
    resolved = opts.module;
  } else {
    try {
      resolved = await resolveDraftsModule(
        { safe, rpcUrl, factory: draftsFactory(ctx.config) },
        deps.seam,
      );
    } catch (err) {
      // The resolution's own message names the state it found (no module, or one
      // bound elsewhere) and the install that fixes it. What it cannot know is
      // that the bytes are already pinned, so the wrap adds exactly that.
      throw notAppended(opts, err instanceof Error ? err.message : String(err));
    }
  }

  const id = toBytes32Id(opts.genesis) as Hex;
  await deps.simulate(ctx, {
    module: resolved.address,
    safe,
    genesis: opts.genesis,
    id,
    cid: opts.cid,
  });

  let txHash: string;
  try {
    txHash = await (
      await ctx.authorRunner()
    ).genericTx(resolved.address, JSON.stringify(DraftsModuleV1), 'append', [id, opts.cid], false);
  } catch (err) {
    // The send failed after the simulation passed: a bundler refusal, or a
    // userOp that landed and reverted. Neither is a viem message the author can
    // act on, and the log may or may not hold the version — so say what is
    // known and name the read that settles it.
    throw new CliError(
      `the bytes are pinned at ${opts.cid}, but the append did not complete: ${errorText(err)}\n` +
        `  check the log with: s2s drafts list\n` +
        `  retry with: s2s drafts append ${opts.genesis} ${opts.cid}`,
      1,
      'drafts_append_failed',
    );
  }

  // The append is on chain by now, so a read that fails here must not fail the
  // command: its retry advice would append the same version a second time, and
  // the module does not dedupe. The count is dropped, the tx hash is reported.
  let versionCount: number | undefined;
  try {
    versionCount = Number(
      await deps.seam.readVersionCount({ address: resolved.address, rpcUrl, genesis: id }),
    );
  } catch {
    versionCount = undefined;
  }

  return { module: resolved.address, genesis: opts.genesis, cid: opts.cid, versionCount, txHash };
}

// ===========================================================================
// The label write — the manuscript's display name
// ===========================================================================

/**
 * The label the contract will accept: trimmed, non-empty, at most 128 UTF-8
 * bytes. Null is the two refusals the contract would also make (`LabelTooLong`
 * and an empty string), decided here so a note's title never needs a chain round
 * trip to be rejected.
 */
export function normaliseDraftLabel(label: string): string | null {
  const trimmed = label.trim();
  if (trimmed === '') return null;
  if (new TextEncoder().encode(trimmed).length > DRAFT_LABEL_MAX_BYTES) return null;
  return trimmed;
}

/** The `setLabel` call, in the two spellings the write and a proposal need. */
export interface SetLabelCall {
  module: Address;
  safe: Address;
  genesis: string;
  id: Hex;
  label: string;
}

/** One label write's outcome: sent, proposed to the owners, or not attempted. */
export type SetDraftLabelResult =
  | {
      state: 'written';
      module: Address;
      genesis: string;
      label: string;
      txHash: string;
    }
  | {
      state: 'pending-safe';
      module: Address;
      genesis: string;
      label: string;
      /** The self-call the Safe's owners must propose. */
      safeTx: { to: Address; data: Hex };
    }
  | {
      state: 'skipped';
      module: Address;
      genesis: string;
      label: null;
      /** Why nothing was written, in the contract's own terms. */
      reason: 'empty' | 'too-long' | 'v1';
    };

export interface SetDraftLabelOptions {
  /** The module that holds the genesis; resolved by the caller. */
  module: Address;
  safe: Address;
  /** The genesis as the caller spelled it. */
  genesis: string;
  label: string;
}

/** The reads and the two writes a label needs; a test replaces them whole. */
export interface SetDraftLabelDeps {
  seam: DraftsSeam;
  /** Owners and threshold — what tells a sole-owner Safe from a multisig. */
  readOwners(opts: { safe: Address; rpcUrl: string }): Promise<SafeOwners>;
  /** `setLabel` as the Safe, before it is sent or proposed. */
  simulate(ctx: CliContext, call: SetLabelCall): Promise<void>;
  /** Send `setLabel` as the Safe; the tx hash it resolves with. */
  send(ctx: CliContext, call: SetLabelCall): Promise<string>;
}

export function setDraftLabelDeps(overrides: Partial<SetDraftLabelDeps> = {}): SetDraftLabelDeps {
  return {
    seam: overrides.seam ?? defaultDraftsSeam,
    readOwners: overrides.readOwners ?? readSafeOwners,
    simulate: overrides.simulate ?? simulateSetLabel,
    send: overrides.send ?? sendSetLabel,
  };
}

/**
 * Simulate `setLabel` as the author Safe.
 *
 * This is the only place the module's `UnknownGenesis` is met: `labelOf` answers
 * "" for an unknown genesis and never reverts, so the write's own eth_call is
 * what says the row does not exist. The revert reason is surfaced rather than
 * replaced, because "unknown genesis" is the contract's answer, not this CLI's
 * guess.
 */
async function simulateSetLabel(ctx: CliContext, call: SetLabelCall): Promise<void> {
  try {
    await ctx.l2.simulateContract({
      address: call.module,
      abi: DraftsModuleV2,
      functionName: 'setLabel',
      args: [call.id, call.label],
      account: call.safe,
    });
  } catch (err) {
    const reason = err instanceof BaseError ? err.shortMessage : errorText(err);
    throw new CliError(
      `the drafts module ${call.module} refused the label for ${call.genesis} — ${reason}`,
      1,
      'drafts_label_refused',
    );
  }
}

/** Send `setLabel` through the Safe, exactly as `appendDraft` sends `append`. */
async function sendSetLabel(ctx: CliContext, call: SetLabelCall): Promise<string> {
  return await (
    await ctx.authorRunner()
  ).genericTx(
    call.module,
    JSON.stringify(DraftsModuleV2),
    'setLabel',
    [call.id, call.label],
    false,
  );
}

/** The `setLabel` self-call a multisig's owners propose. */
function setLabelSafeTx(call: SetLabelCall): { to: Address; data: Hex } {
  return {
    to: call.module,
    data: encodeFunctionData({
      abi: DraftsModuleV2,
      functionName: 'setLabel',
      args: [call.id, call.label],
    }),
  };
}

/**
 * Write one label, or propose the write when the Safe is a multisig.
 *
 * The order is deliberate: the contract's own limits first, then whether the
 * module has a label function at all, then whether the genesis exists (the
 * simulation), then who owns the Safe. A V1 module is skipped rather than
 * failed — it has nowhere to put a label until it is upgraded. A multisig gets
 * the encoded self-call back and nothing is sent, the same shape `s2s works`
 * uses. A send that fails propagates: the callers decide whether a landed
 * append outranks it.
 */
export async function setDraftLabel(
  ctx: CliContext,
  opts: SetDraftLabelOptions,
  overrides: Partial<SetDraftLabelDeps> = {},
): Promise<SetDraftLabelResult> {
  const deps = setDraftLabelDeps(overrides);
  const rpcUrl = ctx.rpcs.L2[0];
  if (!rpcUrl) {
    throw new UsageError('no L2 RPC endpoint configured — set S2S_RPC_L2 (or BASE_RPC_URL)');
  }

  const id = toBytes32Id(opts.genesis) as Hex;
  const label = normaliseDraftLabel(opts.label);
  if (label === null) {
    return {
      state: 'skipped',
      module: opts.module,
      genesis: opts.genesis,
      label: null,
      reason: opts.label.trim() === '' ? 'empty' : 'too-long',
    };
  }

  // V1 has no `setLabel`; `labelOf` is the read that says so.
  const existing = await deps.seam.readLabel({
    address: opts.module,
    rpcUrl,
    genesis: id,
  });
  if (existing === null) {
    return {
      state: 'skipped',
      module: opts.module,
      genesis: opts.genesis,
      label: null,
      reason: 'v1',
    };
  }

  const call: SetLabelCall = {
    module: opts.module,
    safe: opts.safe,
    genesis: opts.genesis,
    id,
    label,
  };
  await deps.simulate(ctx, call);

  const owners = await deps.readOwners({ safe: opts.safe, rpcUrl });
  if (!solelyOwned(owners, ctx.eoaAddress)) {
    return {
      state: 'pending-safe',
      module: opts.module,
      genesis: opts.genesis,
      label,
      safeTx: setLabelSafeTx(call),
    };
  }

  const txHash = await deps.send(ctx, call);
  return { state: 'written', module: opts.module, genesis: opts.genesis, label, txHash };
}
