// ============================================================================
// `s2s publication agreed` — the agreements a publication holds.
//
// The Safe and module resolvers are seams, and `readContract` is a fake keyed
// by `functionName`, so no test reaches a network: the only real I/O is the
// publications store in a temp XDG directory, because name resolution reads it.
// ============================================================================

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  publicationAgreed,
  runPublicationAgreed,
  type PublicationAgreedSeams,
} from '../src/commands/publication-agreed';
import { parseCommandArgs } from '../src/lib/args';
import { CliError, UsageError } from '../src/lib/errors';
import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import { upsertPublication, type PublicationRecord } from '../src/core/publications';

const SAFE = '0x00000000000000000000000000000000000000aa';
const RECORDS = '0x00000000000000000000000000000000000000b1';
const PUBLICATION_MODULE = '0x00000000000000000000000000000000000000b2';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f2';
const RPC = 'http://127.0.0.1:0/test-rpc';
const NAME = 'demo.soul2soul.eth';
const AUTHOR = '0x00000000000000000000000000000000000000c1';
const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-publication-agreed-test-'));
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
    recordsModule: RECORDS,
    publicationModule: PUBLICATION_MODULE,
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
    warn: (message: string) => sink.warnings.push(message),
    result: (data: unknown, human?: string) => {
      sink.data = data as Record<string, unknown>;
      sink.human = human ?? '';
    },
  };
  return sink;
}

interface Agreement {
  genesis: string;
  author: string;
  cid: string;
  timestamp: bigint;
}

interface ChainState {
  agreements: Agreement[];
  /** The module's count when it is larger than the rows the pages return. */
  count?: number;
  failure?: Error;
  failOn?: 'count' | 'page';
}

function agreement(timestamp: number, index = 0): Agreement {
  return {
    genesis: `0x${index.toString(16).padStart(64, '0')}`,
    author: AUTHOR,
    cid: `${CID}${index}`,
    timestamp: BigInt(timestamp),
  };
}

function readClient(state: ChainState) {
  const readContract = vi.fn(
    (call: { functionName: string; args?: readonly unknown[] }): Promise<unknown> => {
      if (state.failure && (state.failOn === undefined || state.failOn === 'count')) {
        if (call.functionName === 'getAgreementCount') return Promise.reject(state.failure);
      }
      if (call.functionName === 'getAgreementCount') {
        return Promise.resolve(BigInt(state.count ?? state.agreements.length));
      }
      if (call.functionName === 'getAgreements') {
        if (state.failure && state.failOn === 'page') return Promise.reject(state.failure);
        const [offset, limit] = call.args as [bigint, bigint];
        const start = Number(offset);
        return Promise.resolve(state.agreements.slice(start, start + Number(limit)));
      }
      return Promise.reject(new Error(`unexpected ${call.functionName}`));
    },
  );
  return { readContract };
}

function context(sink: Sink, l2: { readContract: unknown }): CliContext {
  return {
    out: sink.out,
    rpcs: { L1: [RPC], L2: [RPC] },
    ensRegistry: ENS_REGISTRY,
    l1: {},
    l2,
  } as unknown as CliContext;
}

interface Harness {
  seams: PublicationAgreedSeams;
  resolveSafe: ReturnType<typeof vi.fn>;
  resolveModules: ReturnType<typeof vi.fn>;
}

function harness(): Harness {
  const resolveSafe = vi.fn(() => Promise.resolve({ address: SAFE }));
  const resolveModules = vi.fn(() =>
    Promise.resolve({ configModule: RECORDS, publicationModule: PUBLICATION_MODULE }),
  );
  return {
    seams: {
      resolveSafe,
      resolveModules,
      readContract: (ctx: CliContext, call: Parameters<CliContext['l2']['readContract']>[0]) =>
        ctx.l2.readContract(call),
    } as unknown as PublicationAgreedSeams,
    resolveSafe,
    resolveModules,
  };
}

async function run(argv: string[], ctx: CliContext, seams: PublicationAgreedSeams) {
  const parsed = parseCommandArgs(argv, publicationAgreed.flags);
  await runPublicationAgreed(ctx, parsed, seams);
}

describe('publication agreed', () => {
  it('prints the header and one line per agreement, and the JSON envelope', async () => {
    upsertPublication(record());
    const state: ChainState = {
      agreements: [agreement(1700000000, 0), agreement(1700000060, 1)],
    };
    const sink = capture();
    const h = harness();

    await run([], context(sink, readClient(state)), h.seams);

    expect(sink.data).toEqual({
      action: 'publication.agreed',
      name: NAME,
      safe: SAFE,
      publicationModule: PUBLICATION_MODULE,
      count: 2,
      agreements: [
        {
          position: 1,
          genesis: state.agreements[0]?.genesis,
          author: AUTHOR,
          cid: state.agreements[0]?.cid,
          since: 1700000000,
        },
        {
          position: 2,
          genesis: state.agreements[1]?.genesis,
          author: AUTHOR,
          cid: state.agreements[1]?.cid,
          since: 1700000060,
        },
      ],
    });
    expect(sink.human.split('\n')).toEqual([
      '  publication : demo.soul2soul.eth',
      `  safe        : ${SAFE}`,
      `  module      : ${PUBLICATION_MODULE}`,
      '  agreements  : 2',
      `  1  0x00000000…0000  ${AUTHOR.slice(0, 10)}…${AUTHOR.slice(-4)}  ${`${CID}0`.slice(0, 10)}…${`${CID}0`.slice(-4)}  1700000000`,
      `  2  0x00000000…0001  ${AUTHOR.slice(0, 10)}…${AUTHOR.slice(-4)}  ${`${CID}1`.slice(0, 10)}…${`${CID}1`.slice(-4)}  1700000060`,
    ]);
  });

  it('prints none for an empty agreement list', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness();

    await run([], context(sink, readClient({ agreements: [] })), h.seams);

    expect(sink.data).toMatchObject({ count: 0, agreements: [] });
    expect(sink.human).toBe(
      [
        '  publication : demo.soul2soul.eth',
        `  safe        : ${SAFE}`,
        `  module      : ${PUBLICATION_MODULE}`,
        '  agreements  : none',
      ].join('\n'),
    );
  });

  it('pages a count above one page and caps at 1000 with shown', async () => {
    upsertPublication(record());
    const agreements = Array.from({ length: 1500 }, (_, index) =>
      agreement(1700000000 + index, index),
    );
    const sink = capture();
    const h = harness();
    const client = readClient({ agreements });

    await run([], context(sink, client), h.seams);

    const pages = client.readContract.mock.calls
      .map((call) => call[0] as { functionName: string; args?: unknown[] })
      .filter((call) => call.functionName === 'getAgreements');
    expect(pages.map((call) => call.args)).toEqual(
      Array.from({ length: 10 }, (_, index) => [BigInt(index * 100), 100n]),
    );
    expect(sink.data).toMatchObject({ count: 1500, shown: 1000 });
    expect(sink.data.agreements).toHaveLength(1000);
    expect(sink.data).not.toHaveProperty('short');
  });

  it('reports a short walk with short true and one warning', async () => {
    upsertPublication(record());
    const state: ChainState = {
      agreements: [agreement(1700000000, 0), agreement(1700000060, 1)],
      count: 3,
    };
    const sink = capture();
    const h = harness();

    await run([], context(sink, readClient(state)), h.seams);

    expect(sink.data).toMatchObject({ count: 3, short: true });
    expect(sink.data).not.toHaveProperty('shown');
    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain('agreement list changed');
    expect(sink.warnings[0]).toContain('2 of 3');
  });

  it('keeps a duplicated genesis once when a removal shifted the pages', async () => {
    upsertPublication(record());
    const first = agreement(1700000000, 0);
    const second = agreement(1700000060, 1);
    const client = {
      readContract: vi.fn((call: { functionName: string; args?: readonly unknown[] }) => {
        if (call.functionName === 'getAgreementCount') return Promise.resolve(3n);
        if (call.functionName === 'getAgreements') {
          const [offset] = call.args as [bigint, bigint];
          const start = Number(offset);
          if (start === 0) return Promise.resolve([first, second]);
          if (start === 2) return Promise.resolve([second, first]);
          return Promise.resolve([]);
        }
        return Promise.reject(new Error('unexpected'));
      }),
    };
    const sink = capture();
    const h = harness();

    await run([], context(sink, client), h.seams);

    expect(sink.data.agreements).toHaveLength(2);
    expect((sink.data.agreements as { genesis: string }[]).map((row) => row.genesis)).toEqual([
      first.genesis,
      second.genesis,
    ]);
  });

  it('refuses an unreadable page with agreements_read_failed and the RPC words', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness();

    const failure = await run(
      [],
      context(sink, readClient({ agreements: [agreement(1700000000)], failure: new Error('rpc said no'), failOn: 'page' })),
      h.seams,
    )
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('agreements_read_failed');
    expect((failure as CliError).message).toContain('rpc said no');
  });

  it('names the create command when no publication is recorded', async () => {
    const sink = capture();
    const h = harness();

    const failure = await run([], context(sink, readClient({ agreements: [] })), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as Error).message).toContain('publication new');
    expect(h.resolveSafe).not.toHaveBeenCalled();
  });

  it('names the recorded publications and asks for --name when several exist', async () => {
    upsertPublication(record('one.soul2soul.eth'));
    upsertPublication(record('two.soul2soul.eth'));
    const sink = capture();
    const h = harness();

    const failure = await run([], context(sink, readClient({ agreements: [] })), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as Error).message).toContain('one.soul2soul.eth');
    expect((failure as Error).message).toContain('two.soul2soul.eth');
    expect((failure as Error).message).toContain('--name');
    expect(h.resolveSafe).not.toHaveBeenCalled();
  });
});
