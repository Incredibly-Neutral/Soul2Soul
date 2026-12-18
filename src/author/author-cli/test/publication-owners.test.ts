// ============================================================================
// `s2s publication owners` — read the publication Safe's owner lists, and add
// one owner on both chains (or the one --chain names).
//
// The chain clients and the Safe resolver are fakes, so no test reaches an RPC.
// The publications store runs in a temp XDG directory because resolution and
// the recorded owners are read from it.
// ============================================================================

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress } from 'viem';

import {
  publicationOwners,
  runPublicationOwners,
  type PublicationOwnersSeams,
} from '../src/commands/publication-owners';
import { openPublicationRunner, type PublicationRunnerSeams } from '../src/core/publication-runner';
import type { SafeRunnerHandle } from '../src/adapters/tx-runner';
import { parseCommandArgs } from '../src/lib/args';
import { CliError, UsageError } from '../src/lib/errors';
import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import {
  readPublications,
  upsertPublication,
  type PublicationRecord,
} from '../src/core/publications';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SAFE = '0x00000000000000000000000000000000000000aa';
const EOA = '0x00000000000000000000000000000000000000c1';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f2';
const RPC = 'http://127.0.0.1:0/test-rpc';
const BUNDLER = 'https://bundler.example';
const PAYMASTER = 'https://paymaster.example';
const NAME = 'demo.soul2soul.eth';
const OWNER = '0x0000000000000000000000000000000000001234';
const OWNER2 = '0x0000000000000000000000000000000000005678';
const OWNER3 = '0x0000000000000000000000000000000000009876';

type ChainKey = 'l1' | 'l2';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-publication-owners-test-'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function record(name = NAME): PublicationRecord {
  return {
    name,
    safe: SAFE,
    recordsModule: '0x00000000000000000000000000000000000000b2',
    publicationModule: '0x00000000000000000000000000000000000000b3',
    authors: [SAFE],
    owners: { l1: [SAFE], l2: [SAFE] },
    repo: 'soul2soul/blog',
    branch: 'main',
    configCid: null,
    feed: null,
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

function findRow(): PublicationRecord {
  const row = readPublications().publications[NAME];
  if (!row) throw new Error(`missing store row ${NAME}`);
  return row;
}

interface Sink {
  out: CliOut;
  data: Record<string, unknown>;
  human: string;
  warnings: string[];
}

function capture(): Sink {
  const sink: Sink = {
    out: undefined as unknown as CliOut,
    data: {},
    human: '',
    warnings: [],
  };
  sink.out = {
    json: true,
    log: () => undefined,
    warn: (message: string) => {
      sink.warnings.push(message);
    },
    result: (data: unknown, human?: string) => {
      sink.data = data as Record<string, unknown>;
      sink.human = human ?? '';
    },
  };
  return sink;
}

interface ChainState {
  code?: string;
  owners?: string[];
  threshold?: bigint;
  readError?: Error;
}

function chain(state: ChainState) {
  return {
    getCode: vi.fn(() => Promise.resolve(state.code ?? '0x6080')),
    readContract: vi.fn((call: { functionName: string }) => {
      if (state.readError) return Promise.reject(state.readError);
      if (call.functionName === 'getOwners') return Promise.resolve(state.owners ?? []);
      if (call.functionName === 'getThreshold') return Promise.resolve(state.threshold ?? 1n);
      return Promise.resolve(undefined);
    }),
  };
}

function context(sink: Sink, state: { l1: ChainState; l2: ChainState }): CliContext {
  return {
    config: {
      privateKey: KEY,
      entryPoint: '0.7',
      bundler: { url: BUNDLER },
      paymaster: { url: PAYMASTER },
      gateway: { url: undefined, token: undefined },
      github: { token: 'token' },
    },
    out: sink.out,
    rpcs: { L1: [RPC], L2: [RPC] },
    protocolInfo: { version: '0.1.3', ensRegistry: ENS_REGISTRY },
    ensRegistry: ENS_REGISTRY,
    ipfs: {},
    l1: chain(state.l1),
    l2: chain(state.l2),
  } as unknown as CliContext;
}

function chainStates(overrides: { l1?: ChainState; l2?: ChainState } = {}): {
  l1: ChainState;
  l2: ChainState;
} {
  return {
    l1: { owners: [SAFE], threshold: 1n, ...overrides.l1 },
    l2: { owners: [SAFE], threshold: 1n, ...overrides.l2 },
  };
}

interface TxCall {
  chain: ChainKey;
  address: string;
  abi: string;
  method: string;
  args: unknown[];
  flag: unknown;
}

interface Harness {
  seams: PublicationOwnersSeams;
  createRunner: ReturnType<typeof vi.fn>;
  calls: TxCall[];
}

type TxHashOption =
  | string
  | null
  | Partial<Record<ChainKey, string | null>>
  | ((chain: ChainKey, index: number) => string | null | undefined);

interface HarnessOptions {
  onTx?: (chain: ChainKey, args: unknown[]) => void;
  /** A string per chain, null for no hash, or omitted for the default hashes. */
  txHash?: TxHashOption;
}

function harness(options: HarnessOptions = {}): Harness {
  const calls: TxCall[] = [];
  const hashIndex: Record<ChainKey, number> = { l1: 0, l2: 0 };
  const createRunner = vi.fn((opts: { chain: { id: number } }) => {
    const chain: ChainKey = opts.chain.id === 1 ? 'l1' : 'l2';
    const genericTx = vi.fn(
      (address: string, abi: string, method: string, args: unknown[], flag: unknown) => {
        calls.push({ chain, address, abi, method, args, flag });
        options.onTx?.(chain, args);
        const index = hashIndex[chain];
        hashIndex[chain] = index + 1;
        let hash: string | null | undefined;
        if (typeof options.txHash === 'function') {
          hash = options.txHash(chain, index);
        } else if (typeof options.txHash === 'string' || options.txHash === null) {
          hash = options.txHash;
        } else if (options.txHash !== undefined) {
          hash = options.txHash[chain];
        }
        if (hash === undefined) hash = chain === 'l1' ? '0xbeef' : '0xfeed';
        return Promise.resolve(hash ?? undefined);
      },
    );
    return Promise.resolve({
      connectToExistingSafe: vi.fn(() => Promise.resolve(SAFE)),
      genericTx,
    });
  });
  return {
    seams: {
      resolveSafe: () => Promise.resolve({ address: SAFE }),
      createRunner,
      requestSupport: () => Promise.resolve({ token: 'publication-session' }),
      readNestedOwner: () => Promise.resolve(undefined),
    } as unknown as PublicationOwnersSeams,
    createRunner,
    calls,
  };
}

async function run(argv: string[], ctx: CliContext, seams: PublicationOwnersSeams) {
  const parsed = parseCommandArgs(argv, publicationOwners.flags);
  await runPublicationOwners(ctx, parsed, seams);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined).catch((error: unknown) => error);
}

function runnerChainId(createRunner: ReturnType<typeof vi.fn>, index: number): number {
  const call = createRunner.mock.calls[index]?.[0] as { chain?: { id?: number } } | undefined;
  return call?.chain?.id ?? -1;
}

function appendOwner(chain: ChainState, args: unknown[]): void {
  chain.owners = [...(chain.owners ?? []), args[0] as string];
  chain.threshold = args[1] as bigint;
}

describe('publication owners read', () => {
  it('reads both chains and reports drift against the stored row', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness();
    const state = {
      l2: { owners: [SAFE, EOA], threshold: 2n },
      l1: { owners: [SAFE], threshold: 1n },
    };

    await run([], context(sink, state), h.seams);

    expect(sink.data).toEqual({
      action: 'publication.owners',
      name: NAME,
      safe: SAFE,
      l2: { owners: [SAFE, EOA], threshold: 2, deployed: true },
      l1: { owners: [SAFE], threshold: 1, deployed: true },
      recorded: { l1: [SAFE], l2: [SAFE] },
      drift: true,
    });
    expect(sink.human).toContain('l2');
    expect(sink.human).toContain(`threshold 2, owners [${SAFE}, ${EOA}]`);
    expect(sink.human).toContain('l1');
    expect(sink.human).toContain('recorded');
    expect(sink.human).toContain(`l1 [${SAFE}], l2 [${SAFE}]`);
    expect(h.calls).toHaveLength(0);
  });

  it('reports an undeployed L1 Safe as deployed false, not an error', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness();
    const state = {
      l2: { owners: [SAFE], threshold: 1n },
      l1: { code: '0x' },
    };

    await run(['--name', NAME], context(sink, state), h.seams);

    expect(sink.data).toMatchObject({
      l1: { owners: [], threshold: 0, deployed: false },
      l2: { owners: [SAFE], threshold: 1, deployed: true },
      drift: true,
    });
    expect(sink.human).toContain('undeployed');
  });

  it('reports no drift when the store matches both chains, case-insensitively', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness();
    const state = {
      l2: { owners: [SAFE.toUpperCase().replace('0X', '0x')], threshold: 1n },
      l1: { owners: [SAFE], threshold: 1n },
    };

    await run([], context(sink, state), h.seams);

    expect(sink.data).toMatchObject({ drift: false, recorded: { l1: [SAFE], l2: [SAFE] } });
    expect(sink.human).not.toContain('recorded');
  });

  it('reports recorded null when there is no stored row', async () => {
    const sink = capture();
    const h = harness();
    const state = {
      l2: { owners: [SAFE], threshold: 1n },
      l1: { owners: [SAFE], threshold: 1n },
    };

    await run(['--name', NAME], context(sink, state), h.seams);

    expect(sink.data).toMatchObject({ recorded: null, drift: false });
    expect(readPublications().publications[NAME]).toBeUndefined();
  });

  it('refuses zero recorded rows with no --name', async () => {
    const sink = capture();
    const h = harness();
    const state = { l2: {}, l1: {} };

    const failure = await rejection(run([], context(sink, state), h.seams));

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toContain('no publications recorded');
  });

  it('refuses several recorded rows with no --name', async () => {
    upsertPublication(record(NAME));
    upsertPublication(record('other.soul2soul.eth'));
    const sink = capture();
    const h = harness();
    const state = { l2: {}, l1: {} };

    const failure = await rejection(run([], context(sink, state), h.seams));

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toContain(NAME);
    expect((failure as UsageError).message).toContain('other.soul2soul.eth');
    expect((failure as UsageError).message).toContain('--name');
  });

  it('refuses --chain outside add and keeps unknown actions before chain parsing', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness();
    const state = chainStates();

    const readFailure = await rejection(run(['--chain', 'both'], context(sink, state), h.seams));
    expect(readFailure).toBeInstanceOf(UsageError);
    expect((readFailure as UsageError).message).toContain('--chain');
    expect((readFailure as UsageError).message).toContain('add');

    const actionFailure = await rejection(
      run(['remove', '--chain', 'l3'], context(sink, state), h.seams),
    );
    expect(actionFailure).toBeInstanceOf(UsageError);
    expect((actionFailure as UsageError).message).toContain("unknown owners action 'remove'");
    expect((actionFailure as UsageError).message).not.toContain('invalid --chain');
    expect(h.createRunner).not.toHaveBeenCalled();
  });
});

describe('publication owners add', () => {
  it('defaults to both chains: one tx per chain, JSON/human shape, store updates both owners', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      onTx: (chain, args) => {
        appendOwner(chain === 'l1' ? state.l1 : state.l2, args);
      },
    });

    await run(['add', OWNER], context(sink, state), h.seams);

    expect(h.createRunner).toHaveBeenCalledTimes(2);
    expect(
      [runnerChainId(h.createRunner, 0), runnerChainId(h.createRunner, 1)].sort((a, b) => a - b),
    ).toEqual([1, 8453]);
    expect(h.calls).toHaveLength(2);
    expect(h.calls.map((call) => call.chain).sort()).toEqual(['l1', 'l2']);
    for (const call of h.calls) {
      expect(call.address).toBe(SAFE);
      expect(call.method).toBe('addOwnerWithThreshold');
      expect(call.args).toEqual([OWNER, 1n]);
      expect(call.flag).toBe(false);
    }

    expect(sink.data).toEqual({
      action: 'publication.owners',
      name: NAME,
      safe: SAFE,
      addresses: [OWNER],
      chain: 'both',
      changed: true,
      l1: { changed: true, threshold: 1, owners: [SAFE, OWNER], txHashes: ['0xbeef'] },
      l2: { changed: true, threshold: 1, owners: [SAFE, OWNER], txHashes: ['0xfeed'] },
    });
    expect(sink.human).toContain(`publication`);
    expect(sink.human).toContain(`safe`);
    expect(sink.human).toContain(`threshold 1, owners [${SAFE}, ${OWNER}]`);
    expect(sink.human).toContain('tx (l1)');
    expect(sink.human).toContain('0xbeef');
    expect(sink.human).toContain('tx (l2)');
    expect(sink.human).toContain('0xfeed');
    expect(sink.warnings).toEqual([]);
    expect(findRow().owners.l1).toEqual([SAFE, OWNER]);
    expect(findRow().owners.l2).toEqual([SAFE, OWNER]);
  });

  it('--chain both targets both chains explicitly', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      onTx: (chain, args) => {
        appendOwner(chain === 'l1' ? state.l1 : state.l2, args);
      },
    });

    await run(['add', OWNER, '--chain', 'both'], context(sink, state), h.seams);

    expect(h.createRunner).toHaveBeenCalledTimes(2);
    expect(h.calls).toHaveLength(2);
    expect(sink.data).toMatchObject({
      chain: 'both',
      changed: true,
      l1: { changed: true, threshold: 1, owners: [SAFE, OWNER], txHashes: ['0xbeef'] },
      l2: { changed: true, threshold: 1, owners: [SAFE, OWNER], txHashes: ['0xfeed'] },
    });
    expect(findRow().owners.l1).toEqual([SAFE, OWNER]);
    expect(findRow().owners.l2).toEqual([SAFE, OWNER]);
  });

  it('omits txHashes and the tx line when the runner returns no hash', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      txHash: null,
      onTx: (_chain, args) => {
        appendOwner(state.l2, args);
      },
    });

    await run(['add', OWNER, '--chain', 'l2'], context(sink, state), h.seams);

    expect(sink.data).toEqual({
      action: 'publication.owners',
      name: NAME,
      safe: SAFE,
      addresses: [OWNER],
      chain: 'l2',
      changed: true,
      l2: { changed: true, threshold: 1, owners: [SAFE, OWNER] },
    });
    expect(sink.data.l2).not.toHaveProperty('txHash');
    expect(sink.data.l2).not.toHaveProperty('txHashes');
    expect(sink.human).not.toContain('tx (');
    expect(findRow().owners.l2).toEqual([SAFE, OWNER]);
  });

  it('--chain l1 sends one tx on mainnet only and stores owners.l1', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      onTx: (chain, args) => {
        if (chain === 'l1') appendOwner(state.l1, args);
      },
    });

    await run(['add', OWNER, '--chain', 'l1'], context(sink, state), h.seams);

    expect(h.createRunner).toHaveBeenCalledTimes(1);
    expect(runnerChainId(h.createRunner, 0)).toBe(1);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.chain).toBe('l1');
    expect(sink.data).toEqual({
      action: 'publication.owners',
      name: NAME,
      safe: SAFE,
      addresses: [OWNER],
      chain: 'l1',
      changed: true,
      l1: { changed: true, threshold: 1, owners: [SAFE, OWNER], txHashes: ['0xbeef'] },
    });
    expect(sink.data).not.toHaveProperty('l2');
    expect(sink.human).toContain('tx (l1)');
    expect(sink.human).not.toContain('tx (l2)');
    expect(sink.human).not.toMatch(/^\s+l2\s*:/m);
    expect(findRow().owners.l1).toEqual([SAFE, OWNER]);
    expect(findRow().owners.l2).toEqual([SAFE]);
  });

  it('--chain l2 sends one tx on Base only and stores owners.l2', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      onTx: (chain, args) => {
        if (chain === 'l2') appendOwner(state.l2, args);
      },
    });

    await run(['add', OWNER, '--chain', 'l2'], context(sink, state), h.seams);

    expect(h.createRunner).toHaveBeenCalledTimes(1);
    expect(runnerChainId(h.createRunner, 0)).toBe(8453);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.chain).toBe('l2');
    expect(sink.data).toEqual({
      action: 'publication.owners',
      name: NAME,
      safe: SAFE,
      addresses: [OWNER],
      chain: 'l2',
      changed: true,
      l2: { changed: true, threshold: 1, owners: [SAFE, OWNER], txHashes: ['0xfeed'] },
    });
    expect(sink.data).not.toHaveProperty('l1');
    expect(sink.human).toContain('tx (l2)');
    expect(sink.human).not.toContain('tx (l1)');
    expect(findRow().owners.l1).toEqual([SAFE]);
    expect(findRow().owners.l2).toEqual([SAFE, OWNER]);
  });

  it('refuses an unknown --chain value naming the accepted values', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness();

    const failure = await rejection(
      run(['add', OWNER, '--chain', 'l3'], context(sink, state), h.seams),
    );

    expect(failure).toBeInstanceOf(UsageError);
    const message = (failure as UsageError).message;
    expect(message).toContain('both');
    expect(message).toContain('l1');
    expect(message).toContain('l2');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
  });

  it('refuses a targeted undeployed chain before any tx', async () => {
    for (const [chainKey, label] of [
      ['l1', 'l1'],
      ['l2', 'l2'],
    ] as const) {
      upsertPublication(record());
      const sink = capture();
      const state = chainStates({ [chainKey]: { code: '0x' } });
      const h = harness();

      const failure = await rejection(
        run(['add', OWNER, '--chain', chainKey], context(sink, state), h.seams),
      );

      expect(failure).toBeInstanceOf(CliError);
      expect((failure as CliError).code).toBe('safe_undeployed');
      expect((failure as CliError).message).toContain(SAFE);
      expect((failure as CliError).message).toContain(label);
      expect(h.createRunner).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(0);
      expect(findRow().owners.l1).toEqual([SAFE]);
      expect(findRow().owners.l2).toEqual([SAFE]);
    }
  });

  it('default both with an undeployed L1 refuses before any tx and suggests --chain l2', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates({ l1: { code: '0x' } });
    const h = harness();

    const failure = await rejection(run(['add', OWNER], context(sink, state), h.seams));

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('safe_undeployed');
    expect((failure as CliError).message).toContain(SAFE);
    expect((failure as CliError).message).toContain('l1');
    expect((failure as CliError).message).toContain('--chain l2');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
    expect(findRow().owners.l1).toEqual([SAFE]);
    expect(findRow().owners.l2).toEqual([SAFE]);
  });

  it('no-op on one chain still writes the other and updates both stored lists', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates({
      l1: { owners: [SAFE, OWNER], threshold: 2n },
      l2: { owners: [SAFE], threshold: 1n },
    });
    const h = harness({
      onTx: (chain, args) => {
        if (chain === 'l2') appendOwner(state.l2, args);
      },
    });

    await run(['add', OWNER], context(sink, state), h.seams);

    expect(h.createRunner).toHaveBeenCalledTimes(1);
    expect(runnerChainId(h.createRunner, 0)).toBe(8453);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.chain).toBe('l2');
    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain('already an owner');
    expect(sink.warnings[0]).toContain('l1');
    expect(sink.data).toEqual({
      action: 'publication.owners',
      name: NAME,
      safe: SAFE,
      addresses: [OWNER],
      chain: 'both',
      changed: true,
      l1: { changed: false, threshold: 2, owners: [SAFE, OWNER] },
      l2: { changed: true, threshold: 1, owners: [SAFE, OWNER], txHashes: ['0xfeed'] },
    });
    expect(sink.data.l1).not.toHaveProperty('txHash');
    expect(sink.human).toContain(`threshold 2, owners [${SAFE}, ${OWNER}]`);
    expect(sink.human).toContain(`threshold 1, owners [${SAFE}, ${OWNER}]`);
    expect(sink.human).toContain('tx (l2)');
    expect(sink.human).not.toContain('tx (l1)');
    expect(findRow().owners.l1).toEqual([SAFE, OWNER]);
    expect(findRow().owners.l2).toEqual([SAFE, OWNER]);
  });

  it('treats an existing owner on the targeted chain as a no-op with one warning and no tx', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates({
      l2: { owners: [SAFE, OWNER], threshold: 2n },
    });
    const h = harness();

    await run(['add', OWNER, '--chain', 'l2'], context(sink, state), h.seams);

    expect(sink.data).toEqual({
      action: 'publication.owners',
      name: NAME,
      safe: SAFE,
      addresses: [OWNER],
      chain: 'l2',
      changed: false,
      l2: { changed: false, threshold: 2, owners: [SAFE, OWNER] },
    });
    expect(sink.data.l2).not.toHaveProperty('txHash');
    expect(sink.data.l2).not.toHaveProperty('txHashes');
    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain('already an owner');
    expect(sink.warnings[0]).toContain('l2');
    expect(sink.warnings[0]).toContain('skipped');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
    expect(sink.human).toContain(`threshold 2, owners [${SAFE}, ${OWNER}]`);
    expect(sink.human).not.toContain('tx (');
    expect(findRow().owners.l2).toEqual([SAFE, OWNER]);
  });

  it('treats an existing owner on both chains as a no-op with one warning per chain', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates({
      l1: { owners: [SAFE, OWNER], threshold: 2n },
      l2: { owners: [SAFE, OWNER], threshold: 2n },
    });
    const h = harness();

    await run(['add', OWNER], context(sink, state), h.seams);

    expect(sink.data).toEqual({
      action: 'publication.owners',
      name: NAME,
      safe: SAFE,
      addresses: [OWNER],
      chain: 'both',
      changed: false,
      l1: { changed: false, threshold: 2, owners: [SAFE, OWNER] },
      l2: { changed: false, threshold: 2, owners: [SAFE, OWNER] },
    });
    expect(sink.warnings).toHaveLength(2);
    expect(sink.warnings.join('\n')).toContain('l1');
    expect(sink.warnings.join('\n')).toContain('l2');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
  });

  it('omitted --threshold uses each chain current threshold', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates({
      l1: { owners: [SAFE], threshold: 1n },
      l2: { owners: [SAFE, EOA], threshold: 2n },
    });
    const h = harness({
      onTx: (chain, args) => {
        appendOwner(chain === 'l1' ? state.l1 : state.l2, args);
      },
    });

    await run(['add', OWNER], context(sink, state), h.seams);

    const l1Call = h.calls.find((call) => call.chain === 'l1');
    const l2Call = h.calls.find((call) => call.chain === 'l2');
    expect(l1Call?.args).toEqual([OWNER, 1n]);
    expect(l2Call?.args).toEqual([OWNER, 2n]);
    expect(sink.data).toMatchObject({
      l1: { changed: true, threshold: 1, owners: [SAFE, OWNER], txHashes: ['0xbeef'] },
      l2: { changed: true, threshold: 2, owners: [SAFE, EOA, OWNER], txHashes: ['0xfeed'] },
    });
  });

  it('applies a provided --threshold on every targeted chain', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      onTx: (chain, args) => {
        appendOwner(chain === 'l1' ? state.l1 : state.l2, args);
      },
    });

    await run(['add', OWNER, '--threshold', '2'], context(sink, state), h.seams);

    expect(h.calls).toHaveLength(2);
    for (const call of h.calls) expect(call.args).toEqual([OWNER, 2n]);
    expect(sink.data).toMatchObject({
      l1: { changed: true, threshold: 2, owners: [SAFE, OWNER], txHashes: ['0xbeef'] },
      l2: { changed: true, threshold: 2, owners: [SAFE, OWNER], txHashes: ['0xfeed'] },
    });
    expect(findRow().owners.l1).toEqual([SAFE, OWNER]);
    expect(findRow().owners.l2).toEqual([SAFE, OWNER]);
  });

  it('refuses --threshold outside 1..owners+1 for any targeted chain before any tx', async () => {
    upsertPublication(record());
    for (const value of ['0', '3', 'two']) {
      const sink = capture();
      const state = chainStates();
      const h = harness();

      const failure = await rejection(
        run(['add', OWNER, '--threshold', value], context(sink, state), h.seams),
      );

      expect(failure).toBeInstanceOf(UsageError);
      expect((failure as UsageError).message).toMatch(/1(\.\.| to )2/);
      expect(h.createRunner).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(0);
    }
  });

  it('validates --threshold per chain: valid on one chain but too high on the other refuses before any tx', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates({
      l1: { owners: [SAFE], threshold: 1n },
      l2: { owners: [SAFE, EOA], threshold: 1n },
    });
    const h = harness();

    const failure = await rejection(
      run(['add', OWNER, '--threshold', '3'], context(sink, state), h.seams),
    );

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toMatch(/1\.\.2/);
    expect((failure as UsageError).message).toContain('l1');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
    expect(findRow().owners.l1).toEqual([SAFE]);
    expect(findRow().owners.l2).toEqual([SAFE]);
  });

  it('refuses a non-address, the zero address and the Safe itself before any tx', async () => {
    upsertPublication(record());
    for (const value of ['not-an-address', '0x0000000000000000000000000000000000000000', SAFE]) {
      const sink = capture();
      const state = chainStates();
      const h = harness();

      const failure = await rejection(run(['add', value], context(sink, state), h.seams));

      expect(failure).toBeInstanceOf(UsageError);
      expect(h.createRunner).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(0);
    }
  });

  it('throws owner_not_added naming the Safe, owner and chain when the read-back misses it', async () => {
    for (const chainKey of ['l1', 'l2'] as const) {
      upsertPublication(record());
      const sink = capture();
      const state = chainStates();
      const h = harness();

      const failure = await rejection(
        run(['add', OWNER, '--chain', chainKey], context(sink, state), h.seams),
      );

      expect(failure).toBeInstanceOf(CliError);
      expect((failure as CliError).code).toBe('owner_not_added');
      expect((failure as CliError).message).toContain(SAFE);
      expect((failure as CliError).message).toContain(OWNER);
      expect((failure as CliError).message).toContain(chainKey);
      expect(h.calls).toHaveLength(1);
      expect(findRow().owners[chainKey]).toEqual([SAFE]);
    }
  });

  it('throws owner_threshold_not_written naming the chain when the threshold did not land', async () => {
    for (const chainKey of ['l1', 'l2'] as const) {
      upsertPublication(record());
      const sink = capture();
      const state = chainStates();
      const h = harness({
        onTx: (chain, args) => {
          if (chain !== chainKey) return;
          const target = chain === 'l1' ? state.l1 : state.l2;
          target.owners = [...(target.owners ?? []), args[0] as string];
        },
      });

      const failure = await rejection(
        run(['add', OWNER, '--threshold', '2', '--chain', chainKey], context(sink, state), h.seams),
      );

      expect(failure).toBeInstanceOf(CliError);
      expect((failure as CliError).code).toBe('owner_threshold_not_written');
      expect((failure as CliError).message).toContain(chainKey);
      expect((failure as CliError).message).toContain(SAFE);
      expect(findRow().owners[chainKey]).toEqual([SAFE]);
    }
  });

  it('when one chain fails, stores the landed chain and names the failing chain', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      onTx: (chain, args) => {
        if (chain === 'l1') throw new Error('l1 bundler refused');
        appendOwner(state.l2, args);
      },
    });

    const failure = await rejection(run(['add', OWNER], context(sink, state), h.seams));

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('owner_add_failed');
    expect((failure as CliError).message).toContain('l1');
    expect((failure as CliError).message).toContain('l1 bundler refused');
    expect((failure as CliError).message).toContain('the other chain may have changed');
    expect(findRow().owners.l1).toEqual([SAFE]);
    expect(findRow().owners.l2).toEqual([SAFE, OWNER]);
  });

  it('omits the may-have-changed note when the other chain was an unchanged no-op', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates({
      l2: { owners: [SAFE, OWNER], threshold: 2n },
    });
    const h = harness({
      onTx: (chain) => {
        if (chain === 'l1') throw new Error('l1 bundler refused');
      },
    });

    const failure = await rejection(run(['add', OWNER], context(sink, state), h.seams));

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).message).toContain('l1');
    expect((failure as CliError).message).toContain('l1 bundler refused');
    expect((failure as CliError).message).not.toContain('may have changed');
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.chain).toBe('l1');
    expect(findRow().owners.l1).toEqual([SAFE]);
    expect(findRow().owners.l2).toEqual([SAFE, OWNER]);
  });

  it('adds multiple comma-separated addresses sequentially on both chains', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      txHash: (chain, index) =>
        chain === 'l1' ? `0xbeef${String(index)}` : `0xfeed${String(index)}`,
      onTx: (chain, args) => {
        appendOwner(chain === 'l1' ? state.l1 : state.l2, args);
      },
    });

    await run(['add', `${OWNER},${OWNER2}`], context(sink, state), h.seams);

    expect(h.calls).toHaveLength(4);
    for (const chainKey of ['l1', 'l2'] as const) {
      expect(h.calls.filter((call) => call.chain === chainKey).map((call) => call.args)).toEqual([
        [OWNER, 1n],
        [OWNER2, 1n],
      ]);
    }
    expect(sink.data).toEqual({
      action: 'publication.owners',
      name: NAME,
      safe: SAFE,
      addresses: [OWNER, OWNER2],
      chain: 'both',
      changed: true,
      l1: {
        changed: true,
        threshold: 1,
        owners: [SAFE, OWNER, OWNER2],
        txHashes: ['0xbeef0', '0xbeef1'],
      },
      l2: {
        changed: true,
        threshold: 1,
        owners: [SAFE, OWNER, OWNER2],
        txHashes: ['0xfeed0', '0xfeed1'],
      },
    });
    expect(findRow().owners.l1).toEqual([SAFE, OWNER, OWNER2]);
    expect(findRow().owners.l2).toEqual([SAFE, OWNER, OWNER2]);

    const lines = sink.human.split('\n');
    const l2ChainLine = lines.findIndex((line) => /^\s+l2\s+:/.test(line));
    const l1ChainLine = lines.findIndex((line) => /^\s+l1\s+:/.test(line));
    expect(l2ChainLine).toBeGreaterThan(-1);
    expect(l1ChainLine).toBeGreaterThan(l2ChainLine);
    const l2TxLines = lines.filter((line) => line.includes('tx (l2)'));
    const l1TxLines = lines.filter((line) => line.includes('tx (l1)'));
    expect(l2TxLines).toHaveLength(2);
    expect(l2TxLines[0]).toContain('0xfeed0');
    expect(l2TxLines[1]).toContain('0xfeed1');
    expect(l1TxLines).toHaveLength(2);
    expect(l1TxLines[0]).toContain('0xbeef0');
    expect(l1TxLines[1]).toContain('0xbeef1');
  });

  it('trims whitespace around comma-separated addresses', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      onTx: (_chain, args) => {
        appendOwner(state.l2, args);
      },
    });

    await run(['add', `  ${OWNER} , ${OWNER2}  `, '--chain', 'l2'], context(sink, state), h.seams);

    expect(sink.data).toMatchObject({ addresses: [OWNER, OWNER2] });
    expect(h.calls.map((call) => call.args)).toEqual([
      [OWNER, 1n],
      [OWNER2, 1n],
    ]);
  });

  it('dedupes addresses case-insensitively preserving first order', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      onTx: (_chain, args) => {
        appendOwner(state.l2, args);
      },
    });
    const upperEoa = EOA.toUpperCase().replace('0X', '0x');

    await run(
      ['add', `${OWNER}, ${EOA}, ${upperEoa}, ${OWNER}`, '--chain', 'l2'],
      context(sink, state),
      h.seams,
    );

    expect(sink.data).toMatchObject({ addresses: [OWNER, getAddress(EOA)] });
    expect(h.calls.map((call) => call.args)).toEqual([
      [OWNER, 1n],
      [getAddress(EOA), 1n],
    ]);
  });

  it('refuses empty items or invalid addresses in a comma list before any tx', async () => {
    upsertPublication(record());
    for (const value of [
      '',
      '   ',
      `${OWNER},`,
      `,${OWNER}`,
      `${OWNER},,${OWNER2}`,
      `not-an-address,${OWNER}`,
      `${OWNER},0x0000000000000000000000000000000000000000`,
      `${OWNER},${SAFE}`,
    ]) {
      const sink = capture();
      const state = chainStates();
      const h = harness();

      const failure = await rejection(run(['add', value], context(sink, state), h.seams));

      expect(failure).toBeInstanceOf(UsageError);
      expect(h.createRunner).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(0);
    }
  });

  it('refuses extra positional arguments and tells the user to separate addresses with commas', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness();

    const failure = await rejection(run(['add', OWNER, OWNER2], context(sink, state), h.seams));

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toContain('comma');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
  });

  it('uses the current threshold for intermediate adds and the explicit threshold on the final add', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      txHash: (_chain, index) => `0xfeed${String(index)}`,
      onTx: (_chain, args) => {
        appendOwner(state.l2, args);
      },
    });

    await run(
      ['add', `${OWNER},${OWNER2},${OWNER3}`, '--threshold', '4', '--chain', 'l2'],
      context(sink, state),
      h.seams,
    );

    expect(h.calls.map((call) => call.args)).toEqual([
      [OWNER, 1n],
      [OWNER2, 1n],
      [OWNER3, 4n],
    ]);
    expect(sink.data).toMatchObject({
      addresses: [OWNER, OWNER2, OWNER3],
      changed: true,
      l2: {
        changed: true,
        threshold: 4,
        owners: [SAFE, OWNER, OWNER2, OWNER3],
        txHashes: ['0xfeed0', '0xfeed1', '0xfeed2'],
      },
    });
    expect(findRow().owners.l2).toEqual([SAFE, OWNER, OWNER2, OWNER3]);
  });

  it('refuses --threshold above current owners plus missing owners before any tx', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness();

    const failure = await rejection(
      run(
        ['add', `${OWNER},${OWNER2}`, '--threshold', '4', '--chain', 'l2'],
        context(sink, state),
        h.seams,
      ),
    );

    expect(failure).toBeInstanceOf(UsageError);
    const message = (failure as UsageError).message;
    expect(message).toContain('l2');
    expect(message).toContain('1..3');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
  });

  it('skips addresses already present on a chain and adds only the missing ones', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates({
      l1: { owners: [SAFE, OWNER], threshold: 2n },
      l2: { owners: [SAFE], threshold: 1n },
    });
    const h = harness({
      onTx: (chain, args) => {
        appendOwner(chain === 'l1' ? state.l1 : state.l2, args);
      },
    });

    await run(['add', `${OWNER},${OWNER2}`], context(sink, state), h.seams);

    expect(h.calls.filter((call) => call.chain === 'l1').map((call) => call.args)).toEqual([
      [OWNER2, 2n],
    ]);
    expect(h.calls.filter((call) => call.chain === 'l2').map((call) => call.args)).toEqual([
      [OWNER, 1n],
      [OWNER2, 1n],
    ]);
    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain(OWNER);
    expect(sink.warnings[0]).toContain('already an owner');
    expect(sink.warnings[0]).toContain('skipped');
    expect(sink.warnings[0]).toContain('l1');
    expect(sink.data).toMatchObject({
      addresses: [OWNER, OWNER2],
      changed: true,
      l1: { changed: true, threshold: 2, owners: [SAFE, OWNER, OWNER2] },
      l2: { changed: true, threshold: 1, owners: [SAFE, OWNER, OWNER2] },
    });
  });

  it('--chain l1 and --chain l2 add multiple missing owners to only that chain', async () => {
    for (const [chainKey, chainId] of [
      ['l1', 1],
      ['l2', 8453],
    ] as const) {
      upsertPublication(record());
      const sink = capture();
      const state = chainStates();
      const h = harness({
        onTx: (chain, args) => {
          appendOwner(chain === 'l1' ? state.l1 : state.l2, args);
        },
      });

      await run(['add', `${OWNER},${OWNER2}`, '--chain', chainKey], context(sink, state), h.seams);

      expect(h.createRunner).toHaveBeenCalledTimes(1);
      expect(runnerChainId(h.createRunner, 0)).toBe(chainId);
      expect(h.calls).toHaveLength(2);
      expect(h.calls.every((call) => call.chain === chainKey)).toBe(true);
      expect(h.calls.map((call) => call.args)).toEqual([
        [OWNER, 1n],
        [OWNER2, 1n],
      ]);
      expect(sink.data).toMatchObject({
        addresses: [OWNER, OWNER2],
        chain: chainKey,
        changed: true,
      });
      expect(sink.data).not.toHaveProperty(chainKey === 'l1' ? 'l2' : 'l1');
      expect(sink.data[chainKey]).toMatchObject({
        changed: true,
        threshold: 1,
        owners: [SAFE, OWNER, OWNER2],
      });
      const other = chainKey === 'l1' ? 'l2' : 'l1';
      expect(findRow().owners[chainKey]).toEqual([SAFE, OWNER, OWNER2]);
      expect(findRow().owners[other]).toEqual([SAFE]);
    }
  });

  it('stores the landed chain for multiple addresses when the other chain fails', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness({
      onTx: (chain, args) => {
        if (chain === 'l1' && args[0] === OWNER2) {
          throw new Error('l1 bundler refused second add');
        }
        appendOwner(chain === 'l1' ? state.l1 : state.l2, args);
      },
    });

    const failure = await rejection(
      run(['add', `${OWNER},${OWNER2}`], context(sink, state), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('owner_add_failed');
    expect((failure as CliError).message).toContain('l1');
    expect((failure as CliError).message).toContain('l1 bundler refused second add');
    expect((failure as CliError).message).toContain('the other chain may have changed');
    expect(findRow().owners.l1).toEqual([SAFE]);
    expect(findRow().owners.l2).toEqual([SAFE, OWNER, OWNER2]);
  });

  it('names every missing address in owner_not_added when the read-back misses several', async () => {
    upsertPublication(record());
    const sink = capture();
    const state = chainStates();
    const h = harness();

    const failure = await rejection(
      run(['add', `${OWNER},${OWNER2}`, '--chain', 'l2'], context(sink, state), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('owner_not_added');
    const message = (failure as CliError).message;
    expect(message).toContain('l2');
    expect(message).toContain(SAFE);
    expect(message).toContain(OWNER);
    expect(message).toContain(OWNER2);
    expect(h.calls).toHaveLength(2);
    expect(findRow().owners.l2).toEqual([SAFE]);
  });
});

describe('openPublicationRunner chain selection', () => {
  type CreateRunnerOptions = Parameters<PublicationRunnerSeams['createRunner']>[0];
  type SupportInput = Parameters<PublicationRunnerSeams['requestSupport']>[0];
  type NestedOwnerInput = Parameters<PublicationRunnerSeams['readNestedOwner']>[0];

  function runnerHandle(): SafeRunnerHandle {
    return {
      connectToExistingSafe: vi.fn(() => Promise.resolve(SAFE)),
      genericTx: vi.fn(),
    } as unknown as SafeRunnerHandle;
  }

  function runnerContext(
    options: {
      l1?: string[];
      l2?: string[];
      gatewayUrl?: string;
    } = {},
  ): { ctx: CliContext; sink: Sink } {
    const sink = capture();
    const ctx = {
      config: {
        privateKey: KEY,
        entryPoint: '0.7',
        bundler: options.gatewayUrl === undefined ? { url: BUNDLER } : {},
        paymaster: options.gatewayUrl === undefined ? { url: PAYMASTER } : {},
        gateway: { url: options.gatewayUrl, token: undefined },
        github: { token: 'token' },
      },
      out: sink.out,
      rpcs: { L1: options.l1 ?? [RPC], L2: options.l2 ?? [RPC] },
      protocolInfo: { version: '0.1.3', ensRegistry: ENS_REGISTRY },
      ensRegistry: ENS_REGISTRY,
      ipfs: {},
      l1: chain({}),
      l2: chain({}),
    } as unknown as CliContext;
    return { ctx, sink };
  }

  function mocks(): {
    createRunner: ReturnType<
      typeof vi.fn<(options: CreateRunnerOptions) => Promise<SafeRunnerHandle>>
    >;
    requestSupport: ReturnType<typeof vi.fn<(input: SupportInput) => Promise<{ token: string }>>>;
    readNestedOwner: ReturnType<typeof vi.fn<(input: NestedOwnerInput) => Promise<undefined>>>;
    seams: PublicationRunnerSeams;
  } {
    const createRunner = vi.fn((_options: CreateRunnerOptions) => Promise.resolve(runnerHandle()));
    const requestSupport = vi.fn((_input: SupportInput) => Promise.resolve({ token: 'tok' }));
    const readNestedOwner = vi.fn((_input: NestedOwnerInput) => Promise.resolve(undefined));
    return {
      createRunner,
      requestSupport,
      readNestedOwner,
      seams: { createRunner, requestSupport, readNestedOwner },
    };
  }

  it('keeps Base (8453) and the L2 RPC as the default', async () => {
    const { createRunner, seams } = mocks();
    const { ctx } = runnerContext({ l1: ['http://l1.example'], l2: ['http://l2.example'] });

    await openPublicationRunner(ctx, SAFE, seams, 'publication owners add');

    const options = createRunner.mock.calls[0]?.[0];
    expect(options?.chain.id).toBe(8453);
    expect(options?.rpcUrl).toBe('http://l2.example');
  });

  it('targets mainnet (1) and the L1 RPC when asked for l1', async () => {
    const { createRunner, seams } = mocks();
    const { ctx } = runnerContext({ l1: ['http://l1.example'], l2: ['http://l2.example'] });

    await openPublicationRunner(ctx, SAFE, seams, 'publication owners add', 'l1');

    const options = createRunner.mock.calls[0]?.[0];
    expect(options?.chain.id).toBe(1);
    expect(options?.rpcUrl).toBe('http://l1.example');
  });

  it('reports rpc_missing naming the L1 RPC when L1 has no endpoint', async () => {
    const { createRunner, seams } = mocks();
    const { ctx } = runnerContext({ l1: [], l2: [RPC] });

    const failure = await rejection(
      openPublicationRunner(ctx, SAFE, seams, 'publication owners add', 'l1'),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('rpc_missing');
    expect((failure as CliError).message).toContain('L1 RPC');
    expect(createRunner).not.toHaveBeenCalled();
  });

  it('signs up for chain 1 and reads the nested owner on L1 when routed through the gateway', async () => {
    const { createRunner, requestSupport, readNestedOwner, seams } = mocks();
    requestSupport.mockReturnValueOnce(Promise.resolve({ token: 'l1-session' }));
    const { ctx } = runnerContext({
      l1: ['http://l1.example'],
      l2: ['http://l2.example'],
      gatewayUrl: 'https://gateway.example',
    });

    await openPublicationRunner(ctx, SAFE, seams, 'publication owners add', 'l1');

    const nested = readNestedOwner.mock.calls[0]?.[0];
    expect(nested).toMatchObject({
      safe: SAFE,
      rpcUrl: 'http://l1.example',
      chain: 'l1',
    });
    expect(nested).not.toHaveProperty('chainId');

    const support = requestSupport.mock.calls[0]?.[0];
    expect(support).toMatchObject({
      safe: SAFE,
      origin: 'https://gateway.example',
      chainId: 1,
    });

    const options = createRunner.mock.calls[0]?.[0];
    expect(options?.chain.id).toBe(1);
    expect(options?.bundlerUrl).toBe('https://gateway.example/pimlico/rpc/1');
    expect(options?.paymasterUrl).toBe('https://gateway.example/pimlico/rpc/1');
    expect(options?.authToken).toBe('l1-session');
  });

  it('names chain 1 when the L1 gateway signup fails', async () => {
    const { createRunner, requestSupport, seams } = mocks();
    requestSupport.mockReturnValueOnce(Promise.reject(new Error('gateway refused')));
    const { ctx } = runnerContext({
      l1: ['http://l1.example'],
      l2: ['http://l2.example'],
      gatewayUrl: 'https://gateway.example',
    });

    const failure = await rejection(
      openPublicationRunner(ctx, SAFE, seams, 'publication owners add', 'l1'),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('gateway_signup_failed');
    expect((failure as CliError).message).toContain('chain 1');
    expect((failure as CliError).message).toContain('gateway refused');
    expect(createRunner).not.toHaveBeenCalled();
  });
});
