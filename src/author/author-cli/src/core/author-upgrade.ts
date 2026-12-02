// ============================================================================
// Upgrading the modules installed on an author Safe.
//
// The author factory names one implementation per role: `draftsImplementation()`,
// `ownerHistoryImplementation()` and `recordsImplementation()`. A Safe keeps the
// proxies it already enabled, so moving to a newer implementation is a Safe
// self-call on each proxy, never a new install. This file plans that move and
// carries it out:
//
//   1. discover what the Safe carries: the enabled-module list, classified by
//      ERC-165 role, plus the records module the factory records for the Safe,
//      admitted only when that list carries it;
//   2. read each proxy's current implementation from the EIP-1967 slot
//      (`0x360894…2bbc`) and compare it with the factory's target;
//   3. for each module that differs, send `upgradeTo(target)` from the Safe, in
//      the order drafts, owner history, records;
//   4. re-read the slot after each send. A transaction hash is not proof of an
//      upgrade; a slot that did not move is a failure naming the module.
//
// The records module is the one role whose target needs a second gate. Its own
// `FACTORY()` and the factory's `isApproved(moduleKind, target)` are read first,
// because `_authorizeUpgrade` reverts for an implementation the factory has not
// approved. An unapproved target is skipped with a note and nothing is sent.
//
// A multisig Safe cannot take a self-call from one key, so the same calls are
// returned as `safeTxs` in the same order and nothing is sent. `--dry-run` is the
// same plan without a write. A module the Safe has not enabled is not upgraded:
// with `--module` naming one, the run refuses rather than inventing an install.
// ============================================================================

import { base } from 'viem/chains';
import {
  createPublicClient,
  encodeFunctionData,
  getAddress,
  http,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { AuthorFactory } from '@s2s/author-contracts';
import { S2SRecordsModuleV0_1 } from '@s2s/publication-contracts';

import type { SafeRunnerHandle } from '../adapters/tx-runner';
import { CliError, describeError } from '../lib/errors';
import type { CliOut } from '../lib/out';
import {
  addressFromWord,
  authorContractsFactory,
  readEnabledAuthorModules,
  readHasCode,
  solelyOwned,
  type EnabledAuthorModules,
  type SafeCall,
  type SafeOwners,
} from './author-contracts';
import { readRecordsModule } from './author-records';
import { createAuthorSafeRunner } from './author-safe';
import type { CliConfig } from './config';

/** `keccak256("eip1967.proxy.implementation") - 1`, where every UUPS proxy keeps its implementation. */
export const ERC1967_IMPLEMENTATION_SLOT: Hex =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

/** A role the factory names an implementation for and this command can move. */
export type UpgradeModuleKind = 'drafts' | 'owner-history' | 'records';

/** The order the Safe calls are sent, and the order the report lists them. */
export const UPGRADE_ORDER: readonly UpgradeModuleKind[] = ['drafts', 'owner-history', 'records'];

/**
 * `current`    the slot already names the factory's target;
 * `upgraded`   the call was sent and the slot was re-read as the target;
 * `pending-safe` the Safe needs owner signatures; the call is in `safeTxs`;
 * `dry-run`    the call would be sent, and nothing was;
 * `skipped`    the records factory has not approved the target, so the call would revert.
 */
export type UpgradeModuleState = 'current' | 'skipped' | 'upgraded' | 'pending-safe' | 'dry-run';

/** One module's verdict, with the addresses either side of the move. */
export interface UpgradedModule {
  kind: UpgradeModuleKind;
  address: Address;
  from: Address | null;
  to: Address;
  state: UpgradeModuleState;
  note?: string;
}

export interface UpgradeResult {
  safe: Address;
  factory: Address;
  modules: UpgradedModule[];
  txs: string[];
  /** When the Safe needs owner signatures: the calls to propose, in send order. */
  safeTxs?: SafeCall[];
}

/** The factory's current implementation per role; null for the zero address. */
export interface UpgradeTargets {
  drafts: Address | null;
  ownerHistory: Address | null;
  records: Address | null;
}

/**
 * `upgradeTo(address)` — the one call this command sends.
 *
 * Not `upgradeToAndCall(target, 0x)`: OZ 4.9.6 forces the delegatecall on that
 * path (`forceCall = true`), and these implementations have no fallback, so the
 * empty-calldata variant reverts. `upgradeTo` is the empty upgrade.
 */
const UPGRADE_ABI = parseAbi(['function upgradeTo(address newImplementation) payable']);

function clientFor(rpcUrl: string) {
  return createPublicClient({ chain: base, transport: http(rpcUrl) });
}

/** Address equality, checksum-insensitively. */
function sameAddress(a: Address | null, b: Address): boolean {
  return a !== null && a.toLowerCase() === b.toLowerCase();
}

function includesAddress(list: readonly Address[], address: Address): boolean {
  return list.some((entry) => entry.toLowerCase() === address.toLowerCase());
}

function asAnswer(value: Address): Address | null {
  return value === '0x0000000000000000000000000000000000000000'
    ? null
    : getAddress(value.toLowerCase());
}

// ===========================================================================
// The reads
// ===========================================================================

/** The implementation in a proxy's EIP-1967 slot, or null when the slot is empty. */
export async function readProxyImplementation(opts: {
  address: Address;
  rpcUrl: string;
}): Promise<Address | null> {
  const word = await clientFor(opts.rpcUrl).getStorageAt({
    address: opts.address,
    slot: ERC1967_IMPLEMENTATION_SLOT,
  });
  return addressFromWord(word);
}

/** The factory's current implementation for each role; zero is reported as null. */
export async function readUpgradeTargets(opts: {
  factory: Address;
  rpcUrl: string;
}): Promise<UpgradeTargets> {
  const client = clientFor(opts.rpcUrl);
  const [drafts, ownerHistory, records] = await Promise.all([
    client.readContract({
      address: opts.factory,
      abi: AuthorFactory,
      functionName: 'draftsImplementation',
    }),
    client.readContract({
      address: opts.factory,
      abi: AuthorFactory,
      functionName: 'ownerHistoryImplementation',
    }),
    client.readContract({
      address: opts.factory,
      abi: AuthorFactory,
      functionName: 'recordsImplementation',
    }),
  ]);

  return {
    drafts: asAnswer(drafts),
    ownerHistory: asAnswer(ownerHistory),
    records: asAnswer(records),
  };
}

/**
 * Whether the records module's own factory approves `target` for its kind.
 *
 * The factory address is read from the module (`FACTORY()`), not from the CLI's
 * config: `_authorizeUpgrade` asks that factory, and a module created under an
 * older factory would revert against the config's one.
 */
export async function readRecordsApproval(opts: {
  module: Address;
  target: Address;
  rpcUrl: string;
}): Promise<boolean> {
  const client = clientFor(opts.rpcUrl);
  const [factory, kind] = await Promise.all([
    client.readContract({
      address: opts.module,
      abi: S2SRecordsModuleV0_1,
      functionName: 'FACTORY',
    }),
    client.readContract({
      address: opts.module,
      abi: S2SRecordsModuleV0_1,
      functionName: 'moduleKind',
    }),
  ]);

  return await client.readContract({
    address: factory,
    abi: AuthorFactory,
    functionName: 'isApproved',
    args: [kind, opts.target],
  });
}

// ===========================================================================
// The seam
// ===========================================================================

/**
 * The reads and the one write this command makes. Tests replace all of them;
 * production uses `defaultUpgradeSeam`.
 */
export interface AuthorUpgradeSeam {
  readEnabled(opts: { safe: Address; rpcUrl: string }): Promise<EnabledAuthorModules>;
  readImplementation(opts: { address: Address; rpcUrl: string }): Promise<Address | null>;
  readTargets(opts: { factory: Address; rpcUrl: string }): Promise<UpgradeTargets>;
  /** `recordsModule(safe)` — the factory's recorded module, null for zero. */
  readRecordsModule(opts: {
    factory: Address;
    safe: Address;
    rpcUrl: string;
  }): Promise<Address | null>;
  readRecordsApproval(opts: { module: Address; target: Address; rpcUrl: string }): Promise<boolean>;
  readOwners(opts: { safe: Address; rpcUrl: string }): Promise<SafeOwners>;
  readHasCode(opts: { address: Address; rpcUrl: string }): Promise<boolean>;
  openRunner(opts: {
    config: CliConfig;
    privateKey: Hex;
    rpcUrl: string;
    safe: Address;
  }): Promise<Pick<SafeRunnerHandle, 'genericTx'>>;
}

const safeOwnersAbi = parseAbi([
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
]);

export const defaultUpgradeSeam: AuthorUpgradeSeam = {
  readEnabled: readEnabledAuthorModules,
  readImplementation: readProxyImplementation,
  readTargets: readUpgradeTargets,
  readRecordsModule,
  readRecordsApproval,
  readOwners: async (opts) => {
    const client = clientFor(opts.rpcUrl);
    const [owners, threshold] = (await Promise.all([
      client.readContract({ address: opts.safe, abi: safeOwnersAbi, functionName: 'getOwners' }),
      client.readContract({
        address: opts.safe,
        abi: safeOwnersAbi,
        functionName: 'getThreshold',
      }),
    ])) as [Address[], bigint];
    return {
      owners: owners.map((owner) => getAddress(owner.toLowerCase())),
      threshold: Number(threshold),
    };
  },
  readHasCode,
  openRunner: async (opts) => {
    const eoa = privateKeyToAccount(opts.privateKey).address;
    const runner = await createAuthorSafeRunner({
      config: opts.config,
      privateKey: opts.privateKey,
      eoa,
      rpcUrl: opts.rpcUrl,
      requireBundler: false,
    });
    await runner.connectToExistingSafe(opts.safe);
    return runner;
  },
};

// ===========================================================================
// The upgrade
// ===========================================================================

export interface UpgradeAuthorModulesOptions {
  config: CliConfig;
  safe: Address;
  rpcUrl: string;
  privateKey: Hex;
  out: CliOut;
  dryRun?: boolean;
  /** Restrict the run to one role; the module must be enabled on the Safe. */
  module?: UpgradeModuleKind;
}

/** `upgradeTo(target)` as the Safe's own call on one proxy. */
function upgradeCall(module: Address, target: Address): SafeCall {
  return {
    to: module,
    data: encodeFunctionData({
      abi: UPGRADE_ABI,
      functionName: 'upgradeTo',
      args: [target],
    }),
  };
}

/**
 * Move each enabled author module on `safe` to the factory's current
 * implementation. Returns the verdict per module and the hashes of what was
 * sent; throws `CliError` for a module it may not upgrade and for a slot that
 * did not move after its send.
 */
export async function upgradeAuthorModules(
  opts: UpgradeAuthorModulesOptions,
  seam: AuthorUpgradeSeam = defaultUpgradeSeam,
): Promise<UpgradeResult> {
  const { config, safe, rpcUrl, privateKey, out } = opts;
  const factory = authorContractsFactory(config);
  const eoa = privateKeyToAccount(privateKey).address;

  const enabled = await seam.readEnabled({ safe, rpcUrl });
  const targets = await seam.readTargets({ factory, rpcUrl });

  // Records is the one role not discovered by an ERC-165 probe: the factory
  // records its module per Safe, and the enabled list is the proof it is on the
  // Safe. A module the factory names but the Safe has not enabled is not
  // upgraded.
  const recordsModule =
    opts.module === undefined || opts.module === 'records'
      ? await seam.readRecordsModule({ factory, safe, rpcUrl })
      : null;

  const discovered: { kind: UpgradeModuleKind; address: Address | null }[] = [
    { kind: 'drafts', address: enabled.drafts },
    { kind: 'owner-history', address: enabled.ownerHistory },
    {
      kind: 'records',
      address:
        recordsModule !== null && includesAddress(enabled.modules, recordsModule)
          ? recordsModule
          : null,
    },
  ];

  let selected = discovered.filter(
    (entry): entry is { kind: UpgradeModuleKind; address: Address } => entry.address !== null,
  );
  if (opts.module !== undefined) {
    const requested = selected.find((entry) => entry.kind === opts.module);
    if (requested === undefined) {
      throw new CliError(
        `the ${opts.module} module is not enabled on the Safe ${safe} — this command upgrades only what the Safe carries`,
        1,
        'module_not_enabled',
      );
    }
    selected = [requested];
  }

  const modules: UpgradedModule[] = [];
  const txs: string[] = [];
  const safeTxs: SafeCall[] = [];
  let runner: Pick<SafeRunnerHandle, 'genericTx'> | undefined;
  const getRunner = async (): Promise<Pick<SafeRunnerHandle, 'genericTx'>> => {
    runner ??= await seam.openRunner({ config, privateKey, rpcUrl, safe });
    return runner;
  };

  // Read once, on the first module that still has to move. A run with nothing
  // to do never asks who owns the Safe.
  let sole: boolean | null = null;

  for (const { kind, address } of selected) {
    const from = await seam.readImplementation({ address, rpcUrl });
    const target = targets[kind === 'owner-history' ? 'ownerHistory' : kind];

    if (target !== null && sameAddress(from, target)) {
      modules.push({ kind, address, from, to: target, state: 'current' });
      continue;
    }

    if (target === null) {
      throw new CliError(
        `the factory ${factory} names no ${kind} implementation — refusing to upgrade ${kind} on ${safe}`,
        1,
        'no_target',
      );
    }
    if (!(await seam.readHasCode({ address: target, rpcUrl }))) {
      throw new CliError(
        `the factory ${factory}'s ${kind} implementation ${target} has no code — refusing to upgrade`,
        1,
        'target_without_code',
      );
    }

    if (
      kind === 'records' &&
      !(await seam.readRecordsApproval({ module: address, target, rpcUrl }))
    ) {
      modules.push({
        kind,
        address,
        from,
        to: target,
        state: 'skipped',
        note: `the records module's factory has not approved ${target} for its kind — skipped, nothing sent`,
      });
      continue;
    }

    if (opts.dryRun === true) {
      modules.push({ kind, address, from, to: target, state: 'dry-run' });
      continue;
    }

    sole ??= solelyOwned(await seam.readOwners({ safe, rpcUrl }), eoa);
    if (!sole) {
      modules.push({ kind, address, from, to: target, state: 'pending-safe' });
      safeTxs.push(upgradeCall(address, target));
      continue;
    }

    out.log(`upgrading the ${kind} module ${address} to ${target}…`);
    let hash: string;
    try {
      hash = await (
        await getRunner()
      ).genericTx(address, JSON.stringify(UPGRADE_ABI), 'upgradeTo', [target], false);
    } catch (err) {
      throw new CliError(
        `upgrading the ${kind} module ${address} failed: ${describeError(err)}`,
        1,
        'upgrade_failed',
      );
    }
    txs.push(hash);

    const after = await seam.readImplementation({ address, rpcUrl });
    if (!sameAddress(after, target)) {
      throw new CliError(
        `the ${kind} module ${address} still reports implementation ${after ?? 'empty'} after upgrading to ${target} — the transaction may have reverted`,
        1,
        'upgrade_not_verified',
      );
    }
    modules.push({ kind, address, from, to: target, state: 'upgraded' });
  }

  const result: UpgradeResult = { safe, factory, modules, txs };
  if (safeTxs.length > 0) result.safeTxs = safeTxs;
  return result;
}

/** Exported for the tests that decode a pending proposal. */
export { UPGRADE_ABI };
