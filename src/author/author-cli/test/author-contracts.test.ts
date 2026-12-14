// ============================================================================
// The author contracts install and migration, against a fake chain.
//
// No network, no bundler, no Safe: the seam (`AuthorContractsSeam`) is replaced
// with a mutable fake that answers the factory index, the Safe's enabled-module
// list (classified by ERC-165 role, as a gate sees it), the CREATE2 prediction
// and the drafts log size — and records every userOp the commands send. What is
// under test is the DECISION — which of the four states a Safe is in, and what
// gets sent — not viem's encoding.
//
// The fake mutates its state on every write, so the re-reads the commands do are
// answered the way a chain would answer them: a reverted userOp changes nothing,
// and a write that landed is visible to the next read.
// ============================================================================

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Address } from 'viem';
import { decodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { AuthorFactory } from '@s2s/author-contracts';
import { safeAbi } from '@s2s/soul2soul-shared';
import { afterEach, describe, expect, it } from 'vitest';

import {
  authorContractsFactory,
  installAuthorContracts,
  migrateAuthorContracts,
  type AuthorContracts,
  type AuthorContractsSeam,
  type EnabledAuthorModules,
} from '../src/core/author-contracts';
import { DEFAULT_AUTHOR_CONTRACTS_FACTORY } from '../src/core/configschema';
import type { CliOut } from '../src/lib/out';
import { readAuthors, writeAuthors, writeBackAuthorContracts } from '../src/core/authors';
import type { CliConfig } from '../src/core/config';

const FACTORY = '0xC70eEA1E873DDa4D260f080e3b1698fBC8BD9f2E' as Address;
const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;
const OTHER_SAFE = '0x1111111111111111111111111111111111111111' as Address;
const DRAFTS = '0x0000000000000000000000000000000000000d01' as Address;
/** A module the factory index names but that answers no role. */
const OTHER_MODULE = '0x0000000000000000000000000000000000000d05' as Address;
/** The drafts module a newer factory generation predicts for the same Safe. */
const NEW_DRAFTS = '0x0000000000000000000000000000000000000d11' as Address;
/** The records module the author factory names for SAFE. */
const RECORDS = '0x0000000000000000000000000000000000000d06' as Address;
/** An implementation the author factory's deployer has set. */
const RECORDS_IMPL = '0x0000000000000000000000000000000000000d07' as Address;

const PRIVATE_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as `0x${string}`;
/** The EOA the test key derives to: the commands derive it themselves. */
const PRIVATE_KEY_ADDRESS = privateKeyToAccount(PRIVATE_KEY).address;

const RPC = 'http://127.0.0.1:8545';

const quietOut: CliOut = {
  json: false,
  log: () => undefined,
  warn: () => undefined,
  result: () => undefined,
};

/** A config with a bundler endpoint and the factory — enough for the install. */
function configWith(overrides: Record<string, unknown> = {}): CliConfig {
  return {
    bundler: { url: 'http://127.0.0.1:4337' },
    paymaster: {},
    contracts: { authorFactory: FACTORY },
    ...overrides,
  } as unknown as CliConfig;
}

interface Call {
  to: string;
  functionName: string;
  args: unknown[];
}

interface FakeChainOptions {
  drafts?: Address[];
  /** The modules the Safe has enabled, in the Safe's list order. */
  enabled?: Address[];
  owners?: Address[];
  threshold?: number;
  /** What `ensureSafe` reports: false = no code at the address. */
  deployed?: boolean;
  /** Function names whose userOp is sent but changes nothing (a reverted tx). */
  reverted?: string[];
  /** Make every read fail, as a dead RPC does. */
  unreachable?: boolean;
  /** Make `readOwners` fail, as a flaky RPC does: the settled result must stand. */
  ownersReadFails?: boolean;
  /** UserOps that reject instead of landing, as a refused bundler does. */
  sendFails?: string[];
  /** The CREATE2 address this factory predicts; DRAFTS by default. */
  predicted?: { drafts: Address };
  /** The factory has no CREATE2 prediction (an older deployment). */
  noPrediction?: boolean;
  /** Genesis logs each drafts module holds (`count()`). */
  draftsCounts?: Record<string, number>;
  /**
   * The records implementation the factory's deployer has set; null (the
   * default) means `recordsImplementation()` is zero and nothing is deployable.
   */
  recordsImplementation?: Address | null;
  /** The records module `recordsModuleAddress(safe)` names; RECORDS by default. */
  recordsModule?: Address;
  /** Whether the records module already carries code (else `createRecordsModule` deploys it). */
  recordsDeployed?: boolean;
  /** Whether the author factory itself carries code (false = not deployed). */
  factoryDeployed?: boolean;
  /** Records already written into the module (key → value). */
  records?: Record<string, string>;
}

/**
 * The fake chain: mutable state the seam reads, and the userOps written into it.
 *
 * The role of a module is decided the way the contracts answer it — a known
 * drafts module answers `type(IDraftsModule).interfaceId`, and anything else
 * answers nothing.
 */
function fakeChain(options: FakeChainOptions = {}) {
  const predicted = options.predicted ?? { drafts: DRAFTS };
  const recordsModule = options.recordsModule ?? RECORDS;
  const recordsImplementation = options.recordsImplementation ?? null;
  const factoryDeployed = options.factoryDeployed ?? true;
  const state = {
    drafts: [...(options.drafts ?? [])],
    enabled: [...(options.enabled ?? [])],
    owners: options.owners ?? [PRIVATE_KEY_ADDRESS],
    threshold: options.threshold ?? 1,
    deployed: options.deployed ?? true,
    /** The records module's contents: absent key = no record. */
    records: { ...(options.records ?? {}) } as Record<string, string>,
  };

  /** Addresses that carry bytecode. */
  const code = new Set<string>(state.drafts.map((entry) => entry.toLowerCase()));
  if (factoryDeployed) code.add(FACTORY.toLowerCase());
  // The records module exists only when this factory can deploy it and either
  // it was already deployed or a `createRecordsModule` lands below. The factory
  // records the module only once the create has run, so `recordsModuleAddress` answers
  // the prediction while `recordsModule` answers zero.
  if (recordsImplementation !== null && (options.recordsDeployed ?? false)) {
    code.add(recordsModule.toLowerCase());
  }
  /** Address → the number of genesis logs it holds (`count()`). */
  const counts = new Map<string, number>(
    Object.entries(options.draftsCounts ?? {}).map(([address, count]) => [
      address.toLowerCase(),
      count,
    ]),
  );

  const draftsModules = new Set([DRAFTS.toLowerCase(), predicted.drafts.toLowerCase()]);

  const calls: Call[] = [];
  const seen = { ensureSafe: 0, openRunner: 0, readOwners: 0, readEnabled: 0 };
  const reverts = new Set(options.reverted ?? []);

  const readContracts = (): Promise<AuthorContracts> => {
    if (options.unreachable) return Promise.reject(new Error('fetch failed'));
    const drafts = state.drafts[state.drafts.length - 1] ?? null;
    return Promise.resolve({ factory: FACTORY, drafts });
  };

  const readEnabled = (): Promise<EnabledAuthorModules> => {
    seen.readEnabled += 1;
    if (options.unreachable) return Promise.reject(new Error('fetch failed'));
    const byRole: { drafts: Address[] } = { drafts: [] };
    for (const module of state.enabled) {
      const key = module.toLowerCase();
      if (draftsModules.has(key)) byRole.drafts.push(module);
    }
    return Promise.resolve({
      modules: [...state.enabled],
      byRole,
      drafts: byRole.drafts[byRole.drafts.length - 1] ?? null,
    });
  };

  const seam: AuthorContractsSeam = {
    readContracts,
    readEnabled,
    readOwners: () => {
      seen.readOwners += 1;
      if (options.ownersReadFails === true) {
        return Promise.reject(new Error('fetch failed: ECONNRESET'));
      }
      return Promise.resolve({ owners: state.owners, threshold: state.threshold });
    },
    readPredicted: () => {
      if (options.unreachable) return Promise.reject(new Error('fetch failed'));
      if (options.noPrediction) return Promise.resolve({ drafts: null });
      return Promise.resolve({ drafts: predicted.drafts });
    },
    readHasCode: ({ address }) => Promise.resolve(code.has(address.toLowerCase())),
    recordsImplementation: () => {
      if (options.unreachable) return Promise.reject(new Error('fetch failed'));
      return Promise.resolve(recordsImplementation);
    },
    // The prediction, whether or not the proxy exists — as the contract answers;
    // zero when there is no implementation to create from.
    recordsModuleAddress: () => {
      if (options.unreachable) return Promise.reject(new Error('fetch failed'));
      return Promise.resolve(recordsImplementation === null ? null : recordsModule);
    },
    // The factory records the module only after its create has run.
    recordsModule: () => {
      if (options.unreachable) return Promise.reject(new Error('fetch failed'));
      return Promise.resolve(
        recordsImplementation !== null && code.has(recordsModule.toLowerCase())
          ? recordsModule
          : null,
      );
    },
    record: ({ key }) => {
      if (options.unreachable) return Promise.reject(new Error('fetch failed'));
      return Promise.resolve(state.records[key] ?? null);
    },
    readDraftsCount: ({ module }) => Promise.resolve(BigInt(counts.get(module.toLowerCase()) ?? 0)),
    ensureSafe: () => {
      seen.ensureSafe += 1;
      if (options.unreachable) return Promise.reject(new Error('fetch failed'));
      return Promise.resolve({
        address: SAFE,
        eoa: PRIVATE_KEY_ADDRESS,
        deployed: state.deployed,
        txHash: undefined,
      });
    },
    openRunner: () => {
      seen.openRunner += 1;
      return Promise.resolve({
        genericTx: (
          to: string,
          _signature: string,
          functionName: string,
          args: unknown[],
        ): Promise<string> => {
          calls.push({ to, functionName, args });
          if ((options.sendFails ?? []).includes(functionName)) {
            return Promise.reject(new Error('userOp rejected: AA23 reverted'));
          }
          if (reverts.has(functionName)) return Promise.resolve(hashFor(calls.length));

          if (functionName === 'createDraftsModule') {
            state.drafts.push(predicted.drafts);
            code.add(predicted.drafts.toLowerCase());
          }
          if (functionName === 'createRecordsModule') code.add(recordsModule.toLowerCase());
          if (functionName === 'setRecord') {
            const [key, value] = args as [string, string];
            state.records[key] = value;
          }
          if (functionName === 'deleteRecord') {
            const [key] = args as [string];
            delete state.records[key];
          }
          if (functionName === 'enableModule') state.enabled.push(args[0] as Address);
          if (functionName === 'disableModule') {
            const target = (args[1] as Address).toLowerCase();
            state.enabled = state.enabled.filter((entry) => entry.toLowerCase() !== target);
          }
          if (functionName === 'absorb') {
            const [from, offset, limit] = args as [Address, bigint, bigint];
            const held = counts.get(from.toLowerCase()) ?? 0;
            const taken = Math.max(0, Math.min(Number(limit), held - Number(offset)));
            const key = to.toLowerCase();
            counts.set(key, (counts.get(key) ?? 0) + taken);
          }
          return Promise.resolve(hashFor(calls.length));
        },
      });
    },
  };

  return { seam, calls, state, seen, code, counts };
}

/** The hash the n-th userOp of a fake run resolves with. */
function hashFor(n: number): string {
  return `0x${String(n).padStart(64, '0')}`;
}

function installArgs(config: CliConfig = configWith()) {
  return { config, safe: SAFE, rpcUrl: RPC, privateKey: PRIVATE_KEY, out: quietOut };
}

describe('installAuthorContracts', () => {
  it('installs the drafts module only', async () => {
    const { seam, calls, state } = fakeChain();

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('installed');
    expect(result.txs).toHaveLength(2);
    expect(calls.map((call) => call.functionName)).toEqual([
      'createDraftsModule',
      'enableModule',
    ]);
    // The factory call names the Safe as the beneficiary; the enable is the Safe
    // calling itself.
    expect(calls[0]?.to).toBe(FACTORY);
    expect(calls[1]?.to).toBe(SAFE);
    expect(calls[1]?.args).toEqual([DRAFTS]);

    // Enabling is proved by re-reading the Safe's module list, not by the hash.
    expect(state.enabled).toEqual([DRAFTS]);
    expect(result.drafts).toBe(DRAFTS);
    expect(result.safeTx).toBeUndefined();
  });

  it('skips the records module when the factory approves no implementation', async () => {
    // `recordsImplementation()` is zero, so `createRecordsModule` would revert
    // `NoImplementation()`. The drafts install must still report `installed`;
    // the records note is the ops instruction, not a failure.
    const { seam, calls } = fakeChain();

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('installed');
    expect(result.records).toBeNull();
    expect(result.recordsNote).toContain('deploy:authorcontracts');
    expect(result.recordsNote).toContain('PROTOCOL_SAFE_ADDRESS');
    expect(calls.some((call) => call.functionName === 'createRecordsModule')).toBe(false);
    expect(calls.some((call) => call.functionName === 'setRecord')).toBe(false);
  });

  it('skips the records module when the author factory is not deployed', async () => {
    // A codeless factory cannot create anything. The drafts install must still
    // report `installed`, with the records step noted.
    const { seam, calls } = fakeChain({ factoryDeployed: false });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('installed');
    expect(result.records).toBeNull();
    expect(result.recordsNote).toContain('has no code');
    expect(calls.some((call) => call.functionName === 'createRecordsModule')).toBe(false);
  });

  it('creates and enables the records module on a solely-owned Safe, in order', async () => {
    const { seam, calls, state } = fakeChain({ recordsImplementation: RECORDS_IMPL });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('installed');
    expect(result.records).toBe(RECORDS);
    expect(calls.map((call) => call.functionName)).toEqual([
      'createDraftsModule',
      'enableModule',
      'createRecordsModule',
      'enableModule',
    ]);
    const createRecords = calls[2];
    expect(createRecords?.to).toBe(FACTORY);
    expect(createRecords?.args).toEqual([SAFE]);
    const enableRecords = calls[3];
    expect(enableRecords?.to).toBe(SAFE);
    expect(enableRecords?.args).toEqual([RECORDS]);
    expect(state.enabled).toContain(RECORDS);
    // The module holds the bio only; the name is not written here.
    expect(calls.some((call) => call.functionName === 'setRecord')).toBe(false);
  });

  it('hands a multisig the drafts enable and the two records calls, in order, and sends none', async () => {
    const { seam, calls, state } = fakeChain({
      owners: [PRIVATE_KEY_ADDRESS, OTHER_SAFE],
      threshold: 2,
      recordsImplementation: RECORDS_IMPL,
    });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('pending-safe');
    // Only the permissionless drafts create is sent; every Safe self-call is
    // proposed.
    expect(calls.map((call) => call.functionName)).toEqual(['createDraftsModule']);
    expect(result.txs).toHaveLength(1);
    expect(state.enabled).toEqual([]);
    // The enable of the drafts module, then the two records calls.
    expect(result.safeTxs?.map((call) => call.to)).toEqual([SAFE, FACTORY, SAFE]);

    const [createCall, enableCall] = (result.safeTxs ?? []).slice(-2);
    const create = decodeFunctionData({
      abi: AuthorFactory,
      data: createCall!.data,
    });
    expect(create.functionName).toBe('createRecordsModule');
    expect(create.args).toEqual([SAFE]);
    const enable = decodeFunctionData({ abi: safeAbi, data: enableCall!.data });
    expect(enable.functionName).toBe('enableModule');
    expect(enable.args).toEqual([RECORDS]);
  });

  it('proposes nothing for records on a multisig that already carries them', async () => {
    const { seam, calls } = fakeChain({
      owners: [PRIVATE_KEY_ADDRESS, OTHER_SAFE],
      threshold: 2,
      drafts: [DRAFTS],
      enabled: [DRAFTS, RECORDS],
      recordsImplementation: RECORDS_IMPL,
      recordsDeployed: true,
    });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('already');
    expect(result.safeTxs).toBeUndefined();
    expect(result.safeTx).toBeUndefined();
    expect(result.records).toBe(RECORDS);
    expect(result.recordsNote).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('enables a records module that already has code instead of creating it again', async () => {
    // `recordsModuleAddress` is only a prediction; code at the address is what
    // proves a create once landed. The Safe's own list is what proves it is
    // installed.
    const { seam, calls } = fakeChain({
      drafts: [DRAFTS],
      enabled: [DRAFTS],
      recordsImplementation: RECORDS_IMPL,
      recordsDeployed: true,
    });

    const result = await installAuthorContracts(installArgs(), seam);

    // The drafts install was already settled; the records write does not
    // upgrade that. The write itself is what `txs` reports.
    expect(result.state).toBe('already');
    expect(result.records).toBe(RECORDS);
    expect(result.txs).toHaveLength(1);
    expect(calls.map((call) => call.functionName)).toEqual(['enableModule']);
    expect(calls[0]?.args).toEqual([RECORDS]);
  });

  it('keeps a settled Safe at `already` when its owners cannot be read', async () => {
    // The ownership read only decides whether the records step may send. A
    // failure there must not demote a finished drafts install.
    const { seam, calls } = fakeChain({
      drafts: [DRAFTS],
      enabled: [DRAFTS],
      recordsImplementation: RECORDS_IMPL,
      ownersReadFails: true,
    });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('already');
    expect(result.records).toBeNull();
    expect(result.recordsNote).toContain("the Safe's owners could not be read");
    expect(calls).toHaveLength(0);
  });

  it('keeps the resolved records address when the run stops after the plan', async () => {
    // The records kind was resolved before the enable loop; a refused userOp
    // there must not erase it. The outer catch reports what it had found.
    const { seam } = fakeChain({
      recordsImplementation: RECORDS_IMPL,
      sendFails: ['enableModule'],
    });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('pending-safe');
    expect(result.records).toBe(RECORDS);
    expect(result.recordsNote).toContain('the records module was not confirmed');
  });

  it('sends nothing for records on a second run', async () => {
    const { seam, calls } = fakeChain({ recordsImplementation: RECORDS_IMPL });

    const first = await installAuthorContracts(installArgs(), seam);
    const sent = calls.length;
    const second = await installAuthorContracts(installArgs(), seam);

    expect(first.state).toBe('installed');
    expect(second.state).toBe('already');
    expect(second.txs).toEqual([]);
    expect(second.records).toBe(RECORDS);
    expect(calls).toHaveLength(sent);
  });

  it('enables the drafts module once and sends nothing on a second run', async () => {
    const { seam, calls } = fakeChain();

    const first = await installAuthorContracts(installArgs(), seam);
    const sent = calls.length;
    const second = await installAuthorContracts(installArgs(), seam);

    expect(first.state).toBe('installed');
    expect(second.state).toBe('already');
    expect(second.txs).toEqual([]);
    expect(calls).toHaveLength(sent);
  });

  it('is `pending-safe` when an enableModule userOp reverted', async () => {
    // The module list is the read-back: a hash from a reverted userOp proves
    // nothing, so this must not report `installed`.
    const { seam, calls, state } = fakeChain({
      drafts: [DRAFTS],
      reverted: ['enableModule'],
    });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(calls.map((call) => call.functionName)).toEqual(['enableModule']);
    expect(result.state).toBe('pending-safe');
    expect(result.note).toMatch(/did not enable/);
    expect(state.enabled).toEqual([]);
  });

  it('records what the Safe enabled, not what the factory index claims', async () => {
    // Any address can append to the index. `rememberAuthorContracts` is fed this
    // result, so it must name the enabled module and not the newest index entry.
    const { seam } = fakeChain({
      drafts: [DRAFTS, OTHER_MODULE],
      enabled: [DRAFTS],
    });

    const index = await seam.readContracts({ factory: FACTORY, safe: SAFE, rpcUrl: RPC });
    const result = await installAuthorContracts(installArgs(), seam);
    const enabled = await seam.readEnabled({ safe: SAFE, rpcUrl: RPC });

    expect(index.drafts).toBe(OTHER_MODULE);
    expect(enabled.drafts).toBe(DRAFTS);
    expect(result.state).toBe('already');
    expect(result.drafts).toBe(DRAFTS);
  });

  it('is a no-op when everything is already installed', async () => {
    const { seam, calls, seen } = fakeChain({
      drafts: [DRAFTS],
      enabled: [DRAFTS],
    });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('already');
    expect(result.txs).toEqual([]);
    expect(calls).toHaveLength(0);
    // The Safe was already live: no deployment, no runner, no userOp.
    expect(seen.openRunner).toBe(0);
    expect(seen.ensureSafe).toBe(1);
  });

  it('is `already` when the drafts module is enabled and nothing else is missing', async () => {
    const { seam, calls } = fakeChain({ drafts: [DRAFTS], enabled: [DRAFTS] });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('already');
    expect(calls).toHaveLength(0);
  });

  it('enables the drafts module the Safe has enabled, not a newer griefed index entry', async () => {
    // Any address can append to the factory index. The enabled list is the one
    // a gate reads, so the index's newer entry must not become a second, empty
    // drafts module this run enables.
    const { seam, calls, state } = fakeChain({
      drafts: [DRAFTS, OTHER_MODULE],
      enabled: [DRAFTS],
    });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('already');
    expect(result.drafts).toBe(DRAFTS);
    expect(calls).toHaveLength(0);
    expect(state.enabled).toEqual([DRAFTS]);
  });

  it('is `already` when a griefer appends a module to the factory index', async () => {
    // Any address can push an index entry. The Safe's enabled list decides, so
    // the healthy author stays installed and nothing is sent.
    const { seam, calls } = fakeChain({
      drafts: [DRAFTS, OTHER_MODULE],
      enabled: [DRAFTS],
    });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('already');
    expect(result.drafts).toBe(DRAFTS);
    expect(result.safeTx).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('reports the enabled drafts module when a multisig proposal reports the install', async () => {
    // The index can name a module the Safe does not carry. A pending proposal
    // reports what the Safe has, not a newer griefed index entry.
    const { seam } = fakeChain({
      drafts: [DRAFTS, OTHER_MODULE],
      enabled: [DRAFTS],
      owners: [PRIVATE_KEY_ADDRESS, OTHER_SAFE],
      threshold: 2,
      recordsImplementation: RECORDS_IMPL,
    });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('pending-safe');
    expect(result.drafts).toBe(DRAFTS);
  });

  it('skips when the Safe is still not deployed after ensureSafe', async () => {
    const { seam, calls, seen } = fakeChain({ deployed: false });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('skipped');
    expect(result.txs).toEqual([]);
    expect(result.note).toContain('not deployed');
    // No userOp to an address with no code, and no bundler client opened.
    expect(calls).toHaveLength(0);
    expect(seen.openRunner).toBe(0);
  });

  it('installs the permissionless drafts module but leaves the enable to a multisig', async () => {
    const { seam, calls, state } = fakeChain({
      owners: [PRIVATE_KEY_ADDRESS, OTHER_SAFE],
      threshold: 2,
    });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('pending-safe');
    expect(calls.map((call) => call.functionName)).toEqual(['createDraftsModule']);
    expect(calls.some((call) => call.functionName === 'enableModule')).toBe(false);
    expect(state.enabled).toEqual([]);
    // One self-call to propose: the enable of the drafts module.
    expect(result.safeTxs?.map((call) => call.to)).toEqual([SAFE]);
    expect(result.safeTx?.to).toBe(SAFE);
    expect(result.safeTx?.data).toBe(result.safeTxs?.[0]?.data);
    expect(result.note).toContain('2-of-2');
  });

  it('treats a single-owner Safe owned by another key as a multisig', async () => {
    // A 1-of-1 Safe whose owner is NOT this key: the userOp would revert, so the
    // enables must go through the Safe's own owners.
    const { seam, calls } = fakeChain({ owners: [OTHER_SAFE], threshold: 1 });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('pending-safe');
    expect(calls.some((call) => call.functionName === 'enableModule')).toBe(false);
    expect(result.safeTx?.to).toBe(SAFE);
    expect(result.safeTxs).toHaveLength(1);
  });

  it('skips without a bundler, naming the env vars, and never throws', async () => {
    const { seam, seen } = fakeChain();
    const config = {
      bundler: {},
      paymaster: {},
      contracts: { authorFactory: FACTORY },
    } as unknown as CliConfig;

    const result = await installAuthorContracts(installArgs(config), seam);

    expect(result.state).toBe('skipped');
    expect(result.txs).toEqual([]);
    expect(result.note).toContain('S2S_BUNDLER_URL');
    expect(result.note).toContain('s2s support request');
    // Nothing was attempted beyond the best-effort read.
    expect(seen.ensureSafe).toBe(0);
    expect(seen.openRunner).toBe(0);
  });

  it('reports the drafts index when there is no bundler', async () => {
    const { seam } = fakeChain({ drafts: [DRAFTS] });
    const config = {
      bundler: {},
      paymaster: {},
      contracts: { authorFactory: FACTORY },
    } as unknown as CliConfig;

    const result = await installAuthorContracts(installArgs(config), seam);

    expect(result.state).toBe('skipped');
    expect(result.drafts).toBe(DRAFTS);
  });

  it('skips when the chain cannot be reached, naming the RPC env vars', async () => {
    const { seam, calls } = fakeChain({ unreachable: true });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('skipped');
    expect(result.txs).toEqual([]);
    expect(result.note).toContain('S2S_RPC_L2');
    expect(result.note).toContain('BASE_RPC_URL');
    expect(calls).toHaveLength(0);
  });

  it('is `pending-safe` when a create userOp left the index unchanged', async () => {
    // The same no-proof rule for the creates: the index is the read-back.
    const { seam, calls } = fakeChain({ reverted: ['createDraftsModule'] });

    const result = await installAuthorContracts(installArgs(), seam);

    expect(calls.map((call) => call.functionName)).toEqual(['createDraftsModule']);
    expect(result.state).toBe('pending-safe');
    expect(result.txs).toHaveLength(1);
    expect(result.note).toMatch(/revert/i);
  });
});

describe('migrateAuthorContracts', () => {
  /** A Safe installed with the old drafts module, and the factory's new prediction. */
  function oldInstall(overrides: FakeChainOptions = {}) {
    return fakeChain({
      drafts: [DRAFTS],
      enabled: [DRAFTS],
      predicted: { drafts: NEW_DRAFTS },
      // 250 genesis logs: three absorb pages (100, 100, 50).
      draftsCounts: { [DRAFTS]: 250 },
      ...overrides,
    });
  }

  it('creates the predicted drafts module, absorbs in pages, enables and disables', async () => {
    const { seam, calls, state } = oldInstall();

    const result = await migrateAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('installed');
    expect(calls.map((call) => call.functionName)).toEqual([
      'createDraftsModule',
      'absorb',
      'absorb',
      'absorb',
      'enableModule',
      'disableModule',
    ]);

    // The create names the Safe; the absorb pages call the new module.
    expect(calls[0]?.to).toBe(FACTORY);
    expect(calls[0]?.args).toEqual([SAFE]);
    expect(calls[1]?.to).toBe(NEW_DRAFTS);
    expect(calls[1]?.args).toEqual([DRAFTS, 0n, 100n]);
    expect(calls[2]?.args).toEqual([DRAFTS, 100n, 100n]);
    expect(calls[3]?.args).toEqual([DRAFTS, 200n, 50n]);
    expect(calls[4]?.args).toEqual([NEW_DRAFTS]);
    // `disableModule(prev, module)`: the old module was the head of the list.
    expect(calls[5]?.args).toEqual(['0x0000000000000000000000000000000000000001', DRAFTS]);

    expect(result.pages).toBe(3);
    expect(result.drafts).toBe(NEW_DRAFTS);
    // The old module is left on chain, abandoned, and no longer enabled.
    expect(result.oldDrafts).toBe(DRAFTS);
    expect(state.enabled).toEqual([NEW_DRAFTS]);
  });

  it('migrates onto a fresh factory whose index is empty (the first move)', async () => {
    // The old Safe carries the old drafts module. The new factory has created
    // nothing, so `draftsModuleAddress` is only a prediction until the create
    // runs.
    const { seam, calls, state } = fakeChain({
      drafts: [],
      enabled: [DRAFTS],
      predicted: { drafts: NEW_DRAFTS },
      draftsCounts: { [DRAFTS]: 250 },
    });

    const result = await migrateAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('installed');
    expect(calls.map((call) => call.functionName)).toEqual([
      'createDraftsModule',
      'absorb',
      'absorb',
      'absorb',
      'enableModule',
      'disableModule',
    ]);
    expect(calls[1]?.args).toEqual([DRAFTS, 0n, 100n]);
    expect(calls[4]?.args).toEqual([NEW_DRAFTS]);
    expect(result.txs).toHaveLength(6);
    expect(result.pages).toBe(3);
    expect(result.oldDrafts).toBe(DRAFTS);
    expect(state.enabled).toEqual([NEW_DRAFTS]);
  });

  it('sends nothing on a second run', async () => {
    const { seam, calls } = oldInstall();

    const first = await migrateAuthorContracts(installArgs(), seam);
    const sent = calls.length;
    const second = await migrateAuthorContracts(installArgs(), seam);

    expect(first.state).toBe('installed');
    expect(second.state).toBe('already');
    expect(second.txs).toEqual([]);
    expect(calls).toHaveLength(sent);
  });

  it('leaves an enabled module that answers no drafts role alone', async () => {
    // A module the CLI does not know is not a previous drafts generation: the
    // enabled list names the roles, and this one names none.
    const { seam, calls, state } = oldInstall({
      enabled: [DRAFTS, OTHER_MODULE],
      draftsCounts: {},
    });

    const result = await migrateAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('installed');
    const disables = calls.filter((call) => call.functionName === 'disableModule');
    expect(disables).toHaveLength(1);
    expect(disables[0]?.args).toEqual([
      '0x0000000000000000000000000000000000000001',
      DRAFTS,
    ]);
    expect(state.enabled).toContain(OTHER_MODULE);
  });

  it('absorbs the old log when the predicted drafts module was enabled out of band', async () => {
    // A repeat run is recognised by the new module holding drafts already, not
    // by whether it is enabled: an out-of-band enable must not let the old log
    // be disabled without its drafts copied.
    const { seam, calls, state } = oldInstall({
      enabled: [DRAFTS, NEW_DRAFTS],
    });

    const result = await migrateAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('installed');
    expect(calls.map((call) => call.functionName)).toEqual([
      'createDraftsModule',
      'absorb',
      'absorb',
      'absorb',
      'disableModule',
    ]);
    expect(result.pages).toBe(3);
    expect(result.oldDrafts).toBe(DRAFTS);
    expect(state.enabled).toEqual([NEW_DRAFTS]);
  });

  it('proposes the migration calls to a multisig, in order', async () => {
    const { seam, calls } = oldInstall({
      owners: [PRIVATE_KEY_ADDRESS, OTHER_SAFE],
      threshold: 2,
    });

    const result = await migrateAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('pending-safe');
    // The create is permissionless: it goes out before the gate.
    expect(calls.map((call) => call.functionName)).toEqual(['createDraftsModule']);
    // 3 absorb pages, then enable the new drafts module, then disable the old.
    expect(result.safeTxs).toHaveLength(5);
    expect(result.safeTx).toBe(result.safeTxs?.[4]);
    expect(result.safeTxs?.slice(0, 3).map((call) => call.to)).toEqual([
      NEW_DRAFTS,
      NEW_DRAFTS,
      NEW_DRAFTS,
    ]);
    const enable = decodeFunctionData({ abi: safeAbi, data: result.safeTxs?.[3]?.data ?? '0x' });
    expect(enable.functionName).toBe('enableModule');
    expect((enable.args as readonly string[])[0]?.toLowerCase()).toBe(NEW_DRAFTS.toLowerCase());
    const disable = decodeFunctionData({ abi: safeAbi, data: result.safeTxs?.[4]?.data ?? '0x' });
    expect(disable.functionName).toBe('disableModule');
    expect(disable.args).toEqual([
      '0x0000000000000000000000000000000000000001',
      DRAFTS.toLowerCase(),
    ]);
    expect(result.note).toContain('2-of-2');
  });

  it('stops at the multisig gate and hands over every call, in order', async () => {
    const { seam, calls } = oldInstall({ owners: [PRIVATE_KEY_ADDRESS, OTHER_SAFE], threshold: 2 });

    const result = await migrateAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('pending-safe');
    // The create is permissionless: it goes out before the gate.
    expect(calls.map((call) => call.functionName)).toEqual(['createDraftsModule']);
    // 3 absorb pages, 1 enable, 1 disable.
    expect(result.safeTxs).toHaveLength(5);
    expect(result.safeTx).toBe(result.safeTxs?.[4]);
    expect(result.note).toContain('2-of-2');
  });

  it('is `pending-safe` when the absorb pages did not reach the new module', async () => {
    const { seam, calls } = oldInstall({ reverted: ['absorb'] });

    const result = await migrateAuthorContracts(installArgs(), seam);

    expect(calls.filter((call) => call.functionName === 'absorb')).toHaveLength(3);
    expect(result.state).toBe('pending-safe');
    expect(result.note).toMatch(/did not reach/);
    // Nothing past the absorb was sent: the half-copy must not go live.
    expect(calls.some((call) => call.functionName === 'enableModule')).toBe(false);
  });

  it('is `pending-safe` when the factory predicts no module address', async () => {
    const { seam, calls } = oldInstall({ noPrediction: true });

    const result = await migrateAuthorContracts(installArgs(), seam);

    expect(result.state).toBe('pending-safe');
    expect(result.note).toContain('predicts no module address');
    expect(calls).toHaveLength(0);
  });

  it('skips without a bundler', async () => {
    const { seam, calls } = oldInstall();
    const config = {
      bundler: {},
      paymaster: {},
      contracts: { authorFactory: FACTORY },
    } as unknown as CliConfig;

    const result = await migrateAuthorContracts(installArgs(config), seam);

    expect(result.state).toBe('skipped');
    expect(result.pages).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe('authorContractsFactory', () => {
  const saved = process.env.S2S_AUTHOR_CONTRACTS_FACTORY;

  afterEach(() => {
    if (saved === undefined) delete process.env.S2S_AUTHOR_CONTRACTS_FACTORY;
    else process.env.S2S_AUTHOR_CONTRACTS_FACTORY = saved;
  });

  it('reads contracts.authorFactory from the config', () => {
    delete process.env.S2S_AUTHOR_CONTRACTS_FACTORY;
    expect(authorContractsFactory(configWith())).toBe(FACTORY);
  });

  it('falls back to the env var, then to the live shipped default', () => {
    delete process.env.S2S_AUTHOR_CONTRACTS_FACTORY;
    expect(DEFAULT_AUTHOR_CONTRACTS_FACTORY).toBe(
      '0xeE0edDB23909f38eA39bb441aA95ed06e63e147c',
    );
    expect(authorContractsFactory({} as unknown as CliConfig)).toBe(
      DEFAULT_AUTHOR_CONTRACTS_FACTORY,
    );

    process.env.S2S_AUTHOR_CONTRACTS_FACTORY = OTHER_SAFE;
    expect(authorContractsFactory({} as unknown as CliConfig)).toBe(OTHER_SAFE);
  });

  it('rejects a non-address as a usage error', () => {
    expect(() =>
      authorContractsFactory({ contracts: { authorFactory: 'nope' } } as unknown as CliConfig),
    ).toThrow(/not an address/);
  });
});

describe('the author contracts record', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('round-trips through the authors file and is a no-op when unchanged', () => {
    dir = mkdtempSync(join(tmpdir(), 's2s-contracts-'));
    const file = join(dir, 'authors.json');
    writeAuthors(
      { active: 'alice', authors: { alice: { privateKey: PRIVATE_KEY, safe: SAFE } } },
      file,
    );

    const contracts = { drafts: DRAFTS };
    expect(writeBackAuthorContracts('alice', contracts, file)).toBe(true);
    expect(readAuthors(file).authors.alice?.contracts).toEqual(contracts);

    // A second identical write is a no-op — an idempotent install writes nothing.
    expect(writeBackAuthorContracts('alice', contracts, file)).toBe(false);
    // An unknown pet name writes nothing rather than creating a half-row.
    expect(writeBackAuthorContracts('nobody', contracts, file)).toBe(false);
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { authors: Record<string, unknown> };
    expect(parsed.authors.nobody).toBeUndefined();
  });

  it('tolerates a row without the contracts field (no migration)', () => {
    dir = mkdtempSync(join(tmpdir(), 's2s-contracts-'));
    const file = join(dir, 'authors.json');
    writeAuthors(
      { active: 'bob', authors: { bob: { privateKey: PRIVATE_KEY, safe: null } } },
      file,
    );

    const record = readAuthors(file).authors.bob;
    expect(record?.contracts).toBeUndefined();
    expect(writeBackAuthorContracts('bob', { drafts: null }, file)).toBe(true);
    expect(readAuthors(file).authors.bob?.contracts).toEqual({ drafts: null });
  });
});
