// ============================================================================
// `s2s publication publish` — republish one manuscript from an agreement row.
//
// The chain read, the service and the render are seams, so no test reaches a
// network or Lit. The only real I/O is the publications store in a temp XDG
// directory, because name resolution reads it.
// ============================================================================

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getAddress } from 'viem';

import { toBytes32Id } from '@s2s/soul2soul-shared';

import {
  publicationPublish,
  runPublicationPublish,
  type PublicationPublishSeams,
} from '../src/commands/publication-publish';
import { parseCommandArgs } from '../src/lib/args';
import { CliError, UsageError } from '../src/lib/errors';
import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import { upsertPublication, type PublicationRecord } from '../src/core/publications';
import { fakeSafeAuthorSigner } from './helpers/safe-author';

const SAFE = '0x00000000000000000000000000000000000000aa';
const RECORDS = '0x00000000000000000000000000000000000000b1';
const PUBLICATION_MODULE = '0x00000000000000000000000000000000000000b2';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f2';
const RPC = 'http://127.0.0.1:0/test-rpc';
const NAME = 'demo.soul2soul.eth';
const AUTHOR = '0x00000000000000000000000000000000000000c1';
const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
const ROOT = 'bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-publication-publish-test-'));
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
  logs: string[];
}

function capture(): Sink {
  const sink: Sink = {
    out: undefined as unknown as CliOut,
    data: {},
    human: '',
    warnings: [],
    logs: [],
  };
  sink.out = {
    json: true,
    log: (message: string) => sink.logs.push(message),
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
  /** Genesis ids the module says are no longer in force. */
  ended?: Set<string>;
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
  return vi.fn((call: { functionName: string; args?: readonly unknown[] }): Promise<unknown> => {
    if (call.functionName === 'getAgreementCount') {
      return Promise.resolve(BigInt(state.count ?? state.agreements.length));
    }
    if (call.functionName === 'getAgreements') {
      const [offset, limit] = call.args as [bigint, bigint];
      const start = Number(offset);
      return Promise.resolve(state.agreements.slice(start, start + Number(limit)));
    }
    if (call.functionName === 'hasAgreement') {
      const id = String(call.args?.[0] ?? '').toLowerCase();
      return Promise.resolve(!(state.ended?.has(id) ?? false));
    }
    return Promise.reject(new Error(`unexpected ${call.functionName}`));
  });
}

interface RenderResult {
  success: boolean;
  cid?: string;
  error?: string;
  trace?: unknown[];
}

interface Harness {
  seams: PublicationPublishSeams;
  readContract: ReturnType<typeof vi.fn>;
  openService: ReturnType<typeof vi.fn>;
  render: ReturnType<typeof vi.fn>;
}

function harness(
  state: ChainState,
  options: { render?: RenderResult; renderThrows?: Error } = {},
): Harness {
  const readContract = readClient(state);
  const openService = vi.fn(() =>
    Promise.resolve({
      subdomain: NAME,
      manifestVersion: undefined,
      pinnedManifest: undefined,
    }),
  );
  const render = vi.fn(() => {
    if (options.renderThrows) return Promise.reject(options.renderThrows);
    return Promise.resolve(
      options.render ?? {
        success: true,
        cid: ROOT,
        trace: [
          JSON.stringify({
            success: true,
            hash: '0xrootwrite',
            receipt: { status: 1, blockNumber: 7 },
          }),
        ],
      },
    );
  });

  return {
    seams: {
      readContract: (ctx: CliContext, call: Parameters<CliContext['l2']['readContract']>[0]) =>
        ctx.l2.readContract(call),
      resolveSafe: () => Promise.resolve({ address: SAFE }),
      resolveModules: () =>
        Promise.resolve({ configModule: RECORDS, publicationModule: PUBLICATION_MODULE }),
      openService,
      readAuthorSafe: () => Promise.resolve(AUTHOR),
      render,
    } as unknown as PublicationPublishSeams,
    readContract,
    openService,
    render,
  };
}

function context(sink: Sink, l2: { readContract: unknown }): CliContext {
  return {
    config: {
      lit: { usageKey: 'usage-key' },
      gateway: { url: undefined },
    },
    out: sink.out,
    rpcs: { L1: [RPC], L2: [RPC] },
    ensRegistry: ENS_REGISTRY,
    l1: {},
    l2,
    lit: {},
    signer: {},
    safeAuthorSigner: (safe: string) => fakeSafeAuthorSigner(safe),
    protocolInfo: { version: 'test' },
  } as unknown as CliContext;
}

async function run(argv: string[], ctx: CliContext, seams: PublicationPublishSeams) {
  const parsed = parseCommandArgs(argv, publicationPublish.flags);
  await runPublicationPublish(ctx, parsed, seams);
}

function failureOf(value: Promise<unknown>): Promise<unknown> {
  return value.then(() => undefined).catch((error: unknown) => error);
}

describe('publication publish', () => {
  it('republishes the resolved row with one manuscript render and reports the root write', async () => {
    upsertPublication(record());
    const state: ChainState = {
      agreements: [agreement(1700000000, 0), agreement(1700000060, 1)],
    };
    const sink = capture();
    const h = harness(state);

    await run(['2'], context(sink, { readContract: h.readContract }), h.seams);

    expect(h.render).toHaveBeenCalledTimes(1);
    const call = h.render.mock.calls[0] as unknown[];
    const row = state.agreements[1] as Agreement;
    expect(call[0]).toBe('publish');
    expect(call[6]).toBe(getAddress(SAFE));
    expect(call[6]).not.toBe(getAddress(AUTHOR));
    expect(call[7]).toBe(NAME);
    expect(call[8]).toEqual([row.genesis]);
    expect(call[12]).toBeUndefined();
    expect(call[13]).toBeUndefined();

    expect(sink.data).toEqual({
      action: 'publication.publish',
      name: NAME,
      safe: SAFE,
      genesis: row.genesis,
      agreement: { position: 2, author: AUTHOR, cid: row.cid },
      rootCid: ROOT,
      txHash: '0xrootwrite',
    });
    expect(sink.human.split('\n')).toEqual([
      '  publication : demo.soul2soul.eth',
      `  safe        : ${SAFE}`,
      `  agreement   : #2 ${row.genesis.slice(0, 10)}…${row.genesis.slice(-4)}`,
      `  manuscript  : ${row.cid.slice(0, 10)}…${row.cid.slice(-4)}`,
      `  root        : ${ROOT}`,
      '  tx          : 0xrootwrite',
    ]);
    expect(sink.logs.some((line) => line.includes('root cid written on-chain'))).toBe(true);
  });

  it('succeeds without a root tx in the trace and warns once', async () => {
    upsertPublication(record());
    const state: ChainState = { agreements: [agreement(1700000000, 0)] };
    const sink = capture();
    const h = harness(state, { render: { success: true, cid: ROOT, trace: [] } });

    await run(['1'], context(sink, { readContract: h.readContract }), h.seams);

    expect(sink.data).toMatchObject({ rootCid: ROOT });
    expect(sink.data).not.toHaveProperty('txHash');
    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain('trace carries no root-CID write result');
  });

  it('refuses a failed render with publish_failed carrying the action words', async () => {
    upsertPublication(record());
    const state: ChainState = { agreements: [agreement(1700000000, 0)] };
    const sink = capture();
    const h = harness(state, {
      render: { success: false, error: 'the action said no' },
    });

    const failure = await failureOf(
      run(['1'], context(sink, { readContract: h.readContract }), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('publish_failed');
    expect((failure as CliError).message).toContain('the action said no');
    expect(sink.data).toEqual({});
  });

  it('refuses row 0 with agreement_not_found naming the count, before any render', async () => {
    upsertPublication(record());
    const state: ChainState = {
      agreements: [agreement(1700000000, 0), agreement(1700000060, 1)],
    };
    const sink = capture();
    const h = harness(state);

    const failure = await failureOf(
      run(['0'], context(sink, { readContract: h.readContract }), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('agreement_not_found');
    expect((failure as CliError).message).toContain('2');
    expect(h.openService).not.toHaveBeenCalled();
    expect(h.render).not.toHaveBeenCalled();
  });

  it('refuses a non-numeric row with agreement_not_found naming the count', async () => {
    upsertPublication(record());
    const state: ChainState = { agreements: [agreement(1700000000, 0)] };
    const sink = capture();
    const h = harness(state);

    const failure = await failureOf(
      run(['first'], context(sink, { readContract: h.readContract }), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('agreement_not_found');
    expect((failure as CliError).message).toContain('1');
    expect(h.render).not.toHaveBeenCalled();
  });

  it('refuses a row past the count with agreement_not_found naming the count', async () => {
    upsertPublication(record());
    const state: ChainState = {
      agreements: [agreement(1700000000, 0), agreement(1700000060, 1)],
    };
    const sink = capture();
    const h = harness(state);

    const failure = await failureOf(
      run(['3'], context(sink, { readContract: h.readContract }), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('agreement_not_found');
    expect((failure as CliError).message).toContain('2');
    expect(h.render).not.toHaveBeenCalled();
  });

  it('refuses a row inside the count but past the rows read, naming both', async () => {
    upsertPublication(record());
    const agreements = Array.from({ length: 1000 }, (_, index) =>
      agreement(1700000000 + index, index),
    );
    const state: ChainState = { agreements, count: 1500 };
    const sink = capture();
    const h = harness(state);

    const failure = await failureOf(
      run(['1200'], context(sink, { readContract: h.readContract }), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('agreement_not_found');
    expect((failure as CliError).message).toContain('1500');
    expect((failure as CliError).message).toContain('1000');
    expect(h.render).not.toHaveBeenCalled();
  });

  it('warns on a short walk before refusing a row past the rows read', async () => {
    upsertPublication(record());
    const state: ChainState = {
      agreements: [agreement(1700000000, 0), agreement(1700000060, 1)],
      count: 3,
    };
    const sink = capture();
    const h = harness(state);

    const failure = await failureOf(
      run(['3'], context(sink, { readContract: h.readContract }), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('agreement_not_found');
    expect((failure as CliError).message).toContain('3');
    expect((failure as CliError).message).toContain('2');
    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain('agreement list changed');
    expect(h.render).not.toHaveBeenCalled();
  });

  it('refuses an ended agreement with agreement_not_in_force naming the genesis and publication', async () => {
    upsertPublication(record());
    const row = agreement(1700000000, 0);
    const state: ChainState = {
      agreements: [row],
      ended: new Set([toBytes32Id(row.genesis).toLowerCase()]),
    };
    const sink = capture();
    const h = harness(state);

    const failure = await failureOf(
      run(['1'], context(sink, { readContract: h.readContract }), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('agreement_not_in_force');
    expect((failure as CliError).message).toContain(row.genesis);
    expect((failure as CliError).message).toContain(NAME);
    expect(h.openService).not.toHaveBeenCalled();
    expect(h.render).not.toHaveBeenCalled();
  });

  it('gates the page on the publication Safe, matching the Safe App, and not on the agreement author', async () => {
    upsertPublication(record());
    const author = '0xab5801a7d398351b8be18c531525c0465e64e72f';
    const row = { ...agreement(1700000000, 0), author };
    const state: ChainState = { agreements: [row] };
    const sink = capture();
    const h = harness(state);

    await run(['1'], context(sink, { readContract: h.readContract }), h.seams);

    const call = h.render.mock.calls[0] as unknown[];
    expect(call[6]).toBe(getAddress(SAFE));
    expect(call[6]).not.toBe(getAddress(author));
    expect(call[8]).toEqual([row.genesis]);
  });

  it('needs a row argument before it reads the chain', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({ agreements: [] });

    const failure = await failureOf(
      run([], context(sink, { readContract: h.readContract }), h.seams),
    );

    expect(failure).toBeInstanceOf(UsageError);
    expect(h.readContract).not.toHaveBeenCalled();
  });
});

describe('publication publish multiple rows', () => {
  it('publishes every row in one render call, in argument order, with multi-row output', async () => {
    upsertPublication(record());
    const state: ChainState = {
      agreements: [agreement(1700000000, 0), agreement(1700000060, 1), agreement(1700000120, 2)],
    };
    const sink = capture();
    const h = harness(state);

    await run(['3, 1'], context(sink, { readContract: h.readContract }), h.seams);

    expect(h.render).toHaveBeenCalledTimes(1);
    const call = h.render.mock.calls[0] as unknown[];
    expect(call[0]).toBe('publish');
    expect(call[8]).toEqual([state.agreements[2]?.genesis, state.agreements[0]?.genesis]);

    const reads = h.readContract.mock.calls.map(
      (entry) => entry[0] as { functionName: string; args?: unknown[] },
    );
    expect(reads.filter((read) => read.functionName === 'getAgreementCount')).toHaveLength(1);
    expect(reads.filter((read) => read.functionName === 'hasAgreement')).toHaveLength(2);
    expect(h.openService).toHaveBeenCalledTimes(1);
    expect(h.openService).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: NAME,
        publicationModule: PUBLICATION_MODULE,
      }),
    );

    expect(sink.data).toEqual({
      action: 'publication.publish',
      name: NAME,
      safe: SAFE,
      agreements: [
        {
          position: 3,
          genesis: state.agreements[2]?.genesis,
          author: AUTHOR,
          cid: state.agreements[2]?.cid,
        },
        {
          position: 1,
          genesis: state.agreements[0]?.genesis,
          author: AUTHOR,
          cid: state.agreements[0]?.cid,
        },
      ],
      rootCid: ROOT,
      txHash: '0xrootwrite',
    });
    expect(sink.data).not.toHaveProperty('genesis');
    expect(sink.data).not.toHaveProperty('agreement');
    const first = state.agreements[0] ?? agreement(0, 0);
    const third = state.agreements[2] ?? agreement(0, 2);
    expect(sink.human.split('\n')).toEqual([
      '  publication : demo.soul2soul.eth',
      `  safe        : ${SAFE}`,
      '  agreements  : 2',
      `  #3  ${third.genesis.slice(0, 10)}…${third.genesis.slice(-4)}  ${third.cid.slice(0, 10)}…${third.cid.slice(-4)}`,
      `  #1  ${first.genesis.slice(0, 10)}…${first.genesis.slice(-4)}  ${first.cid.slice(0, 10)}…${first.cid.slice(-4)}`,
      `  root        : ${ROOT}`,
      '  tx          : 0xrootwrite',
    ]);
  });

  it('collapses duplicates in first-occurrence order and sends only the deduped ids in one render call', async () => {
    upsertPublication(record());
    const first = agreement(1700000000, 0);
    const second = agreement(1700000060, 1);
    const third = agreement(1700000120, 2);
    const state: ChainState = { agreements: [first, second, third] };
    const sink = capture();
    const h = harness(state);

    await run(['3,1,3, 2,1,2'], context(sink, { readContract: h.readContract }), h.seams);

    expect(h.render).toHaveBeenCalledTimes(1);
    const call = h.render.mock.calls[0] as unknown[];
    expect(call[8]).toEqual([third.genesis, first.genesis, second.genesis]);
    const hasAgreementIds = h.readContract.mock.calls
      .map((entry) => entry[0] as { functionName: string; args?: unknown[] })
      .filter((read) => read.functionName === 'hasAgreement')
      .map((read) => String(read.args?.[0]));
    expect(hasAgreementIds).toEqual([third.genesis, first.genesis, second.genesis]);
    expect(sink.data.agreements).toEqual([
      { position: 3, genesis: third.genesis, author: AUTHOR, cid: third.cid },
      { position: 1, genesis: first.genesis, author: AUTHOR, cid: first.cid },
      { position: 2, genesis: second.genesis, author: AUTHOR, cid: second.cid },
    ]);
  });

  it('keeps the single-row JSON and human shape when duplicates collapse to one row', async () => {
    upsertPublication(record());
    const state: ChainState = { agreements: [agreement(1700000000, 0)] };
    const sink = capture();
    const h = harness(state);

    await run(['1,1'], context(sink, { readContract: h.readContract }), h.seams);

    expect(sink.data).toMatchObject({
      genesis: state.agreements[0]?.genesis,
      agreement: { position: 1, author: AUTHOR, cid: state.agreements[0]?.cid },
    });
    expect(sink.data).not.toHaveProperty('agreements');
    expect(sink.human).toContain('  agreement   : #1 ');
  });

  it.each([
    ['1,abc', 'abc'],
    ['1,0', '0'],
    ['1,3', '3'],
    ['1,,2', ''],
  ])(
    'refuses malformed token list %s with agreement_not_found before any render',
    async (arg, token) => {
      upsertPublication(record());
      const state: ChainState = {
        agreements: [agreement(1700000000, 0), agreement(1700000060, 1)],
      };
      const sink = capture();
      const h = harness(state);

      const failure = await failureOf(
        run([arg], context(sink, { readContract: h.readContract }), h.seams),
      );

      expect(failure).toBeInstanceOf(CliError);
      expect((failure as CliError).code).toBe('agreement_not_found');
      expect((failure as CliError).message).toContain(token === '' ? "''" : token);
      expect((failure as CliError).message).toContain('2');
      const reads = h.readContract.mock.calls.map((entry) => entry[0] as { functionName: string });
      expect(reads.map((read) => read.functionName)).toEqual([
        'getAgreementCount',
        'getAgreements',
      ]);
      expect(h.openService).not.toHaveBeenCalled();
      expect(h.render).not.toHaveBeenCalled();
    },
  );

  it('refuses a list with any row past the rows read, naming the row, the count and the read rows', async () => {
    upsertPublication(record());
    const agreements = Array.from({ length: 1000 }, (_, index) =>
      agreement(1700000000 + index, index),
    );
    const state: ChainState = { agreements, count: 1500 };
    const sink = capture();
    const h = harness(state);

    const failure = await failureOf(
      run(['1,1200'], context(sink, { readContract: h.readContract }), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('agreement_not_found');
    expect((failure as CliError).message).toContain('1200');
    expect((failure as CliError).message).toContain('1500');
    expect((failure as CliError).message).toContain('1000');
    expect(h.openService).not.toHaveBeenCalled();
    expect(h.render).not.toHaveBeenCalled();
  });

  it('refuses the whole set when one resolved genesis is no longer in force', async () => {
    upsertPublication(record());
    const first = agreement(1700000000, 0);
    const second = agreement(1700000060, 1);
    const state: ChainState = {
      agreements: [first, second],
      ended: new Set([toBytes32Id(second.genesis).toLowerCase()]),
    };
    const sink = capture();
    const h = harness(state);

    const failure = await failureOf(
      run(['1,2'], context(sink, { readContract: h.readContract }), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('agreement_not_in_force');
    expect((failure as CliError).message).toContain(second.genesis);
    expect(h.openService).not.toHaveBeenCalled();
    expect(h.render).not.toHaveBeenCalled();
  });
});
