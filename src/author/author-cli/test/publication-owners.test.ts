// ============================================================================
// `s2s publication owners` — read the publication Safe's owner lists.
//
// The chain clients and the Safe resolver are fakes, so no test reaches an RPC.
// The publications store runs in a temp XDG directory because resolution and
// the recorded owners are read from it.
// ============================================================================

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  publicationOwners,
  runPublicationOwners,
  type PublicationOwnersSeams,
} from '../src/commands/publication-owners';
import { parseCommandArgs } from '../src/lib/args';
import { UsageError } from '../src/lib/errors';
import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import {
  readPublications,
  upsertPublication,
  type PublicationRecord,
} from '../src/core/publications';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SAFE = '0x00000000000000000000000000000000000000aa';
const AUTHOR = '0x00000000000000000000000000000000000000b1';
const EOA = '0x00000000000000000000000000000000000000c1';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f2';
const RPC = 'http://127.0.0.1:0/test-rpc';
const BUNDLER = 'https://bundler.example';
const PAYMASTER = 'https://paymaster.example';
const NAME = 'demo.soul2soul.eth';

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

function context(
  sink: Sink,
  state: { l1: ChainState; l2: ChainState },
): CliContext {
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

interface Harness {
  seams: PublicationOwnersSeams;
  genericTx: ReturnType<typeof vi.fn>;
  createRunner: ReturnType<typeof vi.fn>;
}

function harness(
  options: { onTx?: (args: unknown[]) => void; txHash?: string } = {},
): Harness {
  const genericTx = vi.fn((_address, _abi, _method, args: unknown[]) => {
    options.onTx?.(args);
    return Promise.resolve(options.txHash ?? '0xfeed');
  });
  const createRunner = vi.fn(() =>
    Promise.resolve({
      connectToExistingSafe: vi.fn(() => Promise.resolve(SAFE)),
      genericTx,
    }),
  );
  return {
    seams: {
      resolveSafe: () => Promise.resolve({ address: SAFE }),
      createRunner,
      requestSupport: () => Promise.resolve({ token: 'publication-session' }),
      readNestedOwner: () => Promise.resolve(undefined),
    } as unknown as PublicationOwnersSeams,
    genericTx,
    createRunner,
  };
}

async function run(argv: string[], ctx: CliContext, seams: PublicationOwnersSeams) {
  const parsed = parseCommandArgs(argv, publicationOwners.flags);
  await runPublicationOwners(ctx, parsed, seams);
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
    expect(sink.human).toContain(`recorded`);
    expect(sink.human).toContain(`l1 [${SAFE}], l2 [${SAFE}]`);
    expect(h.genericTx).not.toHaveBeenCalled();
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

    const failure = await run([], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toContain('no publications recorded');
  });

  it('refuses several recorded rows with no --name', async () => {
    upsertPublication(record(NAME));
    upsertPublication(record('other.soul2soul.eth'));
    const sink = capture();
    const h = harness();
    const state = { l2: {}, l1: {} };

    const failure = await run([], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toContain(NAME);
    expect((failure as UsageError).message).toContain('other.soul2soul.eth');
    expect((failure as UsageError).message).toContain('--name');
  });
});
