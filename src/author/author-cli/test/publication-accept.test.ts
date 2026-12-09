// ============================================================================
// `s2s publication accept` — admit one pending offer.
//
// The chain work is supplied through `PublicationAcceptSeams`, so no test
// builds a bundler client or reaches a network: the list read, the resolvers,
// the drafts and author-name lookups and the runner are fakes. The only real
// I/O is the publications store in a temp XDG directory, because name
// resolution reads it.
// ============================================================================

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toBytes32Id } from '@s2s/soul2soul-shared';
import { S2SPublicationModuleV0_1 } from '@s2s/publication-contracts';

import {
  publicationAccept,
  runPublicationAccept,
  type PublicationAcceptSeams,
} from '../src/commands/publication-accept';
import { parseCommandArgs } from '../src/lib/args';
import { CliError, UsageError } from '../src/lib/errors';
import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import { upsertPublication, type PublicationRecord } from '../src/core/publications';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SAFE = '0x00000000000000000000000000000000000000aa';
const RECORDS = '0x00000000000000000000000000000000000000b1';
const PUBLICATION_MODULE = '0x00000000000000000000000000000000000000b2';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f2';
const RPC = 'http://127.0.0.1:0/test-rpc';
const BUNDLER = 'https://bundler.example';
const PAYMASTER = 'https://paymaster.example';
const NAME = 'demo.soul2soul.eth';
const AUTHOR = '0x00000000000000000000000000000000000000c1';
const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-publication-accept-test-'));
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

interface Offer {
  genesis: string;
  author: string;
  cid: string;
  timestamp: bigint;
}

function offer(index: number, author = AUTHOR): Offer {
  return {
    genesis: `0x${index.toString(16).padStart(64, '0')}`,
    author,
    cid: `${CID}${index}`,
    timestamp: BigInt(1700000000 + index),
  };
}

interface ChainState {
  offers: Offer[];
  offered: Set<string>;
  agreed: Set<string>;
  /** The module's count when it is larger than the rows the pages return (a short walk or the cap). */
  count?: number;
  author?: string;
}

function chain(offers: Offer[]): ChainState {
  return {
    offers,
    offered: new Set(offers.map((row) => toBytes32Id(row.genesis).toLowerCase())),
    agreed: new Set(),
  };
}

function context(
  sink: Sink,
  options: {
    bundlerUrl?: string | undefined;
    paymasterUrl?: string | undefined;
    gatewayUrl?: string | undefined;
  } = {},
): CliContext {
  return {
    config: {
      privateKey: KEY,
      entryPoint: '0.7',
      bundler: { url: 'bundlerUrl' in options ? options.bundlerUrl : BUNDLER },
      paymaster: { url: 'paymasterUrl' in options ? options.paymasterUrl : PAYMASTER },
      gateway: { url: options.gatewayUrl },
    },
    out: sink.out,
    rpcs: { L1: [RPC], L2: [RPC] },
    ensRegistry: ENS_REGISTRY,
    l1: {},
    l2: {},
  } as unknown as CliContext;
}

interface Harness {
  seams: PublicationAcceptSeams;
  resolveSafe: ReturnType<typeof vi.fn>;
  readContract: ReturnType<typeof vi.fn>;
  draftsFor: ReturnType<typeof vi.fn>;
  authors: ReturnType<typeof vi.fn>;
  createRunner: ReturnType<typeof vi.fn>;
  genericTx: ReturnType<typeof vi.fn>;
  connectToExistingSafe: ReturnType<typeof vi.fn>;
  requestSupport: ReturnType<typeof vi.fn>;
}

function harness(
  state: ChainState,
  options: {
    onTx?: (genesis: string) => void;
    hash?: string | null;
    authors?: Map<string, string>;
    requestSupport?: (input: { safe: string }) => Promise<{ token: string }>;
  } = {},
): Harness {
  const readContract = vi.fn((_ctx: CliContext, call: { functionName: string; args?: readonly unknown[] }) => {
    const id = String(call.args?.[0] ?? '').toLowerCase();
    if (call.functionName === 'getOfferCount') {
      return Promise.resolve(BigInt(state.count ?? state.offers.length));
    }
    if (call.functionName === 'getOffers') {
      const [offset, limit] = call.args as [bigint, bigint];
      const start = Number(offset);
      return Promise.resolve(state.offers.slice(start, start + Number(limit)));
    }
    if (call.functionName === 'hasOffer') return Promise.resolve(state.offered.has(id));
    if (call.functionName === 'hasAgreement') return Promise.resolve(state.agreed.has(id));
    if (call.functionName === 'authorOf') return Promise.resolve(state.author ?? AUTHOR);
    return Promise.reject(new Error(`unexpected ${call.functionName}`));
  });

  const genericTx = vi.fn(
    (_address: string, _abi: string, method: string, args: readonly unknown[]) => {
      if (method === 'admit') {
        const id = String(args[0]).toLowerCase();
        state.offered.delete(id);
        state.agreed.add(id);
        options.onTx?.(String(args[0]));
      }
      return Promise.resolve(options.hash === null ? undefined : (options.hash ?? '0xfeed'));
    },
  );
  const connectToExistingSafe = vi.fn(() => Promise.resolve(SAFE));
  const resolveSafe = vi.fn(() => Promise.resolve({ address: SAFE }));
  const draftsFor = vi.fn(() => Promise.resolve(new Map<string, string>()));
  const authors = vi.fn(() => options.authors ?? new Map<string, string>());
  const createRunner = vi.fn(() =>
    Promise.resolve({ connectToExistingSafe, genericTx }),
  );
  const requestSupport = vi.fn(
    options.requestSupport ?? (() => Promise.resolve({ token: 'publication-session' })),
  );

  return {
    seams: {
      readContract,
      resolveSafe,
      resolveModules: () =>
        Promise.resolve({ configModule: RECORDS, publicationModule: PUBLICATION_MODULE }),
      draftsFor,
      authors,
      createRunner,
      requestSupport,
      readNestedOwner: () => Promise.resolve(undefined),
    } as unknown as PublicationAcceptSeams,
    resolveSafe,
    readContract,
    draftsFor,
    authors,
    createRunner,
    genericTx,
    connectToExistingSafe,
    requestSupport,
  };
}

async function run(argv: string[], ctx: CliContext, seams: PublicationAcceptSeams) {
  const parsed = parseCommandArgs(argv, publicationAccept.flags);
  await runPublicationAccept(ctx, parsed, seams);
}

describe('publication accept by number', () => {
  it('sends the genesis of the Nth row and reports it', async () => {
    upsertPublication(record());
    const rows = [offer(0), offer(1)];
    const state = chain(rows);
    const sink = capture();
    const h = harness(state, { authors: new Map([[AUTHOR.toLowerCase(), 'zomi']]) });

    await run(['2'], context(sink), h.seams);

    const sent = toBytes32Id(rows[1]?.genesis ?? '');
    expect(h.genericTx).toHaveBeenCalledWith(
      PUBLICATION_MODULE,
      JSON.stringify(S2SPublicationModuleV0_1),
      'admit',
      [sent],
      false,
    );
    expect(h.connectToExistingSafe).toHaveBeenCalledWith(SAFE);
    expect(sink.data).toEqual({
      action: 'publication.accept',
      name: NAME,
      safe: SAFE,
      publicationModule: PUBLICATION_MODULE,
      genesis: rows[1]?.genesis,
      author: 'zomi',
      number: 2,
      txHash: '0xfeed',
    });
    expect(sink.human.split('\n')).toEqual([
      '  publication : demo.soul2soul.eth',
      `  safe        : ${SAFE}`,
      `  offer       : #2 ${rows[1]?.genesis}`,
      '  author      : zomi',
      '  tx          : 0xfeed',
    ]);
  });

  it('refuses 0 with offer_not_found naming the count, before any runner', async () => {
    upsertPublication(record());
    const state = chain([offer(0), offer(1)]);
    const sink = capture();
    const h = harness(state);

    const failure = await run(['0'], context(sink), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('offer_not_found');
    expect((failure as CliError).message).toContain('2');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.genericTx).not.toHaveBeenCalled();
  });

  it('refuses a number past the count with offer_not_found naming the count', async () => {
    upsertPublication(record());
    const state = chain([offer(0), offer(1)]);
    const sink = capture();
    const h = harness(state);

    const failure = await run(['3'], context(sink), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('offer_not_found');
    expect((failure as CliError).message).toContain('2');
    expect(h.createRunner).not.toHaveBeenCalled();
  });

  it('refuses a number inside the count but past the rows read, naming both', async () => {
    upsertPublication(record());
    const rows = Array.from({ length: 1000 }, (_, index) => offer(index));
    const state = chain(rows);
    state.count = 1500;
    const sink = capture();
    const h = harness(state);

    const failure = await run(['1200'], context(sink), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('offer_not_found');
    expect((failure as CliError).message).toContain('1500');
    expect((failure as CliError).message).toContain('1000');
    expect((failure as CliError).message).not.toContain('is not in the pending list');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.genericTx).not.toHaveBeenCalled();
  });

  it('warns once when a number resolves against a short walk', async () => {
    upsertPublication(record());
    const rows = [offer(0), offer(1)];
    const state = chain(rows);
    state.count = 3;
    const sink = capture();
    const h = harness(state);

    await run(['1'], context(sink), h.seams);

    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain('offer list changed');
    expect(sink.warnings[0]).toContain('#1');
    expect(h.genericTx).toHaveBeenCalledTimes(1);
  });

  it('refuses a non-integer argument as usage', async () => {
    upsertPublication(record());
    const state = chain([offer(0)]);
    const sink = capture();
    const h = harness(state);

    const failure = await run(['first'], context(sink), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    expect(h.readContract).not.toHaveBeenCalled();
  });
});

describe('publication accept by genesis', () => {
  it('sends the named genesis without a number in the result', async () => {
    upsertPublication(record());
    const rows = [offer(0), offer(1)];
    const state = chain(rows);
    const sink = capture();
    const h = harness(state);

    const genesis = rows[1]?.genesis ?? '';
    await run([genesis], context(sink), h.seams);

    expect(h.genericTx).toHaveBeenCalledWith(
      PUBLICATION_MODULE,
      JSON.stringify(S2SPublicationModuleV0_1),
      'admit',
      [toBytes32Id(genesis)],
      false,
    );
    expect(sink.data).toMatchObject({
      action: 'publication.accept',
      genesis,
      author: AUTHOR,
      txHash: '0xfeed',
    });
    expect(sink.data).not.toHaveProperty('number');
  });

  it('admits a genesis past the cap without a number or a # in the human row', async () => {
    upsertPublication(record());
    const rows = Array.from({ length: 1000 }, (_, index) => offer(index));
    const state = chain(rows);
    state.count = 1001;
    const beyond = offer(1001);
    state.offered.add(toBytes32Id(beyond.genesis).toLowerCase());
    const sink = capture();
    const h = harness(state);

    await run([beyond.genesis], context(sink), h.seams);

    expect(h.genericTx).toHaveBeenCalledWith(
      PUBLICATION_MODULE,
      JSON.stringify(S2SPublicationModuleV0_1),
      'admit',
      [toBytes32Id(beyond.genesis)],
      false,
    );
    expect(sink.data).not.toHaveProperty('number');
    expect(sink.data.genesis).toBe(beyond.genesis);
    expect(sink.human).not.toContain('#');
    expect(sink.human).toContain(`  offer       : ${beyond.genesis}`);
  });

  it('refuses a genesis the module does not hold, before any runner', async () => {
    upsertPublication(record());
    const state = chain([offer(0)]);
    const sink = capture();
    const h = harness(state);

    const stranger = `0x${'ee'.repeat(32)}`;
    const failure = await run([stranger], context(sink), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('no_such_offer');
    expect((failure as CliError).message).toContain(stranger);
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.genericTx).not.toHaveBeenCalled();
  });
});

describe('publication accept verification', () => {
  it('fails offer_not_admitted naming what the chain says', async () => {
    upsertPublication(record());
    const state = chain([offer(0)]);
    const sink = capture();
    const h = harness(state, {
      // The userOp answered, but the module still holds the offer.
      onTx: (genesis) => state.offered.add(genesis.toLowerCase()),
    });

    const failure = await run(['1'], context(sink), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('offer_not_admitted');
    expect((failure as CliError).message).toContain('hasOffer=true');
    expect((failure as CliError).message).toContain('hasAgreement=true');
  });
});

describe('publication accept runner', () => {
  it('mints a session for the publication Safe when the gateway routes the run', async () => {
    upsertPublication(record());
    const state = chain([offer(0)]);
    const sink = capture();
    const h = harness(state, {
      requestSupport: (input) =>
        Promise.resolve({ token: `session-for-${input.safe.toLowerCase()}` }),
    });

    await run(
      ['1'],
      context(sink, {
        bundlerUrl: undefined,
        paymasterUrl: undefined,
        gatewayUrl: 'https://gateway.example/',
      }),
      h.seams,
    );

    expect(h.requestSupport).toHaveBeenCalledWith({
      privateKey: KEY,
      safe: SAFE,
      origin: 'https://gateway.example',
      chainId: 8453,
    });
    const runnerOptions = h.createRunner.mock.calls[0]?.[0] as {
      bundlerUrl: string;
      paymasterUrl: string | undefined;
      authToken?: string;
    };
    expect(runnerOptions.bundlerUrl).toBe('https://gateway.example/pimlico/rpc/8453');
    expect(runnerOptions.paymasterUrl).toBe('https://gateway.example/pimlico/rpc/8453');
    expect(runnerOptions.authToken).toBe(`session-for-${SAFE}`);
    expect(h.genericTx).toHaveBeenCalledTimes(1);
  });

  it('keeps explicit endpoints and mints no session', async () => {
    upsertPublication(record());
    const state = chain([offer(0)]);
    const sink = capture();
    const h = harness(state);

    await run(['1'], context(sink, { gatewayUrl: 'https://gateway.example' }), h.seams);

    expect(h.requestSupport).not.toHaveBeenCalled();
    const runnerOptions = h.createRunner.mock.calls[0]?.[0] as {
      bundlerUrl: string;
      paymasterUrl: string | undefined;
      authToken?: string;
    };
    expect(runnerOptions.bundlerUrl).toBe(BUNDLER);
    expect(runnerOptions.paymasterUrl).toBe(PAYMASTER);
    expect(runnerOptions.authToken).toBeUndefined();
  });

  it('omits txHash and the tx line when genericTx answers nothing', async () => {
    upsertPublication(record());
    const rows = [offer(0)];
    const state = chain(rows);
    const sink = capture();
    const h = harness(state, { hash: null });

    await run(['1'], context(sink), h.seams);

    expect(sink.data).not.toHaveProperty('txHash');
    expect(sink.human.split('\n')).toEqual([
      '  publication : demo.soul2soul.eth',
      `  safe        : ${SAFE}`,
      `  offer       : #1 ${rows[0]?.genesis}`,
      `  author      : ${AUTHOR}`,
    ]);
  });
});
