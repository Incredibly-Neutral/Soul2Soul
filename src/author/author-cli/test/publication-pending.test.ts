// ============================================================================
// `s2s publication pending` — the offers a publication has not matched.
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
  publicationPending,
  runPublicationPending,
  type PublicationPendingSeams,
} from '../src/commands/publication-pending';
import { parseCommandArgs } from '../src/lib/args';
import { CliError, UsageError } from '../src/lib/errors';
import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import { upsertPublication, type PublicationRecord } from '../src/core/publications';

const SAFE = '0x00000000000000000000000000000000000000aa';
const RECORDS = '0x00000000000000000000000000000000000000b1';
const PUBLICATION_MODULE = '0x00000000000000000000000000000000000000b2';
const OTHER_MODULE = '0x00000000000000000000000000000000000000b3';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f2';
const RPC = 'http://127.0.0.1:0/test-rpc';
const NAME = 'demo.soul2soul.eth';
const GENESIS = `0x${'ab'.repeat(32)}`;
const AUTHOR = '0x00000000000000000000000000000000000000c1';
const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-publication-pending-test-'));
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

interface ChainState {
  offers: Offer[];
  failure?: Error;
}

function offer(timestamp: number, index = 0): Offer {
  return {
    genesis: `${GENESIS.slice(0, -2)}${String(index).padStart(2, '0')}`,
    author: AUTHOR,
    cid: `${CID}${index}`,
    timestamp: BigInt(timestamp),
  };
}

function readClient(state: ChainState) {
  const readContract = vi.fn(
    (call: { functionName: string; args?: readonly unknown[] }): Promise<unknown> => {
      if (state.failure) return Promise.reject(state.failure);
      if (call.functionName === 'getOfferCount') {
        return Promise.resolve(BigInt(state.offers.length));
      }
      if (call.functionName === 'getOffers') {
        const [offset, limit] = call.args as [bigint, bigint];
        const start = Number(offset);
        return Promise.resolve(state.offers.slice(start, start + Number(limit)));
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
  seams: PublicationPendingSeams;
  resolveSafe: ReturnType<typeof vi.fn>;
  resolveModules: ReturnType<typeof vi.fn>;
  draftsFor: ReturnType<typeof vi.fn>;
  authors: ReturnType<typeof vi.fn>;
}

function harness(
  options: {
    publicationModule?: string | undefined;
    drafts?: (safe: string) => Promise<Map<string, string>>;
    authors?: Map<string, string>;
  } = {},
): Harness {
  const publicationModule =
    'publicationModule' in options ? options.publicationModule : PUBLICATION_MODULE;
  const resolveSafe = vi.fn(() => Promise.resolve({ address: SAFE }));
  const resolveModules = vi.fn(() =>
    Promise.resolve({ configModule: RECORDS, publicationModule }),
  );
  const draftsFor = vi.fn((_ctx: CliContext, safe: string) =>
    options.drafts ? options.drafts(safe) : Promise.resolve(new Map<string, string>()),
  );
  const authors = vi.fn(() => options.authors ?? new Map<string, string>());
  return {
    seams: {
      resolveSafe,
      resolveModules,
      readContract: (ctx: CliContext, call: Parameters<CliContext['l2']['readContract']>[0]) =>
        ctx.l2.readContract(call),
      draftsFor,
      authors,
    } as unknown as PublicationPendingSeams,
    resolveSafe,
    resolveModules,
    draftsFor,
    authors,
  };
}

async function run(argv: string[], ctx: CliContext, seams: PublicationPendingSeams) {
  const parsed = parseCommandArgs(argv, publicationPending.flags);
  await runPublicationPending(ctx, parsed, seams);
}

describe('publication pending', () => {
  it('prints the header and one line per offer, and the JSON envelope', async () => {
    upsertPublication(record());
    const state: ChainState = { offers: [offer(1700000000, 0), offer(1700000060, 1)] };
    const sink = capture();
    const h = harness();

    await run([], context(sink, readClient(state)), h.seams);

    expect(sink.data).toEqual({
      action: 'publication.pending',
      name: NAME,
      safe: SAFE,
      publicationModule: PUBLICATION_MODULE,
      count: 2,
      offers: [
        {
          number: 1,
          genesis: state.offers[0]?.genesis,
          author: AUTHOR,
          timestamp: 1700000000,
        },
        {
          number: 2,
          genesis: state.offers[1]?.genesis,
          author: AUTHOR,
          timestamp: 1700000060,
        },
      ],
    });
    expect(sink.human.split('\n')).toEqual([
      '  publication : demo.soul2soul.eth',
      `  safe        : ${SAFE}`,
      `  module      : ${PUBLICATION_MODULE}`,
      '  pending offers : 2',
      `  1  ${state.offers[0]?.genesis}  ${AUTHOR}  2023-11-14T22:13:20.000Z`,
      `  2  ${state.offers[1]?.genesis}  ${AUTHOR}  2023-11-14T22:14:20.000Z`,
    ]);
  });

  it('prints none for an empty offer list', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness();

    await run([], context(sink, readClient({ offers: [] })), h.seams);

    expect(sink.data).toMatchObject({ count: 0, offers: [] });
    expect(sink.human).toBe(
      [
        '  publication : demo.soul2soul.eth',
        `  safe        : ${SAFE}`,
        `  module      : ${PUBLICATION_MODULE}`,
        '  pending offers : none',
      ].join('\n'),
    );
  });

  it('pages a count above one page and prints no cap line at 250', async () => {
    upsertPublication(record());
    const offers = Array.from({ length: 250 }, (_, index) => offer(1700000000 + index, index));
    const sink = capture();
    const h = harness();
    const client = readClient({ offers });

    await run([], context(sink, client), h.seams);

    const pages = client.readContract.mock.calls
      .map((call) => call[0] as { functionName: string; args?: unknown[] })
      .filter((call) => call.functionName === 'getOffers');
    expect(pages.map((call) => call.args)).toEqual([
      [0n, 100n],
      [100n, 100n],
      [200n, 50n],
    ]);
    expect(sink.data).toMatchObject({ count: 250 });
    expect((sink.data.offers as unknown[]).length).toBe(250);
    expect((sink.data.offers as { timestamp: number }[])[0]?.timestamp).toBe(1700000000);
    expect(sink.human).not.toContain('not shown');
    expect(sink.human.split('\n')).toHaveLength(4 + 250);
  });

  it('shows the first 1000 and says how many the cap left out', async () => {
    upsertPublication(record());
    const offers = Array.from({ length: 1001 }, (_, index) => offer(1700000000 + index, index));
    const sink = capture();
    const h = harness();
    const client = readClient({ offers });

    await run([], context(sink, client), h.seams);

    expect((sink.data.offers as unknown[]).length).toBe(1000);
    expect(sink.data).toMatchObject({ count: 1001, shown: 1000 });
    expect(sink.human.split('\n').at(-1)).toBe(
      '  not shown   : 1 more offers (showing the first 1000)',
    );
  });

  it('says read again instead of a remainder when the walk ends short', async () => {
    upsertPublication(record());
    const offers = Array.from({ length: 250 }, (_, index) => offer(1700000000 + index, index));
    const sink = capture();
    const h = harness();
    const readContract = vi.fn(
      (call: { functionName: string; args?: readonly unknown[] }): Promise<unknown> => {
        if (call.functionName === 'getOfferCount') return Promise.resolve(250n);
        const [offset] = call.args as [bigint, bigint];
        const start = Number(offset);
        if (start === 0) return Promise.resolve(offers.slice(0, 100));
        if (start === 100) return Promise.resolve(offers.slice(100, 120));
        return Promise.resolve([]);
      },
    );

    await run([], context(sink, { readContract }), h.seams);

    expect((sink.data.offers as unknown[]).length).toBe(120);
    expect(sink.data).not.toHaveProperty('shown');
    expect(sink.human).not.toContain('not shown');
    expect(sink.human).toContain(
      '  read again  : the offer list changed during the walk',
    );
  });

  it('prints a genesis once when a later page repeats it', async () => {
    upsertPublication(record());
    const offers = Array.from({ length: 150 }, (_, index) => offer(1700000000 + index, index));
    const repeated = offers[0];
    if (repeated) offers[100] = { ...repeated };
    const sink = capture();
    const h = harness();

    await run([], context(sink, readClient({ offers })), h.seams);

    const genesis = repeated?.genesis;
    const rows = sink.data.offers as { genesis: string }[];
    expect(rows).toHaveLength(149);
    expect(rows.filter((row) => row.genesis === genesis)).toHaveLength(1);
    expect(sink.human.split('\n').filter((line) => line.includes(genesis ?? ''))).toHaveLength(1);
  });

  it('prints the drafts label in place of the genesis and the pet name in place of the address', async () => {
    upsertPublication(record());
    const state: ChainState = { offers: [offer(1700000000, 0)] };
    const sink = capture();
    const genesis = state.offers[0]?.genesis ?? '';
    const h = harness({
      drafts: () => Promise.resolve(new Map([[genesis.toLowerCase(), 'My Story']])),
      authors: new Map([[AUTHOR.toLowerCase(), 'zomi']]),
    });

    await run([], context(sink, readClient(state)), h.seams);

    expect(sink.data.offers).toEqual([
      {
        number: 1,
        genesis,
        author: AUTHOR,
        timestamp: 1700000000,
        label: 'My Story',
        authorName: 'zomi',
      },
    ]);
    expect(sink.human.split('\n').at(-1)).toBe(
      '  1  My Story  zomi  2023-11-14T22:13:20.000Z',
    );
    expect(h.draftsFor).toHaveBeenCalledTimes(1);
  });

  it('falls back to the address when no pet name is filed for that Safe', async () => {
    upsertPublication(record());
    const state: ChainState = { offers: [offer(1700000000, 0)] };
    const sink = capture();
    const h = harness({
      authors: new Map([['0x00000000000000000000000000000000000000ff', 'someone-else']]),
    });

    await run([], context(sink, readClient(state)), h.seams);

    expect((sink.data.offers as { authorName?: string }[])[0]?.authorName).toBeUndefined();
    expect(sink.human).toContain(`  ${AUTHOR}  `);
  });

  it('degrades an unreadable drafts log to no labels with a warning naming the Safe', async () => {
    upsertPublication(record());
    const state: ChainState = { offers: [offer(1700000000, 0)] };
    const sink = capture();
    const h = harness({
      drafts: () => Promise.reject(new Error('rpc refused the page')),
    });

    await run([], context(sink, readClient(state)), h.seams);

    const genesis = state.offers[0]?.genesis ?? '';
    expect(sink.data.offers).toEqual([
      { number: 1, genesis, author: AUTHOR, timestamp: 1700000000 },
    ]);
    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain(AUTHOR);
    expect(sink.warnings[0]).toContain('rpc refused the page');
  });

  it('numbers two rows in the order the module returns them', async () => {
    upsertPublication(record());
    const state: ChainState = { offers: [offer(1700000000, 0), offer(1700000060, 1)] };
    const sink = capture();
    const h = harness();

    await run([], context(sink, readClient(state)), h.seams);

    const rows = sink.data.offers as { number: number; genesis: string }[];
    expect(rows.map((row) => row.number)).toEqual([1, 2]);
    expect(rows.map((row) => row.genesis)).toEqual(state.offers.map((row) => row.genesis));
    expect(sink.human.split('\n').slice(4)).toEqual([
      `  1  ${state.offers[0]?.genesis}  ${AUTHOR}  2023-11-14T22:13:20.000Z`,
      `  2  ${state.offers[1]?.genesis}  ${AUTHOR}  2023-11-14T22:14:20.000Z`,
    ]);
  });

  it('fails with publication_module_missing when the publication module is absent', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({ publicationModule: undefined });

    const failure = await run([], context(sink, readClient({ offers: [] })), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('publication_module_missing');
    expect((failure as CliError).message).toContain(SAFE);
    expect((failure as CliError).message).toContain('modules enabled');
  });

  it('fails with offers_read_failed carrying the underlying text', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness();
    const client = readClient({ offers: [], failure: new Error('execution reverted: no reader') });

    const failure = await run([], context(sink, client), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('offers_read_failed');
    expect((failure as CliError).message).toContain('execution reverted: no reader');
  });
});

describe('publication pending name resolution', () => {
  it('refuses several store rows without --name', async () => {
    upsertPublication(record(NAME));
    upsertPublication(record('other.soul2soul.eth'));
    const sink = capture();
    const h = harness();

    const failure = await run([], context(sink, readClient({ offers: [] })), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toContain(NAME);
    expect((failure as UsageError).message).toContain('other.soul2soul.eth');
    expect((failure as UsageError).message).toContain('--name');
    expect(h.resolveSafe).not.toHaveBeenCalled();
  });

  it('selects a stored row with --name', async () => {
    upsertPublication(record(NAME));
    upsertPublication(record('other.soul2soul.eth'));
    const sink = capture();
    const h = harness();
    const state: ChainState = { offers: [offer(1700000000)] };

    await run(
      ['--name', 'other.soul2soul.eth'],
      context(sink, readClient(state)),
      h.seams,
    );

    expect(sink.data.name).toBe('other.soul2soul.eth');
    expect(h.resolveSafe).toHaveBeenCalledWith({}, ENS_REGISTRY, 'other');
    expect(h.resolveModules).toHaveBeenCalledWith(expect.anything(), SAFE);
    expect(sink.data.publicationModule).toBe(PUBLICATION_MODULE);
  });

  it('uses the explicit --name without reading the store', async () => {
    const sink = capture();
    const h = harness();
    const state: ChainState = { offers: [offer(1700000000)] };

    await run(['--name', 'unrecorded.soul2soul.eth'], context(sink, readClient(state)), h.seams);

    expect(sink.data.name).toBe('unrecorded.soul2soul.eth');
    expect(h.resolveSafe).toHaveBeenCalledWith({}, ENS_REGISTRY, 'unrecorded');
    expect(h.resolveModules).toHaveBeenCalledWith(expect.anything(), SAFE);
    expect(sink.data.publicationModule).toBe(PUBLICATION_MODULE);
    expect(sink.data.safe).toBe(SAFE);
  });
});

// A module found under a different address is still the module the offers are
// read from: the resolved address, never a stored one.
describe('publication pending module address', () => {
  it('reads the module the Safe enabled', async () => {
    const sink = capture();
    const h = harness({ publicationModule: OTHER_MODULE });
    const state: ChainState = { offers: [offer(1700000000)] };

    await run(['--name', NAME], context(sink, readClient(state)), h.seams);

    expect(sink.data.publicationModule).toBe(OTHER_MODULE);
    expect(sink.human).toContain(`  module      : ${OTHER_MODULE}`);
  });
});
