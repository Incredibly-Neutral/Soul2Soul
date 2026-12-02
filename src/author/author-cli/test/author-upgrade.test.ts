// ============================================================================
// `s2s author upgrade` against a fake chain.
//
// No network and no Safe: the seam answers the enabled-module list, the EIP-1967
// slot, the factory's three targets, the records module's approval and the
// owners, and records every call the command would send. What is under test is
// the decision — which proxies move, in what order, what is skipped, and what a
// dry run or a multisig does instead of sending.
// ============================================================================

import type { Address } from 'viem';
import { decodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import {
  ERC1967_IMPLEMENTATION_SLOT,
  UPGRADE_ABI,
  upgradeAuthorModules,
  type AuthorUpgradeSeam,
  type UpgradeTargets,
} from '../src/core/author-upgrade';
import type { EnabledAuthorModules } from '../src/core/author-contracts';
import type { CliOut } from '../src/lib/out';
import type { CliConfig } from '../src/core/config';

const FACTORY = '0xC70eEA1E873DDa4D260f080e3b1698fBC8BD9f2E' as Address;
const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;
const OTHER = '0x1111111111111111111111111111111111111111' as Address;
const DRAFTS = '0x0000000000000000000000000000000000000a01' as Address;
const HISTORY = '0x0000000000000000000000000000000000000a02' as Address;
const RECORDS = '0x0000000000000000000000000000000000000a03' as Address;
const OLD_DRAFTS = '0x0000000000000000000000000000000000000a11' as Address;
const NEW_DRAFTS = '0x0000000000000000000000000000000000000a12' as Address;
const OLD_HISTORY = '0x0000000000000000000000000000000000000a13' as Address;
const NEW_HISTORY = '0x0000000000000000000000000000000000000a14' as Address;
const OLD_RECORDS = '0x0000000000000000000000000000000000000a15' as Address;
const NEW_RECORDS = '0x0000000000000000000000000000000000000a16' as Address;
const PRIVATE_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as `0x${string}`;
const EOA = privateKeyToAccount(PRIVATE_KEY).address;
const RPC = 'http://127.0.0.1:8545';

const quietOut: CliOut = {
  json: false,
  log: () => undefined,
  warn: () => undefined,
  result: () => undefined,
};

const CONFIG = { contracts: { authorFactory: FACTORY } } as unknown as CliConfig;

interface Call {
  to: Address;
  functionName: string;
  args: unknown[];
}

interface FakeOptions {
  drafts?: Address;
  ownerHistory?: Address;
  records?: Address | null;
  implementations?: Record<string, Address | null>;
  targets?: UpgradeTargets;
  code?: Address[];
  recordsApproved?: boolean;
  /** The factory records a module for the Safe but the Safe's list does not carry it. */
  recordsEnabled?: boolean;
  /** The owner-history module exists but is not on the Safe's enabled list. */
  omitHistory?: boolean;
  owners?: Address[];
  threshold?: number;
  /** A sent upgrade whose slot does not move. */
  ignoreUpgrade?: boolean;
}

function fakeChain(options: FakeOptions = {}) {
  const drafts = options.drafts ?? DRAFTS;
  const ownerHistory = options.ownerHistory ?? HISTORY;
  const records = options.records === undefined ? RECORDS : options.records;
  const targets: UpgradeTargets = options.targets ?? {
    drafts: drafts,
    ownerHistory: ownerHistory,
    records: records,
  };
  const implementations = new Map<string, Address | null>(
    Object.entries(options.implementations ?? {}).map(([address, implementation]) => [
      address.toLowerCase(),
      implementation,
    ]),
  );
  const enabled: Address[] = [
    drafts,
    ...(options.omitHistory === true ? [] : [ownerHistory]),
    ...(records === null || options.recordsEnabled === false ? [] : [records]),
  ];
  const enabledModules: EnabledAuthorModules = {
    modules: enabled,
    byRole: {
      drafts: [drafts],
      ownerHistory: options.omitHistory === true ? [] : [ownerHistory],
    },
    drafts,
    ownerHistory: options.omitHistory === true ? null : ownerHistory,
  };
  const code = new Set<string>(
    options.code ??
      [targets.drafts, targets.ownerHistory, targets.records]
        .filter((entry): entry is Address => entry !== null)
        .map((entry) => entry.toLowerCase()),
  );
  const calls: Call[] = [];
  let opened = 0;

  const seam: AuthorUpgradeSeam = {
    readEnabled: () => Promise.resolve(enabledModules),
    readImplementation: ({ address }) =>
      Promise.resolve(implementations.get(address.toLowerCase()) ?? null),
    readTargets: () => Promise.resolve(targets),
    readRecordsModule: () => Promise.resolve(records),
    readRecordsApproval: () => Promise.resolve(options.recordsApproved ?? true),
    readOwners: () =>
      Promise.resolve({
        owners: options.owners ?? [EOA],
        threshold: options.threshold ?? 1,
      }),
    readHasCode: ({ address }) => Promise.resolve(code.has(address.toLowerCase())),
    openRunner: () => {
      opened += 1;
      return Promise.resolve({
        genericTx: (
          to: string,
          _abi: string,
          functionName: string,
          args: unknown[],
        ): Promise<string> => {
          calls.push({ to: to as Address, functionName, args });
          if (functionName === 'upgradeTo' && options.ignoreUpgrade !== true) {
            implementations.set(to.toLowerCase(), args[0] as Address);
          }
          return Promise.resolve(`0x${String(calls.length).padStart(64, '0')}`);
        },
      });
    },
  };

  return { seam, calls, implementations, opened: () => opened };
}

function upgradeArgs(overrides: Record<string, unknown> = {}) {
  return {
    config: CONFIG,
    safe: SAFE,
    rpcUrl: RPC,
    privateKey: PRIVATE_KEY,
    out: quietOut,
    ...overrides,
  };
}

describe('upgradeAuthorModules', () => {
  it('sends nothing when every enabled module already runs the factory target', async () => {
    const { seam, calls } = fakeChain({
      implementations: {
        [DRAFTS]: DRAFTS,
        [HISTORY]: HISTORY,
        [RECORDS]: RECORDS,
      },
    });

    const result = await upgradeAuthorModules(upgradeArgs(), seam);

    expect(result.modules.map((module) => module.state)).toEqual(['current', 'current', 'current']);
    expect(result.txs).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('upgrades a stale module and proves it from the implementation slot', async () => {
    const { seam, calls, implementations } = fakeChain({
      implementations: {
        [DRAFTS]: OLD_DRAFTS,
        [HISTORY]: HISTORY,
        [RECORDS]: RECORDS,
      },
      targets: { drafts: NEW_DRAFTS, ownerHistory: HISTORY, records: RECORDS },
    });

    const result = await upgradeAuthorModules(upgradeArgs(), seam);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      to: DRAFTS,
      functionName: 'upgradeTo',
      args: [NEW_DRAFTS],
    });
    expect(result.modules[0]).toMatchObject({
      kind: 'drafts',
      address: DRAFTS,
      from: OLD_DRAFTS,
      to: NEW_DRAFTS,
      state: 'upgraded',
    });
    expect(result.txs).toHaveLength(1);
    expect(implementations.get(DRAFTS.toLowerCase())).toBe(NEW_DRAFTS);
  });

  it('sends the modules in the order drafts, owner history, records', async () => {
    const { seam, calls } = fakeChain({
      implementations: {
        [DRAFTS]: OLD_DRAFTS,
        [HISTORY]: OLD_HISTORY,
        [RECORDS]: OLD_RECORDS,
      },
      targets: { drafts: NEW_DRAFTS, ownerHistory: NEW_HISTORY, records: NEW_RECORDS },
    });

    const result = await upgradeAuthorModules(upgradeArgs(), seam);

    expect(calls.map((call) => call.to)).toEqual([DRAFTS, HISTORY, RECORDS]);
    expect(result.modules.map((module) => module.state)).toEqual([
      'upgraded',
      'upgraded',
      'upgraded',
    ]);
  });

  it('proposes the ordered calls on a multisig and sends nothing', async () => {
    const { seam, calls } = fakeChain({
      implementations: {
        [DRAFTS]: OLD_DRAFTS,
        [HISTORY]: HISTORY,
        [RECORDS]: RECORDS,
      },
      targets: { drafts: NEW_DRAFTS, ownerHistory: HISTORY, records: RECORDS },
      owners: [EOA, OTHER],
      threshold: 2,
    });

    const result = await upgradeAuthorModules(upgradeArgs(), seam);

    expect(calls).toEqual([]);
    expect(result.modules[0]?.state).toBe('pending-safe');
    expect(result.safeTxs).toHaveLength(1);
    const call = result.safeTxs?.[0];
    expect(call?.to).toBe(DRAFTS);
    if (!call) throw new Error('expected a pending call');
    const decoded = decodeFunctionData({ abi: UPGRADE_ABI, data: call.data });
    expect(decoded.functionName).toBe('upgradeTo');
    expect(decoded.args[0].toLowerCase()).toBe(NEW_DRAFTS.toLowerCase());
  });

  it('skips a records module the factory records but the Safe has not enabled', async () => {
    const { seam, calls, implementations } = fakeChain({
      recordsEnabled: false,
      implementations: {
        [DRAFTS]: DRAFTS,
        [HISTORY]: HISTORY,
        [RECORDS]: OLD_RECORDS,
      },
      targets: { drafts: DRAFTS, ownerHistory: HISTORY, records: NEW_RECORDS },
    });

    const result = await upgradeAuthorModules(upgradeArgs(), seam);

    expect(result.modules.map((module) => module.kind)).toEqual(['drafts', 'owner-history']);
    expect(result.modules.find((module) => module.kind === 'records')).toBeUndefined();
    expect(calls).toEqual([]);
    expect(result.txs).toEqual([]);
    expect(implementations.get(RECORDS.toLowerCase())).toBe(OLD_RECORDS);
  });

  it('skips records when its own factory has not approved the target', async () => {
    const { seam, calls } = fakeChain({
      implementations: {
        [DRAFTS]: DRAFTS,
        [HISTORY]: HISTORY,
        [RECORDS]: OLD_RECORDS,
      },
      targets: { drafts: DRAFTS, ownerHistory: HISTORY, records: NEW_RECORDS },
      recordsApproved: false,
    });

    const result = await upgradeAuthorModules(upgradeArgs(), seam);

    expect(calls).toEqual([]);
    expect(result.modules[2]?.state).toBe('skipped');
    expect(result.modules[2]?.note).toContain('has not approved');
  });

  it('plans a dry run and sends nothing', async () => {
    const { seam, calls } = fakeChain({
      implementations: {
        [DRAFTS]: OLD_DRAFTS,
        [HISTORY]: HISTORY,
        [RECORDS]: RECORDS,
      },
      targets: { drafts: NEW_DRAFTS, ownerHistory: HISTORY, records: RECORDS },
    });

    const result = await upgradeAuthorModules(upgradeArgs({ dryRun: true }), seam);

    expect(calls).toEqual([]);
    expect(result.txs).toEqual([]);
    expect(result.modules[0]).toMatchObject({
      from: OLD_DRAFTS,
      to: NEW_DRAFTS,
      state: 'dry-run',
    });
  });

  it('throws when the slot did not move after the send', async () => {
    const { seam } = fakeChain({
      implementations: {
        [DRAFTS]: OLD_DRAFTS,
        [HISTORY]: HISTORY,
        [RECORDS]: RECORDS,
      },
      targets: { drafts: NEW_DRAFTS, ownerHistory: HISTORY, records: RECORDS },
      ignoreUpgrade: true,
    });

    await expect(upgradeAuthorModules(upgradeArgs(), seam)).rejects.toThrow(
      /drafts module .* still reports implementation/,
    );
  });

  it('refuses a module named with --module that the Safe has not enabled', async () => {
    const { seam } = fakeChain({
      implementations: { [DRAFTS]: DRAFTS, [RECORDS]: RECORDS },
      omitHistory: true,
      targets: { drafts: DRAFTS, ownerHistory: HISTORY, records: RECORDS },
    });

    await expect(
      upgradeAuthorModules(upgradeArgs({ module: 'owner-history' }), seam),
    ).rejects.toThrow(/owner-history module is not enabled/);
  });

  it('refuses to upgrade to a factory target that has no code', async () => {
    const { seam } = fakeChain({
      implementations: {
        [DRAFTS]: OLD_DRAFTS,
        [HISTORY]: HISTORY,
        [RECORDS]: RECORDS,
      },
      targets: { drafts: NEW_DRAFTS, ownerHistory: HISTORY, records: RECORDS },
      code: [HISTORY, RECORDS],
    });

    await expect(upgradeAuthorModules(upgradeArgs(), seam)).rejects.toThrow(
      /drafts implementation .* has no code/,
    );
  });

  it('pins the implementation slot the read uses', () => {
    expect(ERC1967_IMPLEMENTATION_SLOT).toBe(
      '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
    );
  });

  it('does not open a runner on a dry run or a pending multisig', async () => {
    const dry = fakeChain({
      implementations: { [DRAFTS]: OLD_DRAFTS, [HISTORY]: HISTORY, [RECORDS]: RECORDS },
      targets: { drafts: NEW_DRAFTS, ownerHistory: HISTORY, records: RECORDS },
    });
    await upgradeAuthorModules(upgradeArgs({ dryRun: true }), dry.seam);
    expect(dry.opened()).toBe(0);

    const multisig = fakeChain({
      implementations: { [DRAFTS]: OLD_DRAFTS, [HISTORY]: HISTORY, [RECORDS]: RECORDS },
      targets: { drafts: NEW_DRAFTS, ownerHistory: HISTORY, records: RECORDS },
      owners: [EOA, OTHER],
      threshold: 2,
    });
    await upgradeAuthorModules(upgradeArgs(), multisig.seam);
    expect(multisig.opened()).toBe(0);
  });
});
