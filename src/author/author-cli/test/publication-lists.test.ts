// ============================================================================
// `s2s publication authorList|devList|reviewerList` — the publication module's
// author whitelist, dev whitelist and reviewer list.
//
// The Safe and module resolvers, the contract reads and the runner are fakes,
// so no test reaches a network. The publications store runs in a temp XDG
// directory because name resolution reads it and the author list updates it.
// ============================================================================

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress } from 'viem';

import {
  publicationAuthorList,
  publicationDevList,
  publicationReviewerList,
  runPublicationList,
  type PublicationListKind,
  type PublicationListSeams,
} from '../src/commands/publication-lists';
import { parseCommandArgs } from '../src/lib/args';
import { CliError, UsageError } from '../src/lib/errors';
import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import {
  findPublication,
  publicationsFilePath,
  readPublications,
  upsertPublication,
  type PublicationRecord,
} from '../src/core/publications';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SAFE = '0x00000000000000000000000000000000000000aa';
const MODULE = '0x00000000000000000000000000000000000000b3';
const RECORDS = '0x00000000000000000000000000000000000000b2';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f2';
const RPC = 'http://127.0.0.1:0/test-rpc';
const BUNDLER = 'https://bundler.example';
const PAYMASTER = 'https://paymaster.example';
const NAME = 'demo.soul2soul.eth';

const ADDR_A = '0x0000000000000000000000000000000000001111';
const ADDR_B = '0x0000000000000000000000000000000000002222';
const ADDR_C = '0x0000000000000000000000000000000000003333';
const ZERO = '0x0000000000000000000000000000000000000000';
const MIXED = '0x934e20411c9e8e92946bd8786d7c3e5bc4db1387';
const MIXED_CHECKSUM = getAddress(MIXED);

const COMMANDS = {
  authorList: publicationAuthorList,
  devList: publicationDevList,
  reviewerList: publicationReviewerList,
} as const;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-publication-lists-test-'));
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
    publicationModule: MODULE,
    authors: [SAFE],
    owners: { l1: [SAFE], l2: [SAFE] },
    repo: 'soul2soul/blog',
    branch: 'main',
    configCid: null,
    feed: null,
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

function row(name = NAME): PublicationRecord {
  const found = findPublication(readPublications(), name);
  if (!found) throw new Error(`missing store row ${name}`);
  return found;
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

function context(sink: Sink): CliContext {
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
    l1: { readContract: vi.fn() },
    l2: { readContract: vi.fn() },
  } as unknown as CliContext;
}

interface ListState {
  authors: string[];
  devs: string[];
  reviewers: string[];
  capAuthors: bigint | number | string;
  capDevs: bigint | number | string;
  capReviewers: bigint | number | string;
}

function defaultState(overrides: Partial<ListState> = {}): ListState {
  return {
    authors: [],
    devs: [],
    reviewers: [],
    capAuthors: 100,
    capDevs: 20,
    capReviewers: 20,
    ...overrides,
  };
}

interface TxCall {
  address: string;
  abi: string;
  method: string;
  args: unknown[];
  flag: unknown;
  chainId: number;
  runnerCommand?: string;
}

interface HarnessOptions {
  state?: ListState;
  readFailure?: { functionName?: string; error: Error };
  onTx?: (method: string, args: unknown[], state: ListState) => void;
  txHash?:
    string | null | ((index: number, method: string, args: unknown[]) => string | null | undefined);
  publicationModule?: string | undefined;
}

interface Harness {
  seams: PublicationListSeams;
  state: ListState;
  createRunner: ReturnType<typeof vi.fn>;
  genericTx: ReturnType<typeof vi.fn>;
  calls: TxCall[];
  readCalls: string[];
}

function harness(options: HarnessOptions = {}): Harness {
  const state = options.state ?? defaultState();
  const calls: TxCall[] = [];
  const readCalls: string[] = [];
  const txHash = options.txHash ?? ((index: number) => `0xfeed${String(index + 1)}`);

  const readContract = vi.fn(
    (_ctx: CliContext, call: { functionName: string }): Promise<unknown> => {
      readCalls.push(call.functionName);
      if (options.readFailure) {
        const failure = options.readFailure;
        if (failure.functionName === undefined || failure.functionName === call.functionName) {
          return Promise.reject(failure.error);
        }
      }
      switch (call.functionName) {
        case 'getWhitelistedAuthors':
          return Promise.resolve(state.authors);
        case 'getWhitelistedDevs':
          return Promise.resolve(state.devs);
        case 'getReviewers':
          return Promise.resolve(state.reviewers);
        case 'MAX_WHITELISTED_AUTHORS':
          return Promise.resolve(state.capAuthors);
        case 'MAX_WHITELISTED_DEVS':
          return Promise.resolve(state.capDevs);
        case 'MAX_REVIEWERS':
          return Promise.resolve(state.capReviewers);
        default:
          return Promise.reject(new Error(`unexpected read ${call.functionName}`));
      }
    },
  );

  let lastRunnerChainId = -1;
  const genericTx = vi.fn(
    (address: string, abi: string, method: string, args: unknown[], flag: unknown) => {
      const index = calls.length;
      const chainId = lastRunnerChainId;
      calls.push({ address, abi, method, args, flag, chainId });
      options.onTx?.(method, args, state);
      const hash = typeof txHash === 'function' ? txHash(index, method, args) : txHash;
      return Promise.resolve(hash ?? undefined);
    },
  );

  const createRunner = vi.fn((opts: { chain: { id: number } }) => {
    lastRunnerChainId = opts.chain.id;
    return Promise.resolve({
      connectToExistingSafe: vi.fn(() => Promise.resolve(SAFE)),
      genericTx,
    });
  });

  const publicationModule = 'publicationModule' in options ? options.publicationModule : MODULE;

  return {
    seams: {
      resolveSafe: () => Promise.resolve({ address: SAFE }),
      resolveModules: () => Promise.resolve({ configModule: RECORDS, publicationModule }),
      readContract,
      createRunner,
      requestSupport: () => Promise.resolve({ token: 'publication-session' }),
      readNestedOwner: () => Promise.resolve(undefined),
    } as unknown as PublicationListSeams,
    state,
    createRunner,
    genericTx,
    calls,
    readCalls,
  };
}

async function run(
  kind: PublicationListKind,
  argv: string[],
  ctx: CliContext,
  seams: PublicationListSeams,
): Promise<void> {
  const parsed = parseCommandArgs(argv, COMMANDS[kind].flags);
  await runPublicationList(ctx, parsed, kind, seams);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => undefined).catch((error: unknown) => error);
}

function line(label: string, value: string): string {
  return `  ${label.padEnd(11)} : ${value}`;
}

/** Mutate the list state the way the real module would after a write. */
function applyTx(method: string, args: unknown[], state: ListState): void {
  const address = String(args[0]);
  if (method === 'whitelistAuthor') state.authors = [...state.authors, address];
  if (method === 'removeWhitelistedAuthor') {
    state.authors = state.authors.filter((entry) => entry.toLowerCase() !== address.toLowerCase());
  }
  if (method === 'whitelistDev') state.devs = [...state.devs, address];
  if (method === 'removeWhitelistedDev') {
    state.devs = state.devs.filter((entry) => entry.toLowerCase() !== address.toLowerCase());
  }
  if (method === 'setReviewer') {
    if (args[1] === true) state.reviewers = [...state.reviewers, address];
    else {
      state.reviewers = state.reviewers.filter(
        (entry) => entry.toLowerCase() !== address.toLowerCase(),
      );
    }
  }
}

function abiHasFunction(abiText: string, method: string): boolean {
  const parsed = JSON.parse(abiText) as { type?: string; name?: string }[];
  return parsed.some((entry) => entry.type === 'function' && entry.name === method);
}

describe('publication list commands — add', () => {
  it('authorList add sends each address sequentially on Base, updates the store and prints JSON/human', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ authors: [ADDR_A] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('authorList', ['add', `${ADDR_B}, ${ADDR_C}`], context(sink), h.seams);

    expect(h.createRunner).toHaveBeenCalledTimes(1);
    expect((h.createRunner.mock.calls[0]?.[0] as { chain: { id: number } }).chain.id).toBe(8453);
    expect(h.calls.map((call) => ({ method: call.method, args: call.args }))).toEqual([
      { method: 'whitelistAuthor', args: [ADDR_B] },
      { method: 'whitelistAuthor', args: [ADDR_C] },
    ]);
    for (const call of h.calls) {
      expect(call.address).toBe(MODULE);
      expect(call.flag).toBe(false);
      expect(abiHasFunction(call.abi, 'whitelistAuthor')).toBe(true);
    }

    expect(sink.data).toEqual({
      action: 'publication.authorList',
      name: NAME,
      safe: SAFE,
      publicationModule: MODULE,
      operation: 'add',
      addresses: [ADDR_B, ADDR_C],
      added: [ADDR_B, ADDR_C],
      skipped: [],
      entries: [ADDR_A, ADDR_B, ADDR_C],
      changed: true,
      txHashes: ['0xfeed1', '0xfeed2'],
    });
    expect(sink.human.split('\n')).toEqual([
      line('publication', NAME),
      line('safe', SAFE),
      line('module', MODULE),
      line('authors', `[${ADDR_A}, ${ADDR_B}, ${ADDR_C}]`),
      line('added', `[${ADDR_B}, ${ADDR_C}]`),
      line('tx', '0xfeed1'),
      line('tx', '0xfeed2'),
    ]);
    expect(sink.warnings).toEqual([]);
    expect(row().authors).toEqual([ADDR_A, ADDR_B, ADDR_C]);
  });

  it('devList add uses whitelistDev and leaves the publications store untouched', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ devs: [] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('devList', ['add', ADDR_A], context(sink), h.seams);

    expect(h.calls.map((call) => ({ method: call.method, args: call.args }))).toEqual([
      { method: 'whitelistDev', args: [ADDR_A] },
    ]);
    expect(abiHasFunction(h.calls[0]?.abi ?? '', 'whitelistDev')).toBe(true);
    expect(sink.data).toEqual({
      action: 'publication.devList',
      name: NAME,
      safe: SAFE,
      publicationModule: MODULE,
      operation: 'add',
      addresses: [ADDR_A],
      added: [ADDR_A],
      skipped: [],
      entries: [ADDR_A],
      changed: true,
      txHashes: ['0xfeed1'],
    });
    expect(sink.human).toContain(line('devs', `[${ADDR_A}]`));
    expect(sink.human).toContain(line('added', `[${ADDR_A}]`));
    expect(row().authors).toEqual([SAFE]);
  });

  it('reviewerList add uses setReviewer(address, true) and leaves the publications store untouched', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ reviewers: [] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('reviewerList', ['add', ADDR_A], context(sink), h.seams);

    expect(h.calls.map((call) => ({ method: call.method, args: call.args }))).toEqual([
      { method: 'setReviewer', args: [ADDR_A, true] },
    ]);
    expect(abiHasFunction(h.calls[0]?.abi ?? '', 'setReviewer')).toBe(true);
    expect(sink.data).toEqual({
      action: 'publication.reviewerList',
      name: NAME,
      safe: SAFE,
      publicationModule: MODULE,
      operation: 'add',
      addresses: [ADDR_A],
      added: [ADDR_A],
      skipped: [],
      entries: [ADDR_A],
      changed: true,
      txHashes: ['0xfeed1'],
    });
    expect(sink.human).toContain(line('reviewers', `[${ADDR_A}]`));
    expect(row().authors).toEqual([SAFE]);
  });

  it('omits txHashes and tx lines when the runner returns no non-empty hash', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ authors: [] }),
      onTx: (method, args, state) => applyTx(method, args, state),
      txHash: (index) => (index === 0 ? null : '   '),
    });

    await run('authorList', ['add', `${ADDR_A},${ADDR_B}`], context(sink), h.seams);

    expect(sink.data).toEqual({
      action: 'publication.authorList',
      name: NAME,
      safe: SAFE,
      publicationModule: MODULE,
      operation: 'add',
      addresses: [ADDR_A, ADDR_B],
      added: [ADDR_A, ADDR_B],
      skipped: [],
      entries: [ADDR_A, ADDR_B],
      changed: true,
    });
    expect(sink.data).not.toHaveProperty('txHashes');
    expect(sink.human).not.toContain(line('tx', ''));
  });
});

describe('publication list commands — remove', () => {
  it('authorList remove sends removeWhitelistedAuthor and updates the store authors cache', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ authors: [ADDR_A, ADDR_B] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('authorList', ['remove', ADDR_A], context(sink), h.seams);

    expect(h.calls.map((call) => ({ method: call.method, args: call.args }))).toEqual([
      { method: 'removeWhitelistedAuthor', args: [ADDR_A] },
    ]);
    expect(sink.data).toEqual({
      action: 'publication.authorList',
      name: NAME,
      safe: SAFE,
      publicationModule: MODULE,
      operation: 'remove',
      addresses: [ADDR_A],
      removed: [ADDR_A],
      skipped: [],
      entries: [ADDR_B],
      changed: true,
      txHashes: ['0xfeed1'],
    });
    expect(sink.data).not.toHaveProperty('added');
    expect(sink.human.split('\n')).toEqual([
      line('publication', NAME),
      line('safe', SAFE),
      line('module', MODULE),
      line('authors', `[${ADDR_B}]`),
      line('removed', `[${ADDR_A}]`),
      line('tx', '0xfeed1'),
    ]);
    expect(row().authors).toEqual([ADDR_B]);
  });

  it('devList remove uses removeWhitelistedDev and leaves the store untouched', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ devs: [ADDR_A, ADDR_B] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('devList', ['remove', ADDR_A], context(sink), h.seams);

    expect(h.calls.map((call) => ({ method: call.method, args: call.args }))).toEqual([
      { method: 'removeWhitelistedDev', args: [ADDR_A] },
    ]);
    expect(sink.data).toEqual({
      action: 'publication.devList',
      name: NAME,
      safe: SAFE,
      publicationModule: MODULE,
      operation: 'remove',
      addresses: [ADDR_A],
      removed: [ADDR_A],
      skipped: [],
      entries: [ADDR_B],
      changed: true,
      txHashes: ['0xfeed1'],
    });
    expect(sink.human).toContain(line('removed', `[${ADDR_A}]`));
    expect(row().authors).toEqual([SAFE]);
  });

  it('reviewerList remove uses setReviewer(address, false) and leaves the store untouched', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ reviewers: [ADDR_A, ADDR_B] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('reviewerList', ['remove', `${ADDR_A},${ADDR_B}`], context(sink), h.seams);

    expect(h.calls.map((call) => ({ method: call.method, args: call.args }))).toEqual([
      { method: 'setReviewer', args: [ADDR_A, false] },
      { method: 'setReviewer', args: [ADDR_B, false] },
    ]);
    expect(sink.data).toEqual({
      action: 'publication.reviewerList',
      name: NAME,
      safe: SAFE,
      publicationModule: MODULE,
      operation: 'remove',
      addresses: [ADDR_A, ADDR_B],
      removed: [ADDR_A, ADDR_B],
      skipped: [],
      entries: [],
      changed: true,
      txHashes: ['0xfeed1', '0xfeed2'],
    });
    expect(sink.human).toContain(line('reviewers', '(none)'));
    expect(row().authors).toEqual([SAFE]);
  });
});

describe('publication list commands — skipping and no-ops', () => {
  it('skips add addresses already present, warns, and sends only the missing ones', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ authors: [ADDR_A] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('authorList', ['add', `${ADDR_A},${ADDR_B}`], context(sink), h.seams);

    expect(h.calls.map((call) => call.args)).toEqual([[ADDR_B]]);
    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain(ADDR_A);
    expect(sink.warnings[0]).toContain('already');
    expect(sink.warnings[0]).toContain('skipped');
    expect(sink.data).toMatchObject({
      addresses: [ADDR_A, ADDR_B],
      added: [ADDR_B],
      skipped: [ADDR_A],
      entries: [ADDR_A, ADDR_B],
      changed: true,
    });
  });

  it('skips remove addresses that are absent, warns, and sends only the present ones', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ authors: [ADDR_A, ADDR_B] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('authorList', ['remove', `${ADDR_A},${ADDR_C}`], context(sink), h.seams);

    expect(h.calls.map((call) => call.args)).toEqual([[ADDR_A]]);
    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain(ADDR_C);
    expect(sink.warnings[0]).toContain('not in');
    expect(sink.warnings[0]).toContain('skipped');
    expect(sink.data).toMatchObject({
      addresses: [ADDR_A, ADDR_C],
      removed: [ADDR_A],
      skipped: [ADDR_C],
      entries: [ADDR_B],
      changed: true,
    });
  });

  it('creates no runner when every add address is already present, and reports added (none)', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({ state: defaultState({ authors: [ADDR_A] }) });

    await run('authorList', ['add', ADDR_A], context(sink), h.seams);

    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.calls).toHaveLength(0);
    expect(sink.data).toEqual({
      action: 'publication.authorList',
      name: NAME,
      safe: SAFE,
      publicationModule: MODULE,
      operation: 'add',
      addresses: [ADDR_A],
      added: [],
      skipped: [ADDR_A],
      entries: [ADDR_A],
      changed: false,
    });
    expect(sink.human.split('\n')).toEqual([
      line('publication', NAME),
      line('safe', SAFE),
      line('module', MODULE),
      line('authors', `[${ADDR_A}]`),
      line('added', '(none)'),
    ]);
    expect(sink.warnings).toHaveLength(1);
  });

  it('creates no runner when every remove address is absent, and reports removed (none)', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({ state: defaultState({ reviewers: [ADDR_A] }) });

    await run('reviewerList', ['remove', ADDR_B], context(sink), h.seams);

    expect(h.createRunner).not.toHaveBeenCalled();
    expect(sink.data).toEqual({
      action: 'publication.reviewerList',
      name: NAME,
      safe: SAFE,
      publicationModule: MODULE,
      operation: 'remove',
      addresses: [ADDR_B],
      removed: [],
      skipped: [ADDR_B],
      entries: [ADDR_A],
      changed: false,
    });
    expect(sink.human).toContain(line('removed', '(none)'));
    expect(sink.warnings).toHaveLength(1);
  });
});

describe('publication list commands — input validation', () => {
  it('refuses missing/unknown actions, missing/blank lists, empty items, invalid and zero addresses, extra positionals', async () => {
    for (const kind of ['authorList', 'devList', 'reviewerList'] as const) {
      for (const argv of [
        [],
        ['   '],
        ['bogus', ADDR_A],
        ['add'],
        ['add', '   '],
        ['add', `${ADDR_A},`],
        ['add', `,${ADDR_A}`],
        ['add', `${ADDR_A},,${ADDR_B}`],
        ['add', 'not-an-address'],
        ['add', ZERO],
        ['add', `${ADDR_A},${ZERO}`],
      ]) {
        upsertPublication(record());
        const sink = capture();
        const h = harness();

        const failure = await rejection(run(kind, argv, context(sink), h.seams));

        expect(failure).toBeInstanceOf(UsageError);
        expect(h.readCalls).toEqual([]);
        expect(h.createRunner).not.toHaveBeenCalled();
        expect(h.calls).toHaveLength(0);
      }
    }
  });

  it('refuses extra positionals and instructs comma separation like owners add', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness();

    const failure = await rejection(
      run('authorList', ['add', ADDR_A, ADDR_B], context(sink), h.seams),
    );

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toContain('comma');
    expect(h.readCalls).toEqual([]);
    expect(h.createRunner).not.toHaveBeenCalled();
  });

  it('trims whitespace and dedupes case-insensitively preserving first order', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ authors: [] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });
    await run(
      'authorList',
      ['add', `  ${MIXED} , ${MIXED_CHECKSUM} , ${ADDR_B}  `],
      context(sink),
      h.seams,
    );

    expect(sink.data).toMatchObject({
      addresses: [MIXED_CHECKSUM, ADDR_B],
      added: [MIXED_CHECKSUM, ADDR_B],
    });
    expect(h.calls.map((call) => call.args)).toEqual([[MIXED_CHECKSUM], [ADDR_B]]);
  });

  it('does not refuse the publication Safe itself', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ devs: [] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('devList', ['add', SAFE], context(sink), h.seams);

    expect(h.calls.map((call) => call.args)).toEqual([[getAddress(SAFE)]]);
    expect(sink.data).toMatchObject({
      addresses: [getAddress(SAFE)],
      added: [getAddress(SAFE)],
      changed: true,
    });
  });
});

describe('publication list commands — chain refusals', () => {
  it('fails with publication_module_missing when the Safe has no publication module', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({ publicationModule: undefined });

    const failure = await rejection(run('authorList', ['add', ADDR_A], context(sink), h.seams));

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('publication_module_missing');
    expect((failure as CliError).message).toContain(SAFE);
    expect((failure as CliError).message).toContain(NAME);
    expect((failure as CliError).message).toContain(
      'is the publication created and its modules enabled?',
    );
    expect(h.readCalls).toEqual([]);
  });

  it('refuses an add over the cap before any transaction, for all three lists', async () => {
    const cases: {
      kind: PublicationListKind;
      capField: 'capAuthors' | 'capDevs' | 'capReviewers';
      capValue: bigint | number | string;
      listField: 'authors' | 'devs' | 'reviewers';
      label: string;
      capConstant: string;
    }[] = [
      {
        kind: 'authorList',
        capField: 'capAuthors',
        capValue: 2n,
        listField: 'authors',
        label: 'authors',
        capConstant: 'MAX_WHITELISTED_AUTHORS',
      },
      {
        kind: 'devList',
        capField: 'capDevs',
        capValue: '2',
        listField: 'devs',
        label: 'devs',
        capConstant: 'MAX_WHITELISTED_DEVS',
      },
      {
        kind: 'reviewerList',
        capField: 'capReviewers',
        capValue: 2,
        listField: 'reviewers',
        label: 'reviewers',
        capConstant: 'MAX_REVIEWERS',
      },
    ];
    for (const testCase of cases) {
      upsertPublication(record());
      const sink = capture();
      const stateOverrides: Partial<ListState> = {
        [testCase.listField]: [ADDR_A],
        [testCase.capField]: testCase.capValue,
      };
      const h = harness({ state: defaultState(stateOverrides) });

      const failure = await rejection(
        run(testCase.kind, ['add', `${ADDR_B},${ADDR_C}`], context(sink), h.seams),
      );

      expect(failure).toBeInstanceOf(CliError);
      expect((failure as CliError).code).toBe('publication_list_cap_reached');
      const message = (failure as CliError).message;
      expect(message).toContain(testCase.label);
      expect(message).toContain('current 1');
      expect(message).toContain('requested 2');
      expect(message).toContain('cap of 2');
      expect(h.readCalls).toContain(testCase.capConstant);
      expect(h.createRunner).not.toHaveBeenCalled();
      expect(h.calls).toHaveLength(0);
    }
  });

  it('wraps a list read failure as publication_list_read_failed with the RPC text', async () => {
    upsertPublication(record());
    for (const kind of ['authorList', 'devList', 'reviewerList'] as const) {
      const sink = capture();
      const h = harness({ readFailure: { error: new Error('rpc exploded') } });

      const failure = await rejection(run(kind, ['add', ADDR_A], context(sink), h.seams));

      expect(failure).toBeInstanceOf(CliError);
      expect((failure as CliError).code).toBe('publication_list_read_failed');
      expect((failure as CliError).message).toContain('rpc exploded');
      expect(h.createRunner).not.toHaveBeenCalled();
    }
  });

  it('wraps a cap read failure as publication_list_read_failed with the RPC text', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      readFailure: { functionName: 'MAX_WHITELISTED_AUTHORS', error: new Error('cap rpc failed') },
    });

    const failure = await rejection(run('authorList', ['add', ADDR_A], context(sink), h.seams));

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('publication_list_read_failed');
    expect((failure as CliError).message).toContain('cap rpc failed');
    expect(h.createRunner).not.toHaveBeenCalled();
  });

  it('wraps a write failure with address, list, module, error text and earlier sends', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ authors: [] }),
      onTx: (method, args, state) => {
        if (String(args[0]) === ADDR_B) throw new Error('bundler refused');
        applyTx(method, args, state);
      },
    });

    const failure = await rejection(
      run('authorList', ['add', `${ADDR_A},${ADDR_B}`], context(sink), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('publication_list_write_failed');
    const message = (failure as CliError).message;
    expect(message).toContain(ADDR_B);
    expect(message).toContain('authors');
    expect(message).toContain(MODULE);
    expect(message).toContain('bundler refused');
    expect(message).toContain('earlier addresses were already sent');
    expect(message).toContain(ADDR_A);
    expect(row().authors).toEqual([SAFE]);
  });

  it('does not mention earlier sends when the first write fails', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ devs: [] }),
      onTx: () => {
        throw new Error('first refused');
      },
    });

    const failure = await rejection(run('devList', ['add', ADDR_A], context(sink), h.seams));

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('publication_list_write_failed');
    const message = (failure as CliError).message;
    expect(message).toContain(ADDR_A);
    expect(message).toContain('devs');
    expect(message).toContain(MODULE);
    expect(message).toContain('first refused');
    expect(message).not.toContain('earlier addresses');
  });

  it('fails with publication_list_not_written when an add reads back without the address', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({ state: defaultState({ authors: [] }) });

    const failure = await rejection(
      run('authorList', ['add', `${ADDR_A},${ADDR_B}`], context(sink), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('publication_list_not_written');
    const message = (failure as CliError).message;
    expect(message).toContain('authors');
    expect(message).toContain(MODULE);
    expect(message).toContain(ADDR_A);
    expect(message).toContain(ADDR_B);
    expect(h.calls).toHaveLength(2);
    expect(row().authors).toEqual([SAFE]);
  });

  it('fails with publication_list_not_written when a remove reads back still present', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({ state: defaultState({ reviewers: [ADDR_A] }) });

    const failure = await rejection(
      run('reviewerList', ['remove', ADDR_A], context(sink), h.seams),
    );

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('publication_list_not_written');
    const message = (failure as CliError).message;
    expect(message).toContain('reviewers');
    expect(message).toContain(MODULE);
    expect(message).toContain(ADDR_A);
    expect(message).toContain('still contains');
    expect(row().authors).toEqual([SAFE]);
  });
});

describe('publication list commands — store cache', () => {
  it('warns but succeeds when the author list store write fails', async () => {
    upsertPublication(record());
    writeFileSync(`${publicationsFilePath()}.lock`, `${String(process.pid)}\n`);
    const sink = capture();
    const h = harness({
      state: defaultState({ authors: [] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('authorList', ['add', ADDR_A], context(sink), h.seams);

    expect(sink.data).toMatchObject({
      action: 'publication.authorList',
      added: [ADDR_A],
      entries: [ADDR_A],
      changed: true,
    });
    expect(sink.warnings).toHaveLength(1);
    expect(sink.warnings[0]).toContain('publications store was not updated');
    expect(row().authors).toEqual([SAFE]);
  });

  it('writes no store row when none is recorded and --name names the publication', async () => {
    const sink = capture();
    const h = harness({
      state: defaultState({ authors: [] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('authorList', ['add', ADDR_A, '--name', NAME], context(sink), h.seams);

    expect(sink.warnings).toEqual([]);
    expect(readPublications().publications[NAME]).toBeUndefined();
  });

  it('leaves the author cache untouched when devList or reviewerList writes', async () => {
    upsertPublication(record());
    for (const kind of ['devList', 'reviewerList'] as const) {
      const sink = capture();
      const listField = kind === 'devList' ? 'devs' : 'reviewers';
      const state = defaultState({ [listField]: [] });
      const h = harness({
        state,
        onTx: (method, args, current) => applyTx(method, args, current),
      });

      await run(kind, ['add', ADDR_A], context(sink), h.seams);

      expect(readPublications().publications[NAME]?.authors).toEqual([SAFE]);
      expect(sink.warnings).toEqual([]);
      // Keep the row pristine for the next iteration.
      upsertPublication({ ...row(), authors: [SAFE] });
    }
  });

  it('writes the canonical checksummed address from the read-back list', async () => {
    upsertPublication(record());
    const sink = capture();
    const h = harness({
      state: defaultState({ authors: [] }),
      onTx: (method, args, state) => applyTx(method, args, state),
    });

    await run('authorList', ['add', MIXED.toLowerCase()], context(sink), h.seams);

    expect(h.calls[0]?.args).toEqual([MIXED_CHECKSUM]);
    expect(row().authors).toEqual([MIXED_CHECKSUM]);
  });
});
