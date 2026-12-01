// ============================================================================
// `s2s author init` — the post-install step that registers the author's name.
//
// The name an author is filed under is its handle, so init carries no flag: it
// passes the active author's name to the registry step. The Safe deploy, the
// contract install and the registry step are mocked; what is under test is the
// wiring: the name reaches `registerOnInstall`, the answer lands in the
// `contracts` block under `handle` / `handleNote`, and a refused name is a note
// rather than a failed init.
// ============================================================================

import { describe, expect, it, vi } from 'vitest';

import type { Address } from 'viem';

import type { CliOut } from '../src/lib/out';

const SAFE = '0x00000000000000000000000000000000000000aa' as Address;
const EOA = '0x00000000000000000000000000000000000000ee' as Address;
const FACTORY = '0x00000000000000000000000000000000000000f1';
const DRAFTS = '0x00000000000000000000000000000000000000d1';
const OWNER_HISTORY = '0x00000000000000000000000000000000000000d2';
const GUARD = '0x00000000000000000000000000000000000000d3';
const RECORDS = '0x00000000000000000000000000000000000000d4';
const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const RPC = 'http://127.0.0.1:8545';

interface RegistryCall {
  safe: Address;
  records: Address | null;
  privateKey: string;
  rpcUrl: string;
  name: string | undefined;
}

const state = vi.hoisted(() => ({
  activeAuthor: { name: 'zomi' } as { name: string } | null,
  install: undefined as
    | (() => {
        factory: string;
        drafts: string | null;
        ownerHistory: string | null;
        guard: string | null;
        records: string | null;
        recordsNote?: string;
        state: 'installed' | 'already' | 'pending-safe' | 'skipped';
        txs: string[];
        note?: string;
      })
    | undefined,
  registryCalls: [] as RegistryCall[],
  registryAnswer: undefined as (() => { handle: string | null; handleNote?: string }) | undefined,
}));

vi.mock('../src/core/author-safe', () => ({
  initAuthorSafe: () =>
    Promise.resolve({
      address: SAFE,
      eoa: EOA,
      salt: 's2s_0x00000000000000000000000000000000000000ee',
      safeSource: 'derived',
      chain: 'base',
      deployed: true,
      txHash: undefined,
    }),
}));

vi.mock('../src/core/authors', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/authors')>();
  return {
    ...actual,
    activeAuthorRecord: () => state.activeAuthor,
    readAuthors: () => ({ active: state.activeAuthor?.name ?? null, authors: {} }),
    rememberAuthorSafe: () => undefined,
    rememberAuthorContracts: () => undefined,
  };
});

vi.mock('../src/core/author-contracts', () => ({
  installAuthorContracts: () => {
    const answer = state.install;
    if (!answer) return Promise.reject(new Error('test did not set an install answer'));
    return Promise.resolve(answer());
  },
}));

vi.mock('../src/core/author-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/author-registry')>();
  return {
    ...actual,
    registerOnInstall: (opts: {
      safe: Address;
      records: Address | null;
      privateKey: string;
      rpcUrl: string;
      name?: string;
    }): Promise<{ handle: string | null; handleNote?: string }> => {
      state.registryCalls.push({
        safe: opts.safe,
        records: opts.records,
        privateKey: opts.privateKey,
        rpcUrl: opts.rpcUrl,
        name: opts.name,
      });
      const answer = state.registryAnswer;
      return Promise.resolve(answer ? answer() : { handle: null });
    },
  };
});

import { authorInit } from '../src/commands/init';

interface Sink {
  out: CliOut;
  data: Record<string, unknown>;
  human: string | undefined;
}

function recorder(): Sink {
  const sink: Sink = { out: undefined as unknown as CliOut, data: {}, human: undefined };
  sink.out = {
    json: false,
    log: () => undefined,
    warn: () => undefined,
    result: (data, human) => {
      sink.data = data as Record<string, unknown>;
      sink.human = human;
    },
  };
  return sink;
}

function context(sink: Sink, authorName: string | null = 'zomi') {
  return {
    out: sink.out,
    config: {
      privateKey: KEY,
      ...(authorName === null ? {} : { author: { name: authorName } }),
    },
    rpcs: { L1: [], L2: [RPC] },
  } as never;
}

function installResult(
  overrides: Partial<{
    state: 'installed' | 'already' | 'pending-safe' | 'skipped';
    records: string | null;
    note: string;
  }> = {},
) {
  return {
    factory: FACTORY,
    drafts: DRAFTS,
    ownerHistory: OWNER_HISTORY,
    guard: GUARD,
    records: RECORDS,
    state: 'installed' as const,
    txs: ['0xtx1'],
    ...overrides,
  };
}

function reset(): void {
  state.activeAuthor = { name: 'zomi' };
  state.install = undefined;
  state.registryCalls.length = 0;
  state.registryAnswer = undefined;
}

describe('author init registers the author name', () => {
  it('passes the active stored name and the installed records module to the registry step', async () => {
    reset();
    state.install = () => installResult();
    state.registryAnswer = () => ({ handle: 'zomi' });
    const sink = recorder();

    // The key can come from the env or a project file, where config.author is
    // absent; the store's active author still supplies the name.
    await authorInit.run(context(sink, null), { flags: {}, positionals: [] });

    expect(state.registryCalls).toHaveLength(1);
    expect(state.registryCalls[0]).toEqual({
      safe: SAFE,
      records: RECORDS,
      privateKey: KEY,
      rpcUrl: RPC,
      name: 'zomi',
    });
    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.handle).toBe('zomi');
    expect(sink.human).toContain('handle      : zomi');
  });

  it('leaves a refused registration as a note', async () => {
    reset();
    state.activeAuthor = { name: 'taken' };
    state.install = () => installResult();
    state.registryAnswer = () => ({
      handle: null,
      handleNote: "the name 'taken' was not registered: 'taken' is already registered",
    });
    const sink = recorder();

    await authorInit.run(context(sink, null), { flags: {}, positionals: [] });

    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.handle).toBeNull();
    expect(contracts.handleNote).toContain('already registered');
    expect(sink.human).toContain('handle note :');
  });

  it('does nothing and notes a Safe that already holds a different handle', async () => {
    reset();
    state.install = () => installResult({ state: 'already' });
    state.registryAnswer = () => ({
      handle: 'other',
      handleNote: "the name 'zomi' was not registered: the Safe already holds 'other'; nothing was sent",
    });
    const sink = recorder();

    await authorInit.run(context(sink), { flags: {}, positionals: [] });

    expect(state.registryCalls[0]?.name).toBe('zomi');
    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.handle).toBe('other');
    expect(contracts.handleNote).toContain("the Safe already holds 'other'");
  });

  it('notes an invalid stored name without failing the init', async () => {
    reset();
    state.activeAuthor = { name: 'Zomi' };
    state.install = () => installResult();
    state.registryAnswer = () => ({
      handle: null,
      handleNote:
        "the name 'Zomi' was not registered: 'Zomi' has a character outside a-z, 0-9 and '-' (uppercase is rejected, not folded)",
    });
    const sink = recorder();

    await authorInit.run(context(sink, null), { flags: {}, positionals: [] });

    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.handle).toBeNull();
    expect(contracts.handleNote).toContain('uppercase is rejected');
    expect(sink.data.action).toBe('author.init');
  });

  it('leaves the skipped install\'s name as a note', async () => {
    reset();
    state.install = () => installResult({ state: 'skipped', records: null, note: 'no records impl' });
    state.registryAnswer = () => ({
      handle: null,
      handleNote: "the name 'zomi' was not registered: the Safe has no records module",
    });
    const sink = recorder();

    await authorInit.run(context(sink), { flags: {}, positionals: [] });

    expect(state.registryCalls).toHaveLength(1);
    expect(state.registryCalls[0]?.records).toBeNull();
    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.handleNote).toContain("the name 'zomi' was not registered");
  });

  it('notes that nothing was registered when the store has no active author', async () => {
    reset();
    state.activeAuthor = null;
    state.install = () => installResult({ state: 'already' });
    state.registryAnswer = () => ({ handle: 'zomi' });
    const sink = recorder();

    await authorInit.run(context(sink, null), { flags: {}, positionals: [] });

    expect(state.registryCalls).toHaveLength(0);
    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.handle).toBeNull();
    expect(contracts.handleNote).toContain('the author store has no active author');
  });

  it('notes an active author with no name', async () => {
    reset();
    state.activeAuthor = { name: '' };
    state.install = () => installResult({ state: 'already' });
    const sink = recorder();

    await authorInit.run(context(sink, null), { flags: {}, positionals: [] });

    expect(state.registryCalls).toHaveLength(0);
    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.handleNote).toContain('the active author has no name');
  });
});
