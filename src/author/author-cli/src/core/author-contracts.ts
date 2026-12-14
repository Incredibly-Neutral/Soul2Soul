// ============================================================================
// The author contracts, installed per author Safe.
//
// `@s2s/author-contracts` deployed the drafts module, the owner-history module
// and the records implementation, and `AuthorFactory` on Base. Nothing
// installs them per author: this module does, for the Safe it is given.
//
// A new install carries the drafts module only. The owner-history module and
// its guard are NOT installed and NOT set: a Safe that already carries them
// (an install by an older version of this CLI) keeps them, and they are
// reported; `s2s signer history` still reads them. A fresh Safe ends with an
// enabled drafts module and a null `ownerHistory` / `guard`.
//
// The install is three steps:
//
//   1. drafts         factory.createDraftsModule(safe)          — permissionless
//   2. the drafts     the Safe's own enableModule(drafts) — `onlySelf`, so the
//                     Safe must be both sender and target of that userOp
//   3. records        the author records factory's createRecordsModule(safe),
//                     then the Safe's enableModule(records) (see
//                     `author-records.ts`). Its own step, its own report: a
//                     records failure never changes the state above.
//
// Why the drafts module is enabled: an enabled module is how a gate discovers a
// role. The publication's `canPublish`/`hasAgreement` gates read the author
// Safe's enabled modules and ask each one which role it answers (ERC-165); a
// module that is deployed but not enabled is invisible to them, so an author
// with no enabled drafts module cannot be discovered as an author at all.
//
// Why enabling costs no authority: `enableModule` only grants a module the right
// to call `execTransactionFromModule`, i.e. to execute anything as the Safe.
// The drafts module does not (`append` is `onlySafe`, and every other entry
// point is a `view` call), so an enabled module here is a name in a list, not a
// power.
//
// Two consequences decide the shape of this file:
//
//   - **The factory index is forgeable.** `createDraftsModule(victimSafe)` from
//     any account pushes an entry into `getDraftsModulesForSafe(victimSafe)`
//     (SPEC-author-drafts). The index is read as "what should be created",
//     never as proof of use. What the Safe *carries* is read from its own
//     enabled-module list, classified by ERC-165 — the same list a gate reads —
//     and, for the guard, from the guard slot plus the guard's own immutables:
//     `G.module()` → `M`, `G.safe() == safe`, `M.safe() == safe`. A griefer's
//     extra index entry cannot turn a healthy author into `pending-safe`.
//   - **A guard is never installed here, and a foreign one is never touched.**
//     A Safe may carry a guard this package did not install (a policy guard,
//     another product's). This install leaves the slot alone and reports
//     `guard: null`; it does not stop, and it offers no call to remove it.
//     `migrateAuthorContracts` is the only path that swaps a guard, and only for
//     this package's own.
//
// A userOp hash is not proof of an install: `genericTx` resolves with the hash of
// a transaction that may have reverted. Every send is therefore followed by a
// re-read of the state it was supposed to change, and only a changed read counts
// as done.
//
// `migrateAuthorContracts` is the second half: an author who keeps the Safe
// address but adopts the modules a newer factory version predicts. It absorbs
// the old drafts log into the new module in pages, moves the guard when the Safe
// already carries the history modules, enables the new modules and disables the
// old ones — the old modules stay on chain and abandoned, never upgraded. A
// Safe with no history module migrates its drafts only.
//
// Nothing here throws for a missing bundler, a dead RPC or a multisig Safe:
// `s2s author new` calls `installAuthorContracts` after it has filed the key,
// and losing that key because the network was down is not an acceptable price.
// Every one of those states is reported instead (`InstallState`).
// ============================================================================

import { base } from 'viem/chains';
import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  AuthorFactory,
  DraftsModuleV1,
  OwnerHistoryGuard,
  OwnerHistoryModuleV1,
} from '@s2s/author-contracts';
import { safeAbi } from '@s2s/soul2soul-shared';

import type { SafeRunnerHandle } from '../adapters/tx-runner';
import {
  planRecords,
  writeRecords,
  resolveRecords,
  defaultRecordsSeam,
  type RecordsPlan,
  type RecordsSeam,
} from './author-records';
import { describeError, UsageError } from '../lib/errors';
import type { CliOut } from '../lib/out';
import {
  createAuthorSafeRunner,
  ensureAuthorSafe,
  type EnsuredAuthorSafe,
  type EnsureAuthorSafeOptions,
} from './author-safe';
import { bundlerEndpoints, type CliConfig } from './config';
import { DEFAULT_AUTHOR_CONTRACTS_FACTORY, defaultForPath, textValue } from './configschema';

/** The zero address, spelled once: "no guard installed" is this, not `null`. */
const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

/** Safe 1.4.1's module linked list starts (and ends) here. */
const SAFE_MODULE_SENTINEL: Address = '0x0000000000000000000000000000000000000001';

/** Modules per `getModulesPaginated` page; a Safe never has enough to matter. */
const MODULE_PAGE_SIZE = 100n;

/** A Safe with more than this many module pages is not one this CLI made. */
const MAX_MODULE_PAGES = 16;

/** Draft logs per `absorb` page. `absorb` is `onlySafe`, so each page is a userOp. */
export const ABSORB_PAGE_SIZE = 100n;

/**
 * `absorb(oldModule, offset, limit)` — copy the old drafts log into this module.
 * `onlySafe`: the Safe is the caller, so a page is a userOp to the module.
 *
 * The signature is spelled here rather than imported because the generated ABI
 * this branch ships against predates the entry point; the selector is the
 * contract's, so the call is the same once the ABI catches up.
 */
const ABSORB_SIGNATURE =
  'function absorb(address oldModule, uint256 offset, uint256 limit)' as const;

/** The same signature, parsed: `encodeFunctionData` needs the parsed form. */
const ABSORB_ABI = parseAbi([ABSORB_SIGNATURE]);

/**
 * The Safe's guard-manager slot: `getGuard()` is `internal` in Safe 1.4.1 (no
 * public getter, bytecode size), so the only way to read the installed guard is
 * this storage slot — one word, the address in its low 20 bytes.
 * SPEC-author-owner-history, "Does the Safe offer a hook on owner rotation?".
 */
export const SAFE_GUARD_SLOT: Hex =
  '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8';

/**
 * The Safe's fallback-handler slot: `fallback_manager.handler.address`, i.e.
 * `keccak256("fallback_manager.handler.address")`. Safe 1.4.1 exposes no getter
 * for it either — a `getFallbackHandler()` call falls through to the handler
 * itself and reverts, which is why asking the Safe does not work — so the
 * installed handler is read from storage, one word, address in the low 20 bytes.
 *
 * This is where the 4337 module lives on a Safe this build created: the Safe's
 * initializer passes it as the fallback handler, and that is how a userOp
 * signature reaches `Safe4337Module.validateUserOp` at all.
 */
export const SAFE_FALLBACK_HANDLER_SLOT: Hex =
  '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5';

/**
 * The address in one storage word: the low 20 bytes, or null when the word is
 * absent or zero. Tolerates a short or empty word (an undeployed or non-Safe
 * address answers nothing) by reporting "nothing installed", which is also the
 * truthful reading.
 */
export function addressFromWord(word: Hex | undefined): Address | null {
  if (!word || word === '0x') return null;
  const hex = word.slice(2).padStart(64, '0');
  const low20 = `0x${hex.slice(-40)}`;
  if (low20 === ZERO_ADDRESS) return null;
  return getAddress(low20);
}

/**
 * The ERC-165 role ids, as the contracts answer them.
 *
 * `type(IDraftsModule).interfaceId` and `type(IOwnerHistoryModule).interfaceId`
 * are compile-time literals in the deployed bytecode (a comment in each
 * implementation says so), and `type(Guard).interfaceId` is Safe 1.4.1's guard
 * id. A role is discovered by asking for the id — never by probing `NAME()`:
 * `NAME` is a string a contract chooses, so a copycat answers it, while the id
 * is what a gate actually asks for.
 */
export const DRAFTS_ROLE_ID: Hex = '0xefb74036';
export const OWNER_HISTORY_ROLE_ID: Hex = '0xee855023';
export const GUARD_ROLE_ID: Hex = '0xe6d7a83a';

/** The two roles an author Safe's modules can carry. */
export type ModuleRole = 'drafts' | 'owner-history';

/** Minimal ERC-165 ABI: the one question role discovery asks. */
const SUPPORTS_INTERFACE_ABI = [
  {
    inputs: [{ internalType: 'bytes4', name: 'interfaceId', type: 'bytes4' }],
    name: 'supportsInterface',
    outputs: [{ internalType: 'bool', name: '', type: 'bool' }],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

/** What is installed on one author Safe today. Every member is an address. */
export interface AuthorContracts {
  factory: `0x${string}`;
  drafts: `0x${string}` | null;
  ownerHistory: `0x${string}` | null;
  guard: `0x${string}` | null;
}

/**
 * 'installed' = the drafts module is enabled on the Safe and this run sent the
 * enable;
 * 'already' = the drafts module is already enabled and nothing was to do for it
 * (a records write this run sent does not change this);
 * 'pending-safe' = the install is not settled: the drafts module is not enabled
 * yet (owner signatures still to propose, a submitted tx not visible, one that
 * may have reverted), or the drafts module is enabled on a multisig and the
 * records calls are still to propose;
 * 'skipped' = no chain reachable/configured, or the Safe is not deployed.
 *
 * `installed` and `already` always mean the drafts module was read back from the
 * Safe's enabled list. `ownerHistory` and `guard` are reported only when the
 * Safe already carries this package's module and guard; they are null on a
 * fresh install and are never installed by this function.
 */
export type InstallState = 'installed' | 'already' | 'pending-safe' | 'skipped';

/** A Safe self-call the owners of a multisig Safe must propose. */
export interface SafeCall {
  to: `0x${string}`;
  data: `0x${string}`;
}

export interface InstallResult extends AuthorContracts {
  state: InstallState;
  /** transaction hashes in the order they were sent; empty when nothing was sent. */
  txs: string[];
  /** one human line explaining 'pending-safe' / 'skipped', or a read that failed without stopping the run. */
  note?: string;
  /**
   * The guard slot could not be read, so `guard: null` means unknown rather
   * than absent. Callers keep a cached guard in that case; the chain stays the
   * source for `s2s signer history`.
   */
  guardUnread?: boolean;
  /**
   * when 'pending-safe': the last Safe self-call the owners must propose — the
   * records enable when the drafts module is already enabled, else the drafts
   * enable. Absent when a submitted userOp is not yet visible or may have
   * reverted, so there is no call to hand over.
   */
  safeTx?: SafeCall;
  /**
   * when 'pending-safe': every self-call the owners must propose, in send order
   * (`enableModule(drafts)`, then the records calls). `safeTx` is the last one.
   * No guard call is ever proposed: this install does not set one.
   */
  safeTxs?: SafeCall[];
  /**
   * The records module the factory PREDICTS for this Safe — not proof that it
   * exists or is installed. It is non-null for a multisig whose owners have not
   * proposed the create, and for a create that reverted; code at the address
   * and the Safe's enabled list are the proof, and `recordsNote` says when
   * either is missing. Null means the factory answers no prediction for this
   * Safe (factory not deployed, no implementation set, or a run that stopped
   * before the factory could be resolved). Reported separately from the
   * drafts/owner-history state: a records failure never changes `state`.
   */
  records: Address | null;
  /** Why `records` is null or not yet on the Safe. Set on every such path. */
  recordsNote?: string;
}

/** What a migration run did, on top of the resulting install. */
export interface MigrateResult extends AuthorContracts {
  state: InstallState;
  txs: string[];
  note?: string;
  safeTx?: SafeCall;
  safeTxs?: SafeCall[];
  /**
   * what the Safe's guard slot held when it was read, so a summary can name a
   * guard this package does not own. `guard` above is this package's own, and
   * stays null when the slot is empty or foreign.
   */
  slotGuard?: `0x${string}` | null;
  /** absorb pages this run sent (0 when there was no old drafts log). */
  pages: number;
  /** the drafts module the Safe had enabled before this run; now disabled. */
  oldDrafts: `0x${string}` | null;
  /** the owner-history module the old guard was minted for; now disabled. */
  oldOwnerHistory: `0x${string}` | null;
}

/** What a Safe has enabled, in the Safe's own list order. */
export interface EnabledAuthorModules {
  /** every enabled module, in list order (the order `getModulesPaginated` answers). */
  modules: Address[];
  /**
   * every enabled module answering each role, in list order. A migration reads
   * this to find the previous generation: the last of a role is the live module,
   * and an earlier one of the same role is a module left behind. `drafts` and
   * `ownerHistory` below are its last elements.
   */
  byRole: { drafts: Address[]; ownerHistory: Address[] };
  /** the last enabled module answering the drafts role, or null. */
  drafts: Address | null;
  /** the last enabled module answering the owner-history role, or null. */
  ownerHistory: Address | null;
}

// ===========================================================================
// The factory address in effect
// ===========================================================================

/**
 * `CliConfig` carries the resolved `contracts` section when the loader supplies
 * one (env already merged in). The member is optional so a `CliConfig` built
 * before this feature — `loadConfig` without the section — still type-checks,
 * and `authorContractsFactory` falls back to the env var and the shipped
 * default in that case.
 */
export type AuthorContractsConfig = Omit<CliConfig, 'contracts'> & {
  contracts?: { authorFactory?: string };
};

/** A 20-byte hex address, checksummed; throws `UsageError` for anything else. */
function asAddress(value: string, source: string): Address {
  const trimmed = value.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(trimmed)) {
    throw new UsageError(`${source} is not an address: '${value}'`);
  }
  return getAddress(trimmed.toLowerCase());
}

/**
 * The factory address in effect: config `contracts.authorFactory` (env
 * `S2S_AUTHOR_CONTRACTS_FACTORY`), else the shipped default.
 *
 * The env var is read here as well because a `CliConfig` assembled without the
 * `contracts` section would otherwise carry no opinion at all — the merge in
 * `core/config.ts` is the source of truth, this is only its floor.
 */
export function authorContractsFactory(config: AuthorContractsConfig): `0x${string}` {
  const fromConfig = textValue(config.contracts?.authorFactory);
  if (fromConfig !== undefined) return asAddress(fromConfig, 'contracts.authorFactory');

  const fromEnv = textValue(process.env.S2S_AUTHOR_CONTRACTS_FACTORY);
  if (fromEnv !== undefined) return asAddress(fromEnv, 'S2S_AUTHOR_CONTRACTS_FACTORY');

  return asAddress(
    defaultForPath('contracts.authorFactory') ?? DEFAULT_AUTHOR_CONTRACTS_FACTORY,
    'contracts.authorFactory',
  );
}

// ===========================================================================
// Reads
// ===========================================================================

export interface ReadAuthorContractsOptions {
  factory: `0x${string}`;
  safe: `0x${string}`;
  rpcUrl: string;
}

export interface ReadSafeOptions {
  safe: `0x${string}`;
  rpcUrl: string;
}

export interface GuardReadOptions {
  guard: `0x${string}`;
  rpcUrl: string;
}

export interface ModuleReadOptions {
  module: `0x${string}`;
  rpcUrl: string;
}

export interface GuardForOptions {
  factory: `0x${string}`;
  module: `0x${string}`;
  rpcUrl: string;
}

export interface AddressReadOptions {
  address: `0x${string}`;
  rpcUrl: string;
}

/** Owners and threshold of a Safe — what tells a single-owner Safe from an N-of-M one. */
export interface SafeOwners {
  owners: Address[];
  threshold: number;
}

/** A public client per read: a client is cheap, a cached one is stale chain state. */
function clientFor(rpcUrl: string) {
  return createPublicClient({ chain: base, transport: http(rpcUrl) });
}

/**
 * The last address in a factory index.
 *
 * The lists are append-only, and an install reads the newest entry: after a
 * `create*Module` the address this package just deployed is the one at the end.
 * An earlier entry is a proxy that may never have been used.
 */
function newest(addresses: readonly Address[] | undefined): Address | null {
  const last = addresses?.[addresses.length - 1];
  return last ?? null;
}

/**
 * Read-only: the factory index plus the guard the history module was minted
 * with. No writes, no bundler — this is the call `s2s author address` and any
 * status command can make.
 *
 * The index answers "what should be created", not "what the Safe enabled": only
 * `readEnabledAuthorModules` answers that.
 */
export async function readAuthorContracts(
  opts: ReadAuthorContractsOptions,
): Promise<AuthorContracts> {
  const client = clientFor(opts.rpcUrl);
  const factory = opts.factory;
  const safe = opts.safe;

  const [draftsList, historyList] = (await Promise.all([
    client.readContract({
      address: factory,
      abi: AuthorFactory,
      functionName: 'getDraftsModulesForSafe',
      args: [safe],
    }),
    client.readContract({
      address: factory,
      abi: AuthorFactory,
      functionName: 'getOwnerHistoryModulesForSafe',
      args: [safe],
    }),
  ])) as [Address[], Address[]];

  const drafts = newest(draftsList);
  const ownerHistory = newest(historyList);

  // `guardFor` is the factory's own binding: the guard minted WITH that history
  // module. Zero for an unknown module — never a revert (it is the read a gate
  // leans on), so a zero means "this module has no guard we may install".
  // This is what SHOULD be on the Safe, not what is: only the guard slot (plus
  // `proveInstalledGuard`, which uses the guard's own immutables) answers that,
  // and the index is permissionless. It also only answers for THIS factory, so
  // it must never decide whether an installed guard is ours.
  const guard =
    ownerHistory === null
      ? null
      : await readGuardFor({ factory, module: ownerHistory, rpcUrl: opts.rpcUrl });

  return { factory, drafts, ownerHistory, guard };
}

/**
 * Whether a failed read means "this address is not the contract we hoped", as
 * opposed to "the network failed".
 *
 * A revert, or empty return data from an address with no matching function, is
 * an answer: the address does not expose `module()` / `safe()` / the interface
 * id. A transport or node failure is NOT an answer, and must propagate —
 * treating it as "foreign" would tell a healthy author to remove a guard that is
 * ours.
 */
function answersForeign(err: unknown): boolean {
  if (err instanceof ContractFunctionRevertedError) return true;
  if (err instanceof ContractFunctionZeroDataError) return true;
  // `readContract` wraps both in `ContractFunctionExecutionError`; the cause is
  // what distinguishes them, since a transport failure lands there too.
  if (err instanceof ContractFunctionExecutionError) return answersForeign(err.cause);
  return false;
}

/**
 * The role an address answers, or null when it answers none.
 *
 * ERC-165, not `NAME()`: the id is a compile-time literal of the deployed
 * bytecode (`type(IDraftsModule).interfaceId` / `type(IOwnerHistoryModule)`), so
 * it cannot drift from the contract, and it is the exact question a gate asks.
 * A `NAME()` probe answers whatever string a contract chooses to print, which a
 * copycat can print too.
 */
export async function readModuleRole(opts: AddressReadOptions): Promise<ModuleRole | null> {
  const client = clientFor(opts.rpcUrl);
  const asks = (interfaceId: Hex) =>
    client.readContract({
      address: opts.address,
      abi: SUPPORTS_INTERFACE_ABI,
      functionName: 'supportsInterface',
      args: [interfaceId],
    });

  try {
    const [drafts, ownerHistory] = await Promise.all([
      asks(DRAFTS_ROLE_ID),
      asks(OWNER_HISTORY_ROLE_ID),
    ]);
    if (drafts) return 'drafts';
    if (ownerHistory) return 'owner-history';
    return null;
  } catch (err) {
    if (answersForeign(err)) return null;
    throw err;
  }
}

/** Whether an address answers the Safe 1.4.1 guard id (what `setGuard` asks). */
export async function readGuardRole(opts: GuardReadOptions): Promise<boolean> {
  try {
    return await clientFor(opts.rpcUrl).readContract({
      address: opts.guard,
      abi: SUPPORTS_INTERFACE_ABI,
      functionName: 'supportsInterface',
      args: [GUARD_ROLE_ID],
    });
  } catch (err) {
    if (answersForeign(err)) return false;
    throw err;
  }
}

/**
 * What the Safe has enabled, classified by ERC-165 role. This — not the factory
 * index — is what an install records and what a gate will see.
 *
 * `modules` keeps the Safe's list order: `disableModule(prev, module)` needs the
 * preceding entry, so the order is load-bearing for a migration.
 */
export async function readEnabledAuthorModules(
  opts: ReadSafeOptions,
): Promise<EnabledAuthorModules> {
  const client = clientFor(opts.rpcUrl);
  const modules: Address[] = [];
  let start = SAFE_MODULE_SENTINEL;

  for (let page = 0; page < MAX_MODULE_PAGES; page += 1) {
    const [list, next] = (await client.readContract({
      address: opts.safe,
      abi: safeAbi,
      functionName: 'getModulesPaginated',
      args: [start, MODULE_PAGE_SIZE],
    })) as [Address[], Address];

    for (const module of list) modules.push(getAddress(module.toLowerCase()));
    // The list ends at the sentinel (and an empty page always does).
    if (list.length === 0 || next === SAFE_MODULE_SENTINEL || next === ZERO_ADDRESS) break;
    start = getAddress(next.toLowerCase());
  }

  const byRole: { drafts: Address[]; ownerHistory: Address[] } = { drafts: [], ownerHistory: [] };
  for (const module of modules) {
    const role = await readModuleRole({ address: module, rpcUrl: opts.rpcUrl });
    // The last of a role wins: an append-only module list puts a replacement
    // after the one it replaces, so the newest enabled module is the live one.
    if (role === 'drafts') byRole.drafts.push(module);
    if (role === 'owner-history') byRole.ownerHistory.push(module);
  }

  return {
    modules,
    byRole,
    drafts: byRole.drafts[byRole.drafts.length - 1] ?? null,
    ownerHistory: byRole.ownerHistory[byRole.ownerHistory.length - 1] ?? null,
  };
}

/** The module a guard names (`OwnerHistoryGuard.module()`), or null when the
 * guard does not answer — an address that is not an owner-history guard.
 * Transport errors propagate: an unreadable guard is not a foreign one. */
export async function readGuardModule(opts: GuardReadOptions): Promise<Address | null> {
  try {
    const module = await clientFor(opts.rpcUrl).readContract({
      address: opts.guard,
      abi: OwnerHistoryGuard,
      functionName: 'module',
    });
    return module === ZERO_ADDRESS ? null : getAddress(module.toLowerCase());
  } catch (err) {
    if (answersForeign(err)) return null;
    throw err;
  }
}

/** The Safe a guard is bound to (`OwnerHistoryGuard.safe()`), or null. */
export async function readGuardSafe(opts: GuardReadOptions): Promise<Address | null> {
  try {
    const safe = await clientFor(opts.rpcUrl).readContract({
      address: opts.guard,
      abi: OwnerHistoryGuard,
      functionName: 'safe',
    });
    return safe === ZERO_ADDRESS ? null : getAddress(safe.toLowerCase());
  } catch (err) {
    if (answersForeign(err)) return null;
    throw err;
  }
}

/** The Safe a module is bound to (`OwnerHistoryModuleV1.safe()`), or null. */
export async function readModuleSafe(opts: ModuleReadOptions): Promise<Address | null> {
  try {
    const safe = await clientFor(opts.rpcUrl).readContract({
      address: opts.module,
      abi: OwnerHistoryModuleV1,
      functionName: 'safe',
    });
    return safe === ZERO_ADDRESS ? null : getAddress(safe.toLowerCase());
  } catch (err) {
    if (answersForeign(err)) return null;
    throw err;
  }
}

/**
 * The Safe a drafts module is bound to (`DraftsModuleV1.safe()`), or null.
 *
 * `enableModule` is `onlySelf`, so an entry in a Safe's enabled list is that
 * Safe's own statement — but it names any address, including a drafts module
 * minted for a different Safe. `safe` is proxy storage, written once by
 * `initialize` and changed by no setter, so it is the read that says whose log
 * an enabled module actually holds.
 */
export async function readDraftsModuleSafe(opts: ModuleReadOptions): Promise<Address | null> {
  try {
    const safe = await clientFor(opts.rpcUrl).readContract({
      address: opts.module,
      abi: DraftsModuleV1,
      functionName: 'safe',
    });
    return safe === ZERO_ADDRESS ? null : getAddress(safe.toLowerCase());
  } catch (err) {
    if (answersForeign(err)) return null;
    throw err;
  }
}

/** The guard the factory minted for `module` (`guardFor`), or null for zero. */
export async function readGuardFor(opts: GuardForOptions): Promise<Address | null> {
  const guard = await clientFor(opts.rpcUrl).readContract({
    address: opts.factory,
    abi: AuthorFactory,
    functionName: 'guardFor',
    args: [opts.module],
  });
  return guard === ZERO_ADDRESS ? null : getAddress(guard.toLowerCase());
}

/**
 * The addresses the factory predicts for a Safe's modules (CREATE2, so they are
 * known before either is deployed). Zero means this factory has no prediction —
 * an older deployment — and a migration has nothing to aim at.
 */
export async function readPredictedModules(opts: ReadAuthorContractsOptions): Promise<{
  drafts: Address | null;
  ownerHistory: Address | null;
}> {
  const client = clientFor(opts.rpcUrl);
  const [drafts, ownerHistory] = await Promise.all([
    client.readContract({
      address: opts.factory,
      abi: AuthorFactory,
      functionName: 'draftsModuleAddress',
      args: [opts.safe],
    }),
    client.readContract({
      address: opts.factory,
      abi: AuthorFactory,
      functionName: 'ownerHistoryModuleAddress',
      args: [opts.safe],
    }),
  ]);

  return {
    drafts: drafts === ZERO_ADDRESS ? null : getAddress(drafts.toLowerCase()),
    ownerHistory: ownerHistory === ZERO_ADDRESS ? null : getAddress(ownerHistory.toLowerCase()),
  };
}

/** Whether an address carries bytecode — the read-back that a create landed. */
export async function readHasCode(opts: AddressReadOptions): Promise<boolean> {
  const code = await clientFor(opts.rpcUrl).getCode({ address: opts.address });
  return code !== undefined && code !== '0x';
}

/** How many genesis logs a drafts module holds (`count()`). */
export async function readDraftsCount(opts: ModuleReadOptions): Promise<bigint> {
  return await clientFor(opts.rpcUrl).readContract({
    address: opts.module,
    abi: DraftsModuleV1,
    functionName: 'count',
  });
}

/**
 * The guard in the Safe's guard slot, or null when the slot is zero.
 *
 * `getStorageAt` rather than a call: Safe 1.4.1 makes `getGuard()` internal.
 * The read tolerates an empty / short word (an undeployed or non-Safe address
 * answers nothing) by reporting "no guard", which is also the truthful reading.
 */
export async function readSafeGuard(opts: ReadSafeOptions): Promise<Address | null> {
  const client = clientFor(opts.rpcUrl);
  return addressFromWord(await client.getStorageAt({ address: opts.safe, slot: SAFE_GUARD_SLOT }));
}

/** The Safe's owners and threshold. */
export async function readSafeOwners(opts: ReadSafeOptions): Promise<SafeOwners> {
  const client = clientFor(opts.rpcUrl);
  const [owners, threshold] = (await Promise.all([
    client.readContract({
      address: opts.safe,
      abi: safeAbi,
      functionName: 'getOwners',
    }),
    client.readContract({
      address: opts.safe,
      abi: safeAbi,
      functionName: 'getThreshold',
    }),
  ])) as [Address[], bigint];

  return {
    owners: owners.map((owner) => getAddress(owner.toLowerCase())),
    threshold: Number(threshold),
  };
}

/** One era of the OwnerHistory module: an owner set and the blocks it held. */
export interface OwnerEra {
  index: number;
  startBlock: number;
  /** The first block NOT in the era; null for the current era (`endBlock == 0`). */
  endBlock: number | null;
  owners: Address[];
}

/** What the history recorded about the Safe's owners, and whether it still agrees. */
export interface OwnerHistoryRead {
  module: Address | null;
  moduleSource: 'enabled' | 'guard' | null;
  guard: Address | null;
  /**
   * The module the guard names, when it answers one — the proof that the address
   * in the guard slot is an owner-history guard and not somebody's policy guard.
   * Null with a non-null `guard` means the slot holds something else.
   */
  guardModule: Address | null;
  eraCount: number;
  eras: OwnerEra[];
  ownersEver: Address[];
  lastSyncedBlock: number | null;
  /** true when the module's current era does not match the Safe's live owner set */
  lags: boolean;
}

/**
 * A module read that answers null when the address is not the contract we hoped.
 *
 * Same rule as `answersForeign` everywhere else in this file: a revert is an
 * answer, a transport failure is not, and quietly reporting "no history" for an
 * RPC that timed out would tell an author their rotation was not recorded.
 */
async function readOrForeign<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (answersForeign(err)) return null;
    throw err;
  }
}

/** An owner set reduced to what "same set" means: lowercased, order ignored. */
function ownerSet(owners: readonly Address[]): string {
  return owners
    .map((owner) => owner.toLowerCase())
    .sort()
    .join(',');
}

/**
 * The eras the OwnerHistory module recorded, and whether the newest one is still
 * the Safe's owner set.
 *
 * The module comes from the Safe's own enabled list when one is there — that is
 * the list a gate reads, and an enabled module is the one doing the recording.
 * Failing that it comes from the guard in the Safe's guard slot, which is the
 * address the Safe actually routes through: the factory index is permissionless
 * and forgeable, so it is never the source (see the header of this file). No
 * source answering means no module, and the read stops rather than guessing.
 *
 * `lags` is the one fact a rotation can leave behind: the guard records the new
 * era after the owners change, so a swap that ran as a module self-call stamped
 * nothing, and `sync()` — permissionless — is what repairs it.
 */
export async function readOwnerHistory(
  opts: ReadSafeOptions & { guard?: Address | null },
): Promise<OwnerHistoryRead> {
  const client = clientFor(opts.rpcUrl);
  const guard = opts.guard === undefined ? await readSafeGuard(opts) : opts.guard;
  const enabled = await readEnabledAuthorModules(opts);
  // Asked even when the enabled list already answered: whether the guard is an
  // owner-history guard is a separate fact, and the human block states it.
  const guardModule =
    guard === null ? null : await readGuardModule({ guard, rpcUrl: opts.rpcUrl });

  let module = enabled.ownerHistory;
  let moduleSource: 'enabled' | 'guard' | null = module === null ? null : 'enabled';
  if (module === null && guardModule !== null) {
    module = guardModule;
    moduleSource = 'guard';
  }

  const empty: OwnerHistoryRead = {
    module: null,
    moduleSource: null,
    guard,
    guardModule,
    eraCount: 0,
    eras: [],
    ownersEver: [],
    lastSyncedBlock: null,
    lags: false,
  };
  if (module === null) return empty;
  const target: Address = module;

  const count = await readOrForeign(async () =>
    client.readContract({ address: target, abi: OwnerHistoryModuleV1, functionName: 'eraCount' }),
  );
  // An address that answers no era count is not this module, whatever the list
  // said: reporting the eras of a contract that has none would be an invention.
  if (count === null) return empty;
  const eraCount = Number(count);

  const [records, ever, synced, live] = await Promise.all([
    Promise.all(
      Array.from({ length: eraCount }, (_, index) =>
        client.readContract({
          address: target,
          abi: OwnerHistoryModuleV1,
          functionName: 'eraAt',
          args: [BigInt(index)],
        }),
      ),
    ),
    readOrForeign(async () =>
      client.readContract({
        address: target,
        abi: OwnerHistoryModuleV1,
        functionName: 'ownersEver',
      }),
    ),
    readOrForeign(async () =>
      client.readContract({
        address: target,
        abi: OwnerHistoryModuleV1,
        functionName: 'lastSyncedBlock',
      }),
    ),
    readSafeOwners(opts),
  ]);

  const eras: OwnerEra[] = records.map((era, index) => ({
    index,
    startBlock: Number(era.startBlock),
    endBlock: era.endBlock === 0n ? null : Number(era.endBlock),
    owners: era.owners.map((owner) => getAddress(owner.toLowerCase())),
  }));

  const current = eras[eras.length - 1];
  return {
    module: target,
    moduleSource,
    guard,
    guardModule,
    eraCount,
    eras,
    ownersEver: (ever ?? []).map((owner) => getAddress(owner.toLowerCase())),
    lastSyncedBlock: synced === null ? null : Number(synced),
    lags: current !== undefined && ownerSet(current.owners) !== ownerSet(live.owners),
  };
}

// ===========================================================================
// The seam
// ===========================================================================

/**
 * The calls the install and the migration make to the outside world, as one
 * injectable object. The tests replace all of them; production uses
 * `defaultSeam`.
 *
 * This is the smallest seam that reaches every branch (four states, the guard
 * proof, the foreign guard, the multisig path, the absorb pages): the reads, the
 * Safe deployment and the runner are the only calls that leave the process, so
 * faking them fakes the decision logic without a chain or a bundler.
 */
export interface AuthorContractsSeam extends RecordsSeam {
  readContracts(opts: ReadAuthorContractsOptions): Promise<AuthorContracts>;
  /** What the Safe has enabled, classified by ERC-165 role. */
  readEnabled(opts: ReadSafeOptions): Promise<EnabledAuthorModules>;
  readGuard(opts: ReadSafeOptions): Promise<Address | null>;
  /** `guard.module()` — what the guard in the slot was minted for. */
  readGuardModule(opts: GuardReadOptions): Promise<Address | null>;
  /** `guard.safe()` — the Safe the guard is bound to. */
  readGuardSafe(opts: GuardReadOptions): Promise<Address | null>;
  /** `guard.supportsInterface(type(Guard).interfaceId)`. */
  readGuardRole(opts: GuardReadOptions): Promise<boolean>;
  /** `module.safe()` — the Safe a module is bound to. */
  readModuleSafe(opts: ModuleReadOptions): Promise<Address | null>;
  readOwners(opts: ReadSafeOptions): Promise<SafeOwners>;
  /** `guardFor(module)` — the guard the factory minted with that module. */
  readGuardFor(opts: GuardForOptions): Promise<Address | null>;
  /** `draftsModuleAddress(safe)` / `ownerHistoryModuleAddress(safe)`. */
  readPredicted(opts: ReadAuthorContractsOptions): Promise<{
    drafts: Address | null;
    ownerHistory: Address | null;
  }>;
  /** Whether an address carries bytecode — the read-back for a create. */
  readHasCode(opts: AddressReadOptions): Promise<boolean>;
  /** `drafts.count()` — how many genesis logs a module holds. */
  readDraftsCount(opts: ModuleReadOptions): Promise<bigint>;
  ensureSafe(opts: EnsureAuthorSafeOptions): Promise<EnsuredAuthorSafe>;
  /** A runner bound to `safe`; only `genericTx` is used. */
  openRunner(opts: {
    config: CliConfig;
    privateKey: `0x${string}`;
    rpcUrl: string;
    safe: `0x${string}`;
  }): Promise<Pick<SafeRunnerHandle, 'genericTx'>>;
}

export const defaultAuthorContractsSeam: AuthorContractsSeam = {
  ...defaultRecordsSeam,
  readContracts: readAuthorContracts,
  readEnabled: readEnabledAuthorModules,
  readGuard: readSafeGuard,
  readGuardModule,
  readGuardSafe,
  readGuardRole,
  readModuleSafe,
  readOwners: readSafeOwners,
  readGuardFor,
  readPredicted: readPredictedModules,
  readHasCode,
  readDraftsCount,
  ensureSafe: ensureAuthorSafe,
  openRunner: async (opts) => {
    const eoa = privateKeyToAccount(opts.privateKey).address;
    const runner = await createAuthorSafeRunner({
      config: opts.config,
      privateKey: opts.privateKey,
      eoa,
      rpcUrl: opts.rpcUrl,
      requireBundler: false,
    });
    // Existing-Safe connect: by the time a userOp is sent the deployment has
    // landed, so the runner must target the address (not a fresh counterfactual).
    await runner.connectToExistingSafe(opts.safe);
    return runner;
  },
};

// ===========================================================================
// The Safe self-calls
// ===========================================================================

/** `setGuard(guard)` — `onlySelf`, so the Safe is both sender and target. */
function guardSafeTx(safe: `0x${string}`, guard: `0x${string}`): SafeCall {
  return {
    to: safe,
    data: encodeFunctionData({ abi: safeAbi, functionName: 'setGuard', args: [guard] }),
  };
}

/** `enableModule(module)` — an enabled module is how a gate discovers a role. */
function enableModuleSafeTx(safe: `0x${string}`, module: `0x${string}`): SafeCall {
  return {
    to: safe,
    data: encodeFunctionData({ abi: safeAbi, functionName: 'enableModule', args: [module] }),
  };
}

/** `disableModule(prev, module)` — the old modules are left disabled, not removed. */
function disableModuleSafeTx(
  safe: `0x${string}`,
  prev: `0x${string}`,
  module: `0x${string}`,
): SafeCall {
  return {
    to: safe,
    data: encodeFunctionData({ abi: safeAbi, functionName: 'disableModule', args: [prev, module] }),
  };
}

/** `absorb(oldModule, offset, limit)` — one page of the old drafts log. */
function absorbSafeTx(
  module: `0x${string}`,
  oldModule: `0x${string}`,
  offset: bigint,
  limit: bigint,
): SafeCall {
  return {
    to: module,
    data: encodeFunctionData({
      abi: ABSORB_ABI,
      functionName: 'absorb',
      args: [oldModule, offset, limit],
    }),
  };
}

const BUNDLER_NOTE =
  'no ERC-4337 bundler configured — set bundler.url (S2S_BUNDLER_URL) or run `s2s support request` to deploy the Safe and install the author contracts';

/**
 * A run that stopped before the records factory was resolved. `records` is the
 * factory's answer, so it is unknown here; the note says so rather than leaving
 * the caller to read null as "the factory knows no module".
 */
function recordsNotReached(): { records: null; recordsNote: string } {
  return {
    records: null,
    recordsNote:
      'the records module was not installed: the run stopped before the records factory could be read',
  };
}

function unreachableNote(rpcUrl: string, err: unknown): string {
  return `could not reach Base (${rpcUrl}) — ${describeError(err)}. Check S2S_RPC_L2 (or BASE_RPC_URL) and the bundler settings bundler.url / S2S_BUNDLER_URL`;
}

/** Address equality, checksum-insensitively. */
function sameAddress(a: `0x${string}` | null, b: `0x${string}`): boolean {
  return a !== null && a.toLowerCase() === b.toLowerCase();
}

function includesAddress(list: readonly Address[], address: `0x${string}`): boolean {
  return list.some((entry) => entry.toLowerCase() === address.toLowerCase());
}

/**
 * `disableModule` needs the preceding entry in the Safe's linked list. Walk the
 * given order, removing as we go, so a batch of disables is valid when the Safe
 * executes it in this order.
 */
function disablePairs(
  modules: readonly Address[],
  targets: readonly Address[],
): { prev: Address; module: Address }[] {
  const list = [...modules];
  const pairs: { prev: Address; module: Address }[] = [];
  for (const target of targets) {
    const index = list.findIndex((entry) => sameAddress(entry, target));
    const module = list[index];
    if (module === undefined) continue;
    const prev = index === 0 ? SAFE_MODULE_SENTINEL : list[index - 1];
    if (prev === undefined) continue;
    pairs.push({ prev, module });
    list.splice(index, 1);
  }
  return pairs;
}

/** Whether this key is the Safe's only owner at threshold 1 — the only shape that can take a self-call. */
export function solelyOwned(owners: SafeOwners, eoa: Address): boolean {
  return (
    owners.threshold === 1 &&
    owners.owners.length === 1 &&
    owners.owners[0]?.toLowerCase() === eoa.toLowerCase()
  );
}

/**
 * Prove the guard in the Safe's slot is ours, from the guard's own immutables:
 * `G.module()` → `M`, `G.safe() == safe`, `M.safe() == safe`.
 *
 * No factory appears here on purpose: the addresses are immutable constructor
 * arguments, so this holds whatever `contracts.authorFactory` points at (a dev
 * chain, a redeploy) — and it is what a factory-index entry can never fake.
 *
 * `null` means "cannot prove": an address that answers none of the reads, or
 * answers with a different Safe. A transport failure propagates instead — an
 * unreadable guard is not a foreign one.
 */
async function proveInstalledGuard(
  args: { safe: `0x${string}`; guard: Address; rpcUrl: string },
  seam: AuthorContractsSeam,
): Promise<{ module: Address; guard: Address } | null> {
  const read = { rpcUrl: args.rpcUrl };
  const module = await seam.readGuardModule({ guard: args.guard, ...read });
  if (module === null) return null;

  const [guardSafe, moduleSafe] = await Promise.all([
    seam.readGuardSafe({ guard: args.guard, ...read }),
    seam.readModuleSafe({ module, ...read }),
  ]);
  if (!sameAddress(guardSafe, args.safe)) return null;
  if (!sameAddress(moduleSafe, args.safe)) return null;

  return { module, guard: args.guard };
}

// ===========================================================================
// Install
// ===========================================================================

export interface InstallAuthorContractsOptions {
  config: CliConfig;
  safe: `0x${string}`;
  rpcUrl: string;
  privateKey: `0x${string}`;
  out: CliOut;
}

/**
 * Idempotent install of the drafts module (and the records module) on `safe`.
 * Deploys the Safe first if needed. Never installs the owner-history module or
 * a guard: a Safe that already carries them is reported, not changed. Never
 * throws for a missing bundler or a multisig Safe — it reports (see
 * `InstallState`), because the caller has already filed a key.
 */
export async function installAuthorContracts(
  opts: InstallAuthorContractsOptions,
  seam: AuthorContractsSeam = defaultAuthorContractsSeam,
): Promise<InstallResult> {
  const { config, safe, rpcUrl, privateKey, out } = opts;
  const factory = authorContractsFactory(config);
  const eoa = privateKeyToAccount(privateKey).address;

  // The records report outlives the step that fills it: the outer catch must
  // return what was already resolved rather than forget it.
  let records: Address | null = null;
  let recordsNote: string | undefined;

  const empty = (current?: AuthorContracts): AuthorContracts => ({
    factory,
    drafts: null,
    ownerHistory: null,
    guard: null,
    ...(current ?? {}),
  });

  // No bundler: nothing can be sent. Still read what the Safe carries — a read
  // is a plain RPC call and the caller deserves to know what is already there.
  // The factory index supplies the drafts address; the history module and the
  // guard are adopted from the Safe itself, as they are on every path.
  if (!bundlerEndpoints(config, base.id)) {
    let current: AuthorContracts = empty();
    try {
      // The index and the enabled list first: they are the report. The guard
      // slot is report-only, so a flaky read of it must not empty the rest.
      const index = await seam.readContracts({ factory, safe, rpcUrl });
      const enabled = await seam.readEnabled({ safe, rpcUrl });
      const ownerHistory = enabled.ownerHistory;
      let guard: Address | null = null;
      if (ownerHistory !== null) {
        try {
          const slotGuard = await seam.readGuard({ safe, rpcUrl });
          if (slotGuard !== null) {
            const proof = await proveInstalledGuard({ safe, guard: slotGuard, rpcUrl }, seam);
            if (proof !== null && sameAddress(proof.module, ownerHistory)) guard = slotGuard;
          }
        } catch {
          // Report-only: the guard is absent, the modules are still reported.
        }
      }
      current = { factory, drafts: index.drafts, ownerHistory, guard };
    } catch {
      // A dead RPC as well: report the state we know (nothing).
    }
    return {
      ...current,
      state: 'skipped',
      txs: [],
      ...recordsNotReached(),
      note: BUNDLER_NOTE,
    };
  }

  // Deploy the Safe if it is not live yet, then read the indexes. Either
  // failing means "we could not even look" — skipped.
  let index: AuthorContracts;
  let enabled: EnabledAuthorModules;
  try {
    const ensured: EnsuredAuthorSafe = await seam.ensureSafe({ config, privateKey, rpcUrl, out });
    if (!ensured.deployed) {
      // No code at the address: every userOp would be sent to nothing.
      return {
        ...empty(),
        state: 'skipped',
        txs: [],
        ...recordsNotReached(),
        note: `the author Safe ${safe} is not deployed${ensured.txHash ? ` (deployment ${ensured.txHash} submitted)` : ''} — run again once it is on chain`,
      };
    }
    index = await seam.readContracts({ factory, safe, rpcUrl });
    enabled = await seam.readEnabled({ safe, rpcUrl });
  } catch (err) {
    return {
      ...empty(),
      state: 'skipped',
      txs: [],
      ...recordsNotReached(),
      note: unreachableNote(rpcUrl, err),
    };
  }

  let runner: Pick<SafeRunnerHandle, 'genericTx'> | undefined;
  /** Built on the first write: an 'already' Safe never needs a bundler client. */
  const getRunner = async (): Promise<Pick<SafeRunnerHandle, 'genericTx'>> => {
    runner ??= await seam.openRunner({ config, privateKey, rpcUrl, safe });
    return runner;
  };

  const txs: string[] = [];
  /**
   * What the Safe was seen to carry, as adopted at the top of the try. The
   * outer catch reports this, never the factory index: the index is forgeable
   * and says what could be created, not what is installed.
   */
  let carried: { ownerHistory: Address | null; guard: Address | null } = {
    ownerHistory: null,
    guard: null,
  };
  /**
   * Why the guard slot could not be read, when that read failed without
   * stopping the run. The slot is report-only here, so a flaky read leaves the
   * guard reported as absent; it does not fail the drafts install.
   */
  let guardNote: string | undefined;
  /** One userOp; its hash is recorded in send order for the caller's report. */
  const send = async (
    to: `0x${string}`,
    abi: string,
    method: string,
    args: unknown[],
  ): Promise<void> => {
    const hash = await (await getRunner()).genericTx(to, abi, method, args, false);
    txs.push(hash);
  };

  try {
    // 1. What the Safe already carries is ADOPTED, never installed. The enabled
    //    list is the one a gate reads, so an enabled module answering the
    //    owner-history role is the module `s2s signer history` will use. The
    //    guard slot is read too, but only reported — this install never sets a
    //    guard. A guard is ours only when its own immutables name that enabled
    //    module and this Safe; anything else in the slot is left alone and
    //    reported as absent, not as a reason to stop.
    //
    //    Both reads are best-effort: the guard is report-only, so a flaky
    //    `getStorageAt` must not turn a drafts install into `skipped`.
    const ownerHistory = enabled.ownerHistory;
    let slotGuard: Address | null = null;
    let proof: { module: Address; guard: Address } | null = null;
    try {
      slotGuard = await seam.readGuard({ safe, rpcUrl });
      if (slotGuard !== null && ownerHistory !== null) {
        proof = await proveInstalledGuard({ safe, guard: slotGuard, rpcUrl }, seam);
      }
    } catch (err) {
      slotGuard = null;
      proof = null;
      guardNote = `the Safe's guard slot could not be read (${describeError(err)}); the guard is reported as absent`;
    }
    const guard: Address | null =
      slotGuard !== null &&
      proof !== null &&
      ownerHistory !== null &&
      sameAddress(proof.module, ownerHistory)
        ? slotGuard
        : null;
    carried = { ownerHistory, guard };

    // 2. Create the drafts module when neither the Safe's enabled list nor the
    //    factory index knows one. The enabled list wins: the index is forgeable
    //    and a newer griefed entry must not make this run enable a second, empty
    //    drafts module. A re-read after the send is the only proof it landed —
    //    `genericTx` resolves with the hash of a userOp that may have reverted.
    let current: AuthorContracts = index;

    let draftsModule: Address | null = enabled.drafts ?? current.drafts;
    if (draftsModule === null) {
      out.log(`installing the drafts module for ${safe}…`);
      await send(factory, JSON.stringify(AuthorFactory), 'createDraftsModule', [safe]);
      current = await seam.readContracts({ factory, safe, rpcUrl });
      draftsModule = current.drafts;
      if (draftsModule === null) {
        return {
          ...current,
          ownerHistory,
          guard,
          state: 'pending-safe',
          txs,
          ...recordsNotReached(),
          note: 'the drafts module transaction did not change the factory index — it may have reverted; run again',
        };
      }
    }

    // 3. The install is the drafts module being enabled: that is what makes the
    //    author discoverable to a gate. No other module and no guard is
    //    installed here; whatever the Safe already carries is reported above.
    enabled = await seam.readEnabled({ safe, rpcUrl });
    const needsDraftsEnable = !includesAddress(enabled.modules, draftsModule);

    // Ownership decides whether anything below is a send or a proposal, and the
    // records step needs the same answer — so it is read once, here. A failing
    // read is not a failed install: the settled result below stays `already`,
    // and only the records step is skipped, with its own note.
    let owners: SafeOwners | null = null;
    let sole: boolean | null = null;
    try {
      owners = await seam.readOwners({ safe, rpcUrl });
      sole = solelyOwned(owners, eoa);
    } catch (err) {
      recordsNote = `the records module was not installed: the Safe's owners could not be read (${describeError(err)})`;
    }

    /**
     * 4. the records module. Planned before the exits below, so a Safe that is
     * otherwise finished still gets its records module; written after the drafts
     * enable, so the Safe is usable first. Its report is its own: an undeployed
     * factory, a factory with no records implementation or a reverted write
     * leaves the drafts state as it was.
     */
    const recordsDeps = {
      resolve: (o: { safe: Address; rpcUrl: string }) =>
        resolveRecords({ ...o, factory }, seam),
      readRecord: (o: { module: Address; key: string; rpcUrl: string }) => seam.record(o),
      readEnabled: async (o: { safe: Address; rpcUrl: string }) =>
        (await seam.readEnabled(o)).modules,
      readHasCode: (o: { address: Address; rpcUrl: string }) => seam.readHasCode(o),
      send,
      log: (message: string) => out.log(message),
    };
    let recordsPlan: RecordsPlan = { records: null };
    if (sole !== null) {
      try {
        recordsPlan = await planRecords({ safe, rpcUrl, soleOwner: sole }, recordsDeps);
      } catch (err) {
        recordsPlan = {
          records: null,
          note: `the records module was not installed: ${describeError(err)}`,
        };
      }
      records = recordsPlan.records;
      if (recordsPlan.note) recordsNote = recordsPlan.note;
    }

    /**
     * Why the records module is still missing, when the run stops before the
     * records step: it runs last, so an enable or guard failure leaves it
     * unwritten. Null when there was nothing to write in the first place.
     */
    const recordsPendingNote = (): string | undefined =>
      recordsNote ??
      (recordsPlan.needed === true
        ? 'the records module was not installed: the run stopped before the records step'
        : undefined);

    /** The sole-owner write, at the point the chain order allows it. */
    const writeRecordsNow = async (): Promise<void> => {
      if (
        recordsPlan.records === null ||
        recordsPlan.factory === undefined ||
        recordsPlan.needed !== true
      ) {
        return;
      }
      try {
        const outcome = await writeRecords(
          {
            safe,
            factory: recordsPlan.factory,
            module: recordsPlan.records,
            rpcUrl,
            create: recordsPlan.create === true,
          },
          recordsDeps,
        );
        if (outcome.note) recordsNote = outcome.note;
      } catch (err) {
        recordsNote = `the records module was not installed: ${describeError(err)}`;
      }
    };

    if (!needsDraftsEnable && (sole === true || sole === null || recordsPlan.calls === undefined)) {
      // The drafts module is enabled, so the install is settled. A records write
      // this key can send is the only thing left; a records failure is reported
      // by `records` / `recordsNote` and never changes the state.
      if (sole === true) await writeRecordsNow();
      return {
        factory,
        drafts: enabled.drafts,
        ownerHistory,
        guard,
        records,
        ...(recordsNote ? { recordsNote } : {}),
        state: 'already',
        txs,
        ...(guardNote ? { note: guardNote, guardUnread: true } : {}),
      };
    }

    // The ownership read failed and the drafts module is not enabled: nothing
    // below can be decided (send or propose), so stop here and say why.
    if (sole === null || owners === null) {
      return {
        ...current,
        // Report what the Safe carries, not a newer forgeable index entry.
        drafts: enabled.drafts ?? current.drafts,
        ownerHistory,
        guard,
        records: null,
        ...(recordsNote ? { recordsNote } : {}),
        state: txs.length > 0 ? 'pending-safe' : 'skipped',
        txs,
        note: recordsNote ?? 'the Safe owners could not be read',
      };
    }

    // A multisig (or a Safe this key does not solely own) cannot take a self-call
    // from one signer: create what is permissionless (done above), then hand the
    // owners the calls still to propose — the drafts enable and the records
    // calls (create, enable), in that order. No guard call: this install never
    // sets one.
    if (!sole) {
      const calls: SafeCall[] = [];
      if (needsDraftsEnable) calls.push(enableModuleSafeTx(safe, draftsModule));
      if (recordsPlan.calls) calls.push(...recordsPlan.calls);
      const proposal: InstallResult = {
        ...current,
        // Report what the Safe carries, not a newer forgeable index entry.
        drafts: enabled.drafts ?? current.drafts,
        ownerHistory,
        guard,
        records,
        ...(recordsNote ? { recordsNote } : {}),
        state: 'pending-safe',
        txs,
        note: `the Safe needs owner signatures (${String(owners.threshold)}-of-${String(owners.owners.length)}) for ${
          needsDraftsEnable ? 'the drafts enable' : 'the records calls'
        } — propose the Safe transactions in safeTxs${recordsNote ? `; ${recordsNote}` : ''}`,
      };
      const lastCall = calls[calls.length - 1];
      if (lastCall !== undefined) {
        proposal.safeTxs = calls;
        proposal.safeTx = lastCall;
      }
      return proposal;
    }

    if (needsDraftsEnable) {
      out.log(`enabling module ${draftsModule} on ${safe}…`);
      await send(safe, JSON.stringify(safeAbi), 'enableModule', [draftsModule]);
      // The userOp hash proves nothing: require the module list to show it.
      const afterEnable = await seam.readEnabled({ safe, rpcUrl });
      if (!includesAddress(afterEnable.modules, draftsModule)) {
        const pendingNote = recordsPendingNote();
        return {
          ...current,
          ownerHistory,
          guard,
          records,
          ...(pendingNote ? { recordsNote: pendingNote } : {}),
          state: 'pending-safe',
          txs,
          note: `the enableModule transaction did not enable ${draftsModule} on the Safe — it may have reverted; run again`,
        };
      }
      enabled = afterEnable;
    }

    // The records module, now that the drafts module is enabled. Its own note,
    // never a new state: the install itself already succeeded.
    await writeRecordsNow();

    // Record what the Safe enabled, not what the index claims: this is the list
    // a gate reads, and the one `rememberAuthorContracts` stores.
    const finalEnabled = await seam.readEnabled({ safe, rpcUrl });
    return {
      factory,
      drafts: finalEnabled.drafts,
      ownerHistory,
      guard,
      records,
      ...(recordsNote ? { recordsNote } : {}),
      state: 'installed',
      txs,
      ...(guardNote ? { note: guardNote, guardUnread: true } : {}),
    };
  } catch (err) {
    // A bundler that refused, an encode error, a dead RPC mid-run: report the
    // state reached so far. With no re-read there is no proof of an install.
    // Only what the Safe was seen to carry is reported as installed.
    const stoppedNote =
      recordsNote ??
      (records === null
        ? 'the records module was not installed: the run stopped before the records factory could be read'
        : 'the records module was not confirmed: the run stopped before the records step finished');
    return {
      factory,
      drafts: index.drafts,
      ownerHistory: carried.ownerHistory,
      guard: carried.guard,
      state: txs.length > 0 ? 'pending-safe' : 'skipped',
      txs,
      records,
      ...(stoppedNote ? { recordsNote: stoppedNote } : {}),
      note: `installing the author contracts stopped: ${describeError(err)}`,
    };
  }
}

// ===========================================================================
// Migration — a new module generation on the same Safe
// ===========================================================================

/**
 * Move an author Safe onto the modules a newer factory version predicts, without
 * changing its address.
 *
 * The steps, in order:
 *
 *   1. Resolve the predicted drafts address from the factory
 *      (`draftsModuleAddress(safe)`) and create it when it has no code yet.
 *      The owner-history generation is resolved and created only when the Safe
 *      already has an enabled history module: a Safe with none has nothing to
 *      move and gets none.
 *   2. Absorb the old drafts log into the new drafts module, in pages of
 *      `ABSORB_PAGE_SIZE`: `absorb` is `onlySafe`, so every page is a userOp.
 *   3. `setGuard(newGuard)` — only when a history generation is being moved.
 *   4. `enableModule` for the new modules (drafts always, history when moved).
 *   5. Disable the old modules. They stay on chain, abandoned: nothing is
 *      upgraded, nothing is deleted, and their logs remain readable by address.
 *
 * A guard in the slot is replaced only when it is this package's owner-history
 * guard for the old module — `G.safe() == safe`, `G.module() == old module`, and
 * the guard answers `type(Guard).interfaceId`. Any other guard is never replaced:
 * the run stops with a note naming the guard it found. A Safe with no enabled
 * history module migrates its drafts and leaves the guard slot untouched.
 *
 * A second run is a no-op: the guard in the slot is then the new one, both new
 * modules are enabled and the old ones are gone from the list.
 */
export async function migrateAuthorContracts(
  opts: InstallAuthorContractsOptions,
  seam: AuthorContractsSeam = defaultAuthorContractsSeam,
): Promise<MigrateResult> {
  const { config, safe, rpcUrl, privateKey, out } = opts;
  const factory = authorContractsFactory(config);
  const eoa = privateKeyToAccount(privateKey).address;
  /** The slot as read; `nothing()` and `seen()` report it without adopting it. */
  let slotGuard: Address | null = null;

  const nothing = (current?: Partial<AuthorContracts>): MigrateResult => ({
    factory,
    drafts: null,
    ownerHistory: null,
    guard: null,
    slotGuard,
    ...(current ?? {}),
    state: 'skipped',
    txs: [],
    pages: 0,
    oldDrafts: null,
    oldOwnerHistory: null,
  });

  if (!bundlerEndpoints(config, base.id)) {
    return { ...nothing(), note: BUNDLER_NOTE };
  }

  let predicted: { drafts: Address | null; ownerHistory: Address | null };
  let enabled: EnabledAuthorModules;
  try {
    const ensured: EnsuredAuthorSafe = await seam.ensureSafe({ config, privateKey, rpcUrl, out });
    if (!ensured.deployed) {
      return {
        ...nothing(),
        note: `the author Safe ${safe} is not deployed — run \`s2s author init\` first`,
      };
    }
    predicted = await seam.readPredicted({ factory, safe, rpcUrl });
    enabled = await seam.readEnabled({ safe, rpcUrl });
  } catch (err) {
    return { ...nothing(), note: unreachableNote(rpcUrl, err) };
  }

  const seen = (): AuthorContracts & { slotGuard: Address | null } => ({
    factory,
    drafts: enabled.drafts,
    ownerHistory: enabled.ownerHistory,
    guard: null,
    slotGuard,
  });

  // The drafts module is always migrated. The owner-history generation is
  // migrated only when the Safe already carries one enabled: a fresh install
  // has none, so there is nothing to move and nothing to create.
  const migrateHistory = enabled.ownerHistory !== null;

  if (predicted.drafts === null || (migrateHistory && predicted.ownerHistory === null)) {
    return {
      ...nothing({ drafts: enabled.drafts, ownerHistory: enabled.ownerHistory }),
      state: 'pending-safe',
      note: `the factory ${factory} predicts no module addresses for ${safe} — it predates CREATE2 prediction; run \`s2s author init\` against a current factory`,
    };
  }

  // The prediction is known good from here on; two plain addresses keep that
  // narrowing, which a nullable object loses inside the closures below.
  const newDrafts: Address = predicted.drafts;
  const newHistory: Address | null = migrateHistory ? predicted.ownerHistory : null;

  let runner: Pick<SafeRunnerHandle, 'genericTx'> | undefined;
  const getRunner = async (): Promise<Pick<SafeRunnerHandle, 'genericTx'>> => {
    runner ??= await seam.openRunner({ config, privateKey, rpcUrl, safe });
    return runner;
  };
  const txs: string[] = [];
  const send = async (
    to: `0x${string}`,
    abi: string,
    method: string,
    args: unknown[],
  ): Promise<void> => {
    const hash = await (await getRunner()).genericTx(to, abi, method, args, false);
    txs.push(hash);
  };

  try {
    // The slot guard is read before any write. When there is a history
    // generation to move, a foreign guard means the run touches nothing at all.
    // Without one, the slot is read report-only: the summary names what sits
    // there, but the migration neither moves nor adopts it.
    if (migrateHistory) {
      slotGuard = await seam.readGuard({ safe, rpcUrl });
    } else {
      try {
        slotGuard = await seam.readGuard({ safe, rpcUrl });
      } catch {
        // Report-only: a drafts-only run has no use for the slot.
      }
    }
    let oldOwnerHistory: Address | null = null;
    if (migrateHistory && slotGuard !== null) {
      // Replacing a guard is allowed only for this package's own guard of the
      // old module. Anything else stays, and the run says which guard it found.
      const proof = await proveInstalledGuard({ safe, guard: slotGuard, rpcUrl }, seam);
      const answersGuardId = await seam.readGuardRole({ guard: slotGuard, rpcUrl });
      if (proof === null || !answersGuardId) {
        return {
          ...nothing({ drafts: enabled.drafts, ownerHistory: enabled.ownerHistory }),
          state: 'pending-safe',
          note: `refusing to replace the guard ${slotGuard} in the Safe's slot — it is not this package's owner-history guard (wrong Safe, wrong module, or it does not answer type(Guard).interfaceId ${GUARD_ROLE_ID}); this package never replaces a foreign guard`,
        };
      }
      oldOwnerHistory = proof.module;
    }

    // Create the predicted modules that have no code — the drafts module
    // always, the owner-history module only when the Safe already carries one.
    // The read-back is the code itself: a create is permissionless and CREATE2,
    // so the address is known before the transaction and unchanged by it.
    const creates: [Address, 'createDraftsModule' | 'createOwnerHistoryModule'][] = [
      [newDrafts, 'createDraftsModule'],
    ];
    if (newHistory !== null) creates.push([newHistory, 'createOwnerHistoryModule']);
    for (const [address, method] of creates) {
      if (await seam.readHasCode({ address, rpcUrl })) continue;
      out.log(`creating ${method} for ${safe}…`);
      await send(factory, JSON.stringify(AuthorFactory), method, [safe]);
      if (!(await seam.readHasCode({ address, rpcUrl }))) {
        return {
          ...nothing(),
          drafts: enabled.drafts,
          ownerHistory: enabled.ownerHistory,
          guard: null,
          state: 'pending-safe',
          txs,
          note: `the ${method} transaction did not deploy ${address} — it may have reverted; run again`,
        };
      }
    }

    // Only now can the factory answer: `guardFor` is written by
    // `createOwnerHistoryModule`, so on a first run the guard does not exist
    // until the loop above has run. A null here is the factory failing to record
    // its own module, not a missing install step.
    const newGuard =
      newHistory === null
        ? null
        : await seam.readGuardFor({ factory, module: newHistory, rpcUrl });
    if (newHistory !== null && newGuard === null) {
      return {
        ...nothing({ drafts: enabled.drafts, ownerHistory: enabled.ownerHistory }),
        state: 'pending-safe',
        txs,
        note: `the factory ${factory} recorded no guard for the owner-history module ${newHistory} — guardFor still answers nothing after the module was created; nothing was enabled and the run stopped`,
      };
    }

    const guardMove =
      newHistory !== null && newGuard !== null && !sameAddress(slotGuard, newGuard);

    const enabledHas = (module: Address) => includesAddress(enabled.modules, module);
    const toEnable: Address[] = [];
    if (!enabledHas(newDrafts)) toEnable.push(newDrafts);
    if (newHistory !== null && !enabledHas(newHistory)) toEnable.push(newHistory);

    // Every enabled module that answers a role and is not the predicted one is a
    // previous generation: disabled below, never reused, never upgraded.
    const staleDrafts = enabled.byRole.drafts.filter((module) => !sameAddress(module, newDrafts));
    const staleHistory =
      newHistory === null
        ? []
        : enabled.byRole.ownerHistory.filter((module) => !sameAddress(module, newHistory));
    const replacements = [...staleDrafts, ...staleHistory];
    // The absorb source: the newest old drafts module, and only on the first
    // run — a repeat must not copy the log twice. With a history generation the
    // guard move marks that first run; without one, the new drafts module
    // holding no drafts yet does, even if it was enabled out of band.
    const firstDraftsRun =
      newHistory !== null
        ? guardMove
        : (await seam.readDraftsCount({ module: newDrafts, rpcUrl })) === 0n;
    const absorbFrom = firstDraftsRun ? (staleDrafts[staleDrafts.length - 1] ?? null) : null;
    if (newHistory !== null && oldOwnerHistory === null) {
      oldOwnerHistory = staleHistory[staleHistory.length - 1] ?? null;
    }

    if (!guardMove && toEnable.length === 0 && replacements.length === 0) {
      return {
        factory,
        drafts: enabled.drafts,
        ownerHistory: enabled.ownerHistory,
        guard: newGuard,
        slotGuard,
        state: 'already',
        txs: [],
        pages: 0,
        oldDrafts: null,
        oldOwnerHistory: null,
      };
    }

    // The pages the absorb needs, from the old log's size.
    const oldCount =
      absorbFrom === null ? 0n : await seam.readDraftsCount({ module: absorbFrom, rpcUrl });
    const pages: { offset: bigint; limit: bigint }[] = [];
    for (let offset = 0n; offset < oldCount; offset += ABSORB_PAGE_SIZE) {
      const remaining = oldCount - offset;
      pages.push({ offset, limit: remaining < ABSORB_PAGE_SIZE ? remaining : ABSORB_PAGE_SIZE });
    }

    const owners = await seam.readOwners({ safe, rpcUrl });
    if (!solelyOwned(owners, eoa)) {
      // Nothing downstream is permissionless: absorb, setGuard, enable and
      // disable are all Safe self-calls. Hand the owners the whole sequence.
      const calls: SafeCall[] = [];
      if (absorbFrom !== null) {
        for (const page of pages)
          calls.push(absorbSafeTx(newDrafts, absorbFrom, page.offset, page.limit));
      }
      if (guardMove && newGuard !== null) calls.push(guardSafeTx(safe, newGuard));
      for (const module of toEnable) calls.push(enableModuleSafeTx(safe, module));
      for (const pair of disablePairs(enabled.modules, replacements)) {
        calls.push(disableModuleSafeTx(safe, pair.prev, pair.module));
      }
      const proposal: MigrateResult = {
        ...seen(),
        guard: newGuard,
        drafts: enabled.drafts,
        ownerHistory: enabled.ownerHistory,
        state: 'pending-safe',
        txs,
        pages: 0,
        oldDrafts: absorbFrom,
        oldOwnerHistory,
        note: `the Safe needs owner signatures (${String(owners.threshold)}-of-${String(owners.owners.length)}) to migrate — propose the ${String(calls.length)} Safe transactions in safeTxs, in order`,
      };
      const lastCall = calls[calls.length - 1];
      if (lastCall !== undefined) {
        proposal.safeTxs = calls;
        proposal.safeTx = lastCall;
      }
      return proposal;
    }

    let sentPages = 0;
    if (absorbFrom !== null && pages.length > 0) {
      out.log(`absorbing ${String(oldCount)} draft logs from ${absorbFrom} into ${newDrafts}…`);
      for (const page of pages) {
        await send(newDrafts, ABSORB_SIGNATURE, 'absorb', [absorbFrom, page.offset, page.limit]);
        sentPages += 1;
      }
      // The userOp hash is not proof: the new module's own count is.
      const carried = await seam.readDraftsCount({ module: newDrafts, rpcUrl });
      if (carried === 0n) {
        return {
          ...seen(),
          guard: newGuard,
          state: 'pending-safe',
          txs,
          pages: sentPages,
          oldDrafts: absorbFrom,
          oldOwnerHistory,
          note: `the absorb pages did not reach ${newDrafts} (its count is still 0) — they may have reverted; run again`,
        };
      }
    }

    if (guardMove && newGuard !== null) {
      out.log(`replacing the guard on ${safe} with ${newGuard}…`);
      await send(safe, JSON.stringify(safeAbi), 'setGuard', [newGuard]);
      const installed = await seam.readGuard({ safe, rpcUrl });
      if (!sameAddress(installed, newGuard)) {
        return {
          ...seen(),
          guard: newGuard,
          state: 'pending-safe',
          txs,
          pages: sentPages,
          oldDrafts: absorbFrom,
          oldOwnerHistory,
          note: `the setGuard transaction did not install the guard (the Safe's guard slot is ${installed ?? 'empty'}) — it may have reverted; run again`,
        };
      }
    }

    for (const module of toEnable) {
      out.log(`enabling module ${module} on ${safe}…`);
      await send(safe, JSON.stringify(safeAbi), 'enableModule', [module]);
    }
    if (toEnable.length > 0) {
      const afterEnable = await seam.readEnabled({ safe, rpcUrl });
      const stillOff = toEnable.filter((module) => !includesAddress(afterEnable.modules, module));
      if (stillOff.length > 0) {
        return {
          ...seen(),
          guard: newGuard,
          state: 'pending-safe',
          txs,
          pages: sentPages,
          oldDrafts: absorbFrom,
          oldOwnerHistory,
          note: `the enableModule transaction did not enable ${stillOff.join(', ')} on the Safe — it may have reverted; run again`,
        };
      }
      enabled = afterEnable;
    }

    // The old modules are left on chain and abandoned, but disabled: two enabled
    // modules of one role would make the role ambiguous for every gate.
    for (const target of replacements) {
      const list = await seam.readEnabled({ safe, rpcUrl });
      if (!includesAddress(list.modules, target)) continue;
      const [pair] = disablePairs(list.modules, [target]);
      if (!pair) continue;
      out.log(`disabling the old module ${target} on ${safe}…`);
      await send(safe, JSON.stringify(safeAbi), 'disableModule', [pair.prev, pair.module]);
      const after = await seam.readEnabled({ safe, rpcUrl });
      if (includesAddress(after.modules, target)) {
        return {
          ...seen(),
          guard: newGuard,
          state: 'pending-safe',
          txs,
          pages: sentPages,
          oldDrafts: absorbFrom,
          oldOwnerHistory,
          note: `the disableModule transaction did not disable ${target} on the Safe — it may have reverted; run again`,
        };
      }
    }

    const finalEnabled = await seam.readEnabled({ safe, rpcUrl });
    return {
      factory,
      drafts: finalEnabled.drafts,
      ownerHistory: finalEnabled.ownerHistory,
      guard: newGuard,
      slotGuard,
      state: 'installed',
      txs,
      pages: sentPages,
      oldDrafts: absorbFrom,
      oldOwnerHistory,
    };
  } catch (err) {
    return {
      ...nothing({ drafts: enabled.drafts, ownerHistory: enabled.ownerHistory }),
      state: txs.length > 0 ? 'pending-safe' : 'skipped',
      txs,
      note: `migrating the author contracts stopped: ${describeError(err)}`,
    };
  }
}
