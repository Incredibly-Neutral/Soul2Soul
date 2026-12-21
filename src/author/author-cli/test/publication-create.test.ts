import {
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  keccak256,
  toBytes,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import type {
  S2SIPFSMethods,
  TxCall,
  TxRunner,
} from '@s2s/soul2soul-shared';

import {
  createPublication,
  PUBLICATION_MODULE_KIND,
  RECORDS_MODULE_KIND,
  publicationModuleParams,
  type CreatePublicationDeps,
  type CreatePublicationInput,
} from '../src/core/publication-create';
import { CliError } from '../src/lib/errors';

const ZERO = '0x0000000000000000000000000000000000000000';
const SAFE = '0x00000000000000000000000000000000000000aa';
const OWNER_A = '0x00000000000000000000000000000000000000a1';
const AUTHOR = '0x00000000000000000000000000000000000000c1';
const DEV = '0x00000000000000000000000000000000000000d1';
const PRED_RECORDS = '0x00000000000000000000000000000000000000e1';
const PRED_PUBLICATION = '0x00000000000000000000000000000000000000e2';
const OTHER_RECORDS = '0x00000000000000000000000000000000000000f1';
const FACTORY = '0x00000000000000000000000000000000000000f2';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f3';
const FEED = '0x00000000000000000000000000000000000000f4';
const ASSETS_CID = 'bafyassets';
const CONFIG_CID = 'bafyconfig';
const COMMIT_SHA = 'abc123';
const KEY = `0x${'00'.repeat(31)}01`;
const EOA = privateKeyToAccount(KEY as `0x${string}`).address;
const TX_HASH = `0x${'11'.repeat(32)}`;

type Role = 'l1' | 'l2';

interface Call {
  role: Role;
  address: string;
  abi: string;
  method: string;
  args: any[];
  connection: 'fresh' | 'existing';
}

interface Read {
  role: Role;
  method: string;
  args: any[];
}

interface FakeOptions {
  /** When false, `createModule` succeeds but the factory records nothing. */
  recordOnCreate?: boolean;
  /** The address the factory records for a kind, to provoke a mismatch. */
  recordWith?: Map<string, string>;
  /** Error thrown when L1 `registerSubdomain` runs, to test revert handling. */
  registerSubdomainError?: unknown;
}

function fakeChain(options: FakeOptions = {}) {
  const calls: Call[] = [];
  const reads: Read[] = [];
  const predictions = new Map<string, string>([
    [RECORDS_MODULE_KIND.toLowerCase(), PRED_RECORDS],
    [PUBLICATION_MODULE_KIND.toLowerCase(), PRED_PUBLICATION],
  ]);
  const recorded = new Map<string, string>();
  const enabled = new Set<string>();
  const owners: Record<Role, string[]> = { l1: [EOA], l2: [EOA] };
  const connection: Record<Role, 'fresh' | 'existing'> = {
    l1: 'fresh',
    l2: 'fresh',
  };
  const recordOnCreate = options.recordOnCreate ?? true;

  const apply = (role: Role, method: string, args: any[]): void => {
    if (method === 'createModule') {
      if (!recordOnCreate) return;
      const kind = String(args[1]).toLowerCase();
      recorded.set(
        kind,
        options.recordWith?.get(kind) ?? predictions.get(kind) ?? ZERO,
      );
    } else if (method === 'enableModule') {
      enabled.add(String(args[0]).toLowerCase());
    } else if (method === 'addOwnerWithThreshold') {
      const owner = String(args[0]);
      if (!owners[role].some((held) => held.toLowerCase() === owner.toLowerCase())) {
        // Safe.sol inserts the new owner at the head of the linked list, after
        // the sentinel, so `getOwners()` returns it first.
        owners[role].unshift(owner);
      }
    } else if (method === 'removeOwner') {
      const target = String(args[1]).toLowerCase();
      owners[role] = owners[role].filter(
        (held) => held.toLowerCase() !== target,
      );
    }
  };

  const make = (role: Role): TxRunner => ({
    updateSigner: (_pk: string): Promise<string> => Promise.resolve(SAFE),
    connectToFreshSafe: (_salt: string): Promise<string> => {
      connection[role] = 'fresh';
      return Promise.resolve(SAFE);
    },
    connectToExistingSafe: (safeAddress: `0x${string}`): Promise<string> => {
      connection[role] = 'existing';
      return Promise.resolve(safeAddress);
    },
    genericRead: async (
      _address: `0x${string}`,
      _abi: string,
      method: string,
      args: any[],
    ): Promise<any> => {
      reads.push({ role, method, args });
      switch (method) {
        case 'moduleAddress':
          return predictions.get(String(args[1]).toLowerCase()) ?? ZERO;
        case 'moduleOf':
          return recorded.get(String(args[1]).toLowerCase()) ?? ZERO;
        case 'isModuleEnabled':
          return enabled.has(String(args[0]).toLowerCase());
        case 'getOwners':
          return [...owners[role]];
        case 'isOwner':
          return owners[role].some(
            (held) => held.toLowerCase() === String(args[0]).toLowerCase(),
          );
        default:
          throw new Error(`unexpected read: ${method}`);
      }
    },
    genericTx: async (
      address: `0x${string}`,
      abi: string,
      method: string,
      args: any[],
      _deploy: boolean,
    ): Promise<string> => {
      calls.push({
        role,
        address,
        abi,
        method,
        args,
        connection: connection[role],
      });
      if (
        role === 'l1' &&
        method === 'registerSubdomain' &&
        options.registerSubdomainError !== undefined
      ) {
        throw options.registerSubdomainError;
      }
      apply(role, method, args);
      return TX_HASH;
    },
    batchGenericTx: async (batch: TxCall[]): Promise<string[]> =>
      batch.map((call) => {
        calls.push({
          role,
          address: call.address,
          abi: call.abi,
          method: call.method,
          args: call.args,
          connection: connection[role],
        });
        apply(role, call.method, call.args);
        return TX_HASH;
      }),
  });

  return {
    l1: make('l1'),
    l2: make('l2'),
    calls,
    reads,
    owners,
    recorded,
    enabled,
    connection,
  };
}

function depsFor(
  chain: ReturnType<typeof fakeChain>,
  overrides: Partial<CreatePublicationDeps> = {},
): CreatePublicationDeps {
  return {
    runners: { l1: chain.l1, l2: chain.l2 },
    privateKey: KEY,
    factory: FACTORY,
    ensRegistry: ENS_REGISTRY,
    ipfs: {} as unknown as S2SIPFSMethods,
    githubToken: 'token',
    createFeed: async () => FEED,
    assetsBuilder: {
      buildAssets: async () => ({ cid: ASSETS_CID, commitSha: COMMIT_SHA }),
    },
    configBuilder: {
      buildConfig: async () => ({ cid: CONFIG_CID }),
    },
    sleep: async () => undefined,
    ...overrides,
  };
}

function input(
  overrides: Partial<CreatePublicationInput> = {},
): CreatePublicationInput {
  return {
    name: 'blog.soul2soul.eth',
    authors: [AUTHOR],
    devs: [DEV],
    repo: 'github.com/owner/repo',
    owners: [OWNER_A],
    ...overrides,
  };
}

describe('publication module kinds', () => {
  it('are the keccak256 hashes of the two module names', () => {
    expect(PUBLICATION_MODULE_KIND).toBe(
      keccak256(toBytes('s2s.module.publication')),
    );
    expect(RECORDS_MODULE_KIND).toBe(keccak256(toBytes('s2s.module.records')));
  });
});

describe('publicationModuleParams', () => {
  it('round-trips the authors and devs arrays', () => {
    const encoded = publicationModuleParams([AUTHOR], [DEV]);
    const [authors, devs] = decodeAbiParameters(
      [{ type: 'address[]' }, { type: 'address[]' }],
      encoded,
    );
    expect(authors.map((a) => a.toLowerCase())).toEqual([AUTHOR.toLowerCase()]);
    expect(devs.map((d) => d.toLowerCase())).toEqual([DEV.toLowerCase()]);
  });
});

describe('createPublication', () => {
  it('creates and wires a fresh publication through the one factory', async () => {
    const chain = fakeChain();
    const assetsArgs: any[][] = [];
    const configArgs: any[][] = [];
    const deps = depsFor(chain, {
      assetsBuilder: {
        buildAssets: async (...args: any[]) => {
          assetsArgs.push(args);
          return { cid: ASSETS_CID, commitSha: COMMIT_SHA };
        },
      },
      configBuilder: {
        buildConfig: async (...args: any[]) => {
          configArgs.push(args);
          return { cid: CONFIG_CID };
        },
      },
    });

    const created = await createPublication(
      deps,
      input({ owners: [OWNER_A, EOA, OWNER_A, ZERO] }),
    );

    const register = chain.calls.filter(
      (call) => call.role === 'l1' && call.method === 'registerSubdomain',
    );
    expect(register).toHaveLength(1);
    expect(register[0]?.address).toBe(ENS_REGISTRY);
    expect(register[0]?.args).toEqual(['blog', SAFE]);
    expect(register[0]?.connection).toBe('fresh');

    const creates = chain.calls.filter(
      (call) => call.role === 'l2' && call.method === 'createModule',
    );
    expect(creates).toHaveLength(2);
    expect(creates.map((call) => call.connection)).toEqual(['fresh', 'fresh']);
    expect(creates[0]?.address).toBe(FACTORY);
    expect(creates[0]?.args[1]).toBe(RECORDS_MODULE_KIND);
    expect(creates[0]?.args[2]).toBe('0x');
    expect(creates[1]?.args[1]).toBe(PUBLICATION_MODULE_KIND);
    expect(creates[1]?.args[2]).toBe(
      publicationModuleParams([AUTHOR], [DEV]),
    );

    const enables = chain.calls.filter((call) => call.method === 'enableModule');
    expect(enables).toHaveLength(2);
    expect(enables.map((call) => call.connection)).toEqual(['existing', 'existing']);
    expect(enables[0]?.address).toBe(SAFE);
    expect(enables[0]?.args).toEqual([PRED_RECORDS]);
    expect(enables[1]?.args).toEqual([PRED_PUBLICATION]);

    const records = chain.calls.filter((call) => call.method === 'setRecords');
    expect(records).toHaveLength(1);
    expect(records[0]?.address).toBe(PRED_RECORDS);
    expect(records[0]?.args[0]).toEqual([
      'name',
      'config',
      'repo',
      'branch',
      'feed',
    ]);
    expect(records[0]?.args[1]).toEqual([
      'blog.soul2soul.eth',
      CONFIG_CID,
      'github.com/owner/repo',
      'main',
      FEED,
    ]);

    const added = chain.calls.filter(
      (call) => call.method === 'addOwnerWithThreshold',
    );
    expect(added).toHaveLength(2);
    expect(added.map((call) => call.role).sort()).toEqual(['l1', 'l2']);
    for (const call of added) {
      expect(call.address).toBe(SAFE);
      expect(call.args).toEqual([OWNER_A, 1]);
      expect(call.connection).toBe('existing');
    }

    const removed = chain.calls.filter((call) => call.method === 'removeOwner');
    expect(removed).toHaveLength(2);
    expect(removed.map((call) => call.role).sort()).toEqual(['l1', 'l2']);
    for (const call of removed) {
      expect(call.address).toBe(SAFE);
      // The new owner is at the head, so it is the EOA's predecessor.
      expect(call.args).toEqual([getAddress(OWNER_A), EOA, 1]);
      expect(call.connection).toBe('existing');
    }

    const lastWrite = chain.calls[chain.calls.length - 1];
    expect(lastWrite?.method).toBe('removeOwner');
    expect(lastWrite?.role).toBe('l2');
    expect(
      chain.calls.filter(
        (call) =>
          call.role === 'l1' &&
          !['registerSubdomain', 'addOwnerWithThreshold', 'removeOwner'].includes(
            call.method,
          ),
      ),
    ).toHaveLength(0);

    expect(assetsArgs[0]).toEqual([
      'owner',
      'repo',
      'main',
      'blog.soul2soul.eth',
      SAFE,
      undefined,
    ]);
    expect(configArgs[0]).toEqual([
      'owner',
      'repo',
      'main',
      'blog.soul2soul.eth',
      SAFE,
      ASSETS_CID,
      undefined,
      undefined,
      undefined,
      COMMIT_SHA,
    ]);

    expect(created).toEqual({
      name: 'blog.soul2soul.eth',
      safe: SAFE,
      recordsModule: PRED_RECORDS,
      publicationModule: PRED_PUBLICATION,
      authors: [AUTHOR],
      owners: {
        l1: [getAddress(OWNER_A)],
        l2: [getAddress(OWNER_A)],
      },
      repo: 'github.com/owner/repo',
      branch: 'main',
      configCid: CONFIG_CID,
      feed: FEED,
    });
  });

  it('accepts owner/repo and stores it unchanged', async () => {
    const chain = fakeChain();
    const assetsArgs: any[][] = [];
    const deps = depsFor(chain, {
      assetsBuilder: {
        buildAssets: async (...args: any[]) => {
          assetsArgs.push(args);
          return { cid: ASSETS_CID, commitSha: COMMIT_SHA };
        },
      },
    });

    const created = await createPublication(deps, input({ repo: 'owner/repo' }));

    expect(assetsArgs[0]?.[0]).toBe('owner');
    expect(assetsArgs[0]?.[1]).toBe('repo');
    expect(assetsArgs[0]?.[2]).toBe('main');
    expect(created.repo).toBe('owner/repo');
    expect(created.branch).toBe('main');
  });

  it('leaves the EOA as sole owner on both chains when there is no extra owner', async () => {
    const chain = fakeChain();

    const created = await createPublication(
      depsFor(chain),
      input({ owners: [EOA, EOA] }),
    );

    expect(
      chain.calls.filter(
        (call) =>
          call.method === 'addOwnerWithThreshold' ||
          call.method === 'removeOwner',
      ),
    ).toHaveLength(0);
    expect(created.owners.l1).toEqual([EOA]);
    expect(created.owners.l2).toEqual([EOA]);
  });

  it('reports an already-registered subdomain as a friendly name_taken refusal', async () => {
    const reasonData =
      `0x08c379a0${encodeAbiParameters([{ type: 'string' }], ['Subdomain already registered']).slice(2)}` as `0x${string}`;
    const shortMessage = `UserOperation reverted during simulation with reason: ${reasonData}`;
    const chain = fakeChain({
      registerSubdomainError: Object.assign(new Error(shortMessage), {
        name: 'UserOperationExecutionError',
        shortMessage,
      }),
    });

    const error = await createPublication(depsFor(chain), input()).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(CliError);
    const cliError = error as CliError;
    expect(cliError.code).toBe('name_taken');
    expect(cliError.exitCode).toBe(1);
    expect(cliError.message).toContain("'blog'");
    expect(cliError.message).toMatch(/already been taken/i);
    expect(chain.calls.filter((call) => call.role === 'l2')).toHaveLength(0);
  });

  it('reports a plain-text Subdomain already registered revert as name_taken', async () => {
    const chain = fakeChain({
      registerSubdomainError: new Error(
        'execution reverted: Subdomain already registered',
      ),
    });

    const error = await createPublication(depsFor(chain), input()).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(CliError);
    const cliError = error as CliError;
    expect(cliError.code).toBe('name_taken');
    expect(cliError.exitCode).toBe(1);
    expect(cliError.message).toContain("'blog'");
    expect(cliError.message).toMatch(/already been taken/i);
    expect(chain.calls.filter((call) => call.role === 'l2')).toHaveLength(0);
  });

  it('leaves other registerSubdomain revert reasons unchanged', async () => {
    const reasonData =
      `0x08c379a0${encodeAbiParameters([{ type: 'string' }], ['Invalid subdomain']).slice(2)}` as `0x${string}`;
    const shortMessage = `UserOperation reverted during simulation with reason: ${reasonData}`;
    const original = Object.assign(new Error(shortMessage), {
      name: 'UserOperationExecutionError',
      shortMessage,
    });
    const chain = fakeChain({ registerSubdomainError: original });

    const error = await createPublication(depsFor(chain), input()).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(error).toBe(original);
    expect(error).not.toBeInstanceOf(CliError);
  });

  it('throws when the recorded module contradicts the prediction', async () => {
    const chain = fakeChain({
      recordWith: new Map([[RECORDS_MODULE_KIND.toLowerCase(), OTHER_RECORDS]]),
    });

    await expect(createPublication(depsFor(chain), input())).rejects.toThrow(
      /records module address mismatch/,
    );
  });

  it('throws after the retries when the factory never records a module', async () => {
    const chain = fakeChain({ recordOnCreate: false });

    await expect(createPublication(depsFor(chain), input())).rejects.toThrow(
      /not recorded after 5 attempts/,
    );
    expect(
      chain.reads.filter((read) => read.method === 'moduleOf'),
    ).toHaveLength(10);
  });
});
