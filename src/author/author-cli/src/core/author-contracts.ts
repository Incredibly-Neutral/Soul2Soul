// ============================================================================
// The author contracts, installed per author Safe.
//
// `@s2s/author-contracts` deployed the drafts module and `AuthorFactory` on
// Base. Nothing installs them per author: this module does, for the Safe it is
// given.
//
// A new install carries the drafts module and the records module only.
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
//     enabled-module list, classified by ERC-165 — the same list a gate reads.
//     A griefer's extra index entry cannot turn a healthy author into
//     `pending-safe`.
//   - **The install never writes outside the modules.** The Safe's guard slot is
//     not read and not set here; this install leaves it alone.
//
// A userOp hash is not proof of an install: `genericTx` resolves with the hash of
// a transaction that may have reverted. Every send is therefore followed by a
// re-read of the state it was supposed to change, and only a changed read counts
// as done.
//
// `migrateAuthorContracts` is the second half: an author who keeps the Safe
// address but adopts the drafts module a newer factory version predicts. It
// absorbs the old drafts log into the new module in pages, enables the new
// module and disables the old one — the old module stays on chain and
// abandoned, never upgraded.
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
 * `type(IDraftsModule).interfaceId` is a compile-time literal in the deployed
 * bytecode (a comment in the implementation says so). A role is discovered by
 * asking for the id — never by probing `NAME()`: `NAME` is a string a contract
 * chooses, so a copycat answers it, while the id is what a gate actually asks
 * for.
 */
export const DRAFTS_ROLE_ID: Hex = '0xefb74036';

/** The role an author Safe's drafts module carries. */
export type ModuleRole = 'drafts';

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
 * Safe's enabled list.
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
   * drafts state: a records failure never changes `state`.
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
  /** absorb pages this run sent (0 when there was no old drafts log). */
  pages: number;
  /** the drafts module the Safe had enabled before this run; now disabled. */
  oldDrafts: `0x${string}` | null;
}

/** What a Safe has enabled, in the Safe's own list order. */
export interface EnabledAuthorModules {
  /** every enabled module, in list order (the order `getModulesPaginated` answers). */
  modules: Address[];
  /**
   * every enabled module answering each role, in list order. A migration reads
   * this to find the previous generation: the last of a role is the live module,
   * and an earlier one of the same role is a module left behind. `drafts` below
   * is its last element.
   */
  byRole: { drafts: Address[] };
  /** the last enabled module answering the drafts role, or null. */
  drafts: Address | null;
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

export interface ModuleReadOptions {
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
 * Read-only: the factory index for the drafts role. No writes, no bundler —
 * this is the call `s2s author address` and any status command can make.
 *
 * The index answers "what should be created", not "what the Safe enabled": only
 * `readEnabledAuthorModules` answers that.
 */
export async function readAuthorContracts(
  opts: ReadAuthorContractsOptions,
): Promise<AuthorContracts> {
  const draftsList = await clientFor(opts.rpcUrl).readContract({
    address: opts.factory,
    abi: AuthorFactory,
    functionName: 'getDraftsModulesForSafe',
    args: [opts.safe],
  });

  return { factory: opts.factory, drafts: newest(draftsList) };
}

/**
 * Whether a failed read means "this address is not the contract we hoped", as
 * opposed to "the network failed".
 *
 * A revert, or empty return data from an address with no matching function, is
 * an answer: the address does not expose `safe()` / the interface id. A
 * transport or node failure is NOT an answer, and must propagate.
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
 * bytecode (`type(IDraftsModule).interfaceId`), so it cannot drift from the
 * contract, and it is the exact question a gate asks. A `NAME()` probe answers
 * whatever string a contract chooses to print, which a copycat can print too.
 */
export async function readModuleRole(opts: AddressReadOptions): Promise<ModuleRole | null> {
  try {
    const drafts = await clientFor(opts.rpcUrl).readContract({
      address: opts.address,
      abi: SUPPORTS_INTERFACE_ABI,
      functionName: 'supportsInterface',
      args: [DRAFTS_ROLE_ID],
    });
    return drafts ? 'drafts' : null;
  } catch (err) {
    if (answersForeign(err)) return null;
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

  const byRole: { drafts: Address[] } = { drafts: [] };
  for (const module of modules) {
    const role = await readModuleRole({ address: module, rpcUrl: opts.rpcUrl });
    // The last of a role wins: an append-only module list puts a replacement
    // after the one it replaces, so the newest enabled module is the live one.
    if (role === 'drafts') byRole.drafts.push(module);
  }

  return {
    modules,
    byRole,
    drafts: byRole.drafts[byRole.drafts.length - 1] ?? null,
  };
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

/**
 * The address the factory predicts for a Safe's drafts module (CREATE2, so it is
 * known before it is deployed). Zero means this factory has no prediction — an
 * older deployment — and a migration has nothing to aim at.
 */
export async function readPredictedModules(opts: ReadAuthorContractsOptions): Promise<{
  drafts: Address | null;
}> {
  const drafts = await clientFor(opts.rpcUrl).readContract({
    address: opts.factory,
    abi: AuthorFactory,
    functionName: 'draftsModuleAddress',
    args: [opts.safe],
  });

  return {
    drafts: drafts === ZERO_ADDRESS ? null : getAddress(drafts.toLowerCase()),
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
 * The Safe's owners and threshold.
 */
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

// ===========================================================================
// The seam
// ===========================================================================

/**
 * The calls the install and the migration make to the outside world, as one
 * injectable object. The tests replace all of them; production uses
 * `defaultSeam`.
 *
 * This is the smallest seam that reaches every branch (four states, the
 * multisig path, the absorb pages): the reads, the Safe deployment and the
 * runner are the only calls that leave the process, so faking them fakes the
 * decision logic without a chain or a bundler.
 */
export interface AuthorContractsSeam extends RecordsSeam {
  readContracts(opts: ReadAuthorContractsOptions): Promise<AuthorContracts>;
  /** What the Safe has enabled, classified by ERC-165 role. */
  readEnabled(opts: ReadSafeOptions): Promise<EnabledAuthorModules>;
  readOwners(opts: ReadSafeOptions): Promise<SafeOwners>;
  /** `draftsModuleAddress(safe)`. */
  readPredicted(opts: ReadAuthorContractsOptions): Promise<{ drafts: Address | null }>;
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
  readOwners: readSafeOwners,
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
 * Deploys the Safe first if needed. Never throws for a missing bundler or a
 * multisig Safe — it reports (see `InstallState`), because the caller has
 * already filed a key.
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
    ...(current ?? {}),
  });

  // No bundler: nothing can be sent. Still read what the Safe carries — a read
  // is a plain RPC call and the caller deserves to know what is already there.
  if (!bundlerEndpoints(config, base.id)) {
    let current: AuthorContracts = empty();
    try {
      const index = await seam.readContracts({ factory, safe, rpcUrl });
      current = { factory, drafts: index.drafts };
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
    // 1. The enabled list is the one a gate reads, so an enabled drafts module
    //    is the module this install reports. The index is only the fallback.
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
          state: 'pending-safe',
          txs,
          ...recordsNotReached(),
          note: 'the drafts module transaction did not change the factory index — it may have reverted; run again',
        };
      }
    }

    // 2. The install is the drafts module being enabled: that is what makes the
    //    author discoverable to a gate.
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
     * 3. the records module. Planned before the exits below, so a Safe that is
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
      log: (message: string) => {
        out.log(message);
      },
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
     * records step: it runs last, so an enable failure leaves it unwritten.
     * Null when there was nothing to write in the first place.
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
        records,
        ...(recordsNote ? { recordsNote } : {}),
        state: 'already',
        txs,
      };
    }

    // The ownership read failed and the drafts module is not enabled: nothing
    // below can be decided (send or propose), so stop here and say why.
    if (sole === null || owners === null) {
      return {
        ...current,
        // Report what the Safe carries, not a newer forgeable index entry.
        drafts: enabled.drafts ?? current.drafts,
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
    // calls (create, enable), in that order.
    if (!sole) {
      const calls: SafeCall[] = [];
      if (needsDraftsEnable) calls.push(enableModuleSafeTx(safe, draftsModule));
      if (recordsPlan.calls) calls.push(...recordsPlan.calls);
      const proposal: InstallResult = {
        ...current,
        // Report what the Safe carries, not a newer forgeable index entry.
        drafts: enabled.drafts ?? current.drafts,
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
      records,
      ...(recordsNote ? { recordsNote } : {}),
      state: 'installed',
      txs,
    };
  } catch (err) {
    // A bundler that refused, an encode error, a dead RPC mid-run: report the
    // state reached so far. With no re-read there is no proof of an install.
    const stoppedNote =
      recordsNote ??
      (records === null
        ? 'the records module was not installed: the run stopped before the records factory could be read'
        : 'the records module was not confirmed: the run stopped before the records step finished');
    return {
      factory,
      drafts: index.drafts,
      state: txs.length > 0 ? 'pending-safe' : 'skipped',
      txs,
      records,
      ...(stoppedNote ? { recordsNote: stoppedNote } : {}),
      note: `installing the author contracts stopped: ${describeError(err)}`,
    };
  }
}

// ===========================================================================
// Migration — a new drafts generation on the same Safe
// ===========================================================================

/**
 * Move an author Safe onto the drafts module a newer factory version predicts,
 * without changing its address.
 *
 * The steps, in order:
 *
 *   1. Resolve the predicted drafts address from the factory
 *      (`draftsModuleAddress(safe)`) and create it when it has no code yet.
 *   2. Absorb the old drafts log into the new drafts module, in pages of
 *      `ABSORB_PAGE_SIZE`: `absorb` is `onlySafe`, so every page is a userOp.
 *   3. `enableModule` for the new drafts module.
 *   4. Disable the old drafts module. It stays on chain, abandoned: nothing is
 *      upgraded, nothing is deleted, and its log remains readable by address.
 *
 * A second run is a no-op: the new module is enabled and the old one is gone
 * from the list.
 */
export async function migrateAuthorContracts(
  opts: InstallAuthorContractsOptions,
  seam: AuthorContractsSeam = defaultAuthorContractsSeam,
): Promise<MigrateResult> {
  const { config, safe, rpcUrl, privateKey, out } = opts;
  const factory = authorContractsFactory(config);
  const eoa = privateKeyToAccount(privateKey).address;

  const nothing = (current?: Partial<AuthorContracts>): MigrateResult => ({
    factory,
    drafts: null,
    ...(current ?? {}),
    state: 'skipped',
    txs: [],
    pages: 0,
    oldDrafts: null,
  });

  if (!bundlerEndpoints(config, base.id)) {
    return { ...nothing(), note: BUNDLER_NOTE };
  }

  let predicted: { drafts: Address | null };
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

  if (predicted.drafts === null) {
    return {
      ...nothing({ drafts: enabled.drafts }),
      state: 'pending-safe',
      note: `the factory ${factory} predicts no module address for ${safe} — it predates CREATE2 prediction; run \`s2s author init\` against a current factory`,
    };
  }

  const newDrafts: Address = predicted.drafts;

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
    // Create the predicted drafts module when it has no code. The read-back is
    // the code itself: a create is permissionless and CREATE2, so the address is
    // known before the transaction and unchanged by it.
    if (!(await seam.readHasCode({ address: newDrafts, rpcUrl }))) {
      out.log(`creating createDraftsModule for ${safe}…`);
      await send(factory, JSON.stringify(AuthorFactory), 'createDraftsModule', [safe]);
      if (!(await seam.readHasCode({ address: newDrafts, rpcUrl }))) {
        return {
          ...nothing({ drafts: enabled.drafts }),
          state: 'pending-safe',
          txs,
          note: `the createDraftsModule transaction did not deploy ${newDrafts} — it may have reverted; run again`,
        };
      }
    }

    const enabledHas = (module: Address) => includesAddress(enabled.modules, module);
    const toEnable: Address[] = [];
    if (!enabledHas(newDrafts)) toEnable.push(newDrafts);

    // Every enabled module that answers the drafts role and is not the predicted
    // one is a previous generation: disabled below, never reused, never
    // upgraded.
    const staleDrafts = enabled.byRole.drafts.filter((module) => !sameAddress(module, newDrafts));
    const replacements = [...staleDrafts];
    // The absorb source: the newest old drafts module, and only on the first
    // run — a repeat must not copy the log twice. The new drafts module holding
    // no drafts yet marks that run, even if it was enabled out of band.
    const firstDraftsRun = (await seam.readDraftsCount({ module: newDrafts, rpcUrl })) === 0n;
    const absorbFrom = firstDraftsRun ? (staleDrafts[staleDrafts.length - 1] ?? null) : null;

    if (toEnable.length === 0 && replacements.length === 0) {
      return {
        factory,
        drafts: enabled.drafts,
        state: 'already',
        txs: [],
        pages: 0,
        oldDrafts: null,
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
      // Nothing downstream is permissionless: absorb, enable and disable are all
      // Safe self-calls. Hand the owners the whole sequence.
      const calls: SafeCall[] = [];
      if (absorbFrom !== null) {
        for (const page of pages)
          calls.push(absorbSafeTx(newDrafts, absorbFrom, page.offset, page.limit));
      }
      for (const module of toEnable) calls.push(enableModuleSafeTx(safe, module));
      for (const pair of disablePairs(enabled.modules, replacements)) {
        calls.push(disableModuleSafeTx(safe, pair.prev, pair.module));
      }
      const proposal: MigrateResult = {
        ...nothing({ drafts: enabled.drafts }),
        state: 'pending-safe',
        txs,
        pages: 0,
        oldDrafts: absorbFrom,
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
          ...nothing({ drafts: enabled.drafts }),
          state: 'pending-safe',
          txs,
          pages: sentPages,
          oldDrafts: absorbFrom,
          note: `the absorb pages did not reach ${newDrafts} (its count is still 0) — they may have reverted; run again`,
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
          ...nothing({ drafts: enabled.drafts }),
          state: 'pending-safe',
          txs,
          pages: sentPages,
          oldDrafts: absorbFrom,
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
          ...nothing({ drafts: enabled.drafts }),
          state: 'pending-safe',
          txs,
          pages: sentPages,
          oldDrafts: absorbFrom,
          note: `the disableModule transaction did not disable ${target} on the Safe — it may have reverted; run again`,
        };
      }
    }

    const finalEnabled = await seam.readEnabled({ safe, rpcUrl });
    return {
      factory,
      drafts: finalEnabled.drafts,
      state: 'installed',
      txs,
      pages: sentPages,
      oldDrafts: absorbFrom,
    };
  } catch (err) {
    return {
      ...nothing({ drafts: enabled.drafts }),
      state: txs.length > 0 ? 'pending-safe' : 'skipped',
      txs,
      note: `migrating the author contracts stopped: ${describeError(err)}`,
    };
  }
}
