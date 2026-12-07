// ============================================================================
// `s2s author new` — the author contracts install, and the promise that it is
// an ADDITION to filing a key, never a new way to fail.
//
//   * the key is written before any network call, and stays written whatever the
//     install does;
//   * the install runs against the key that was just filed, not the one the
//     active config holds (`author new` may run with S2S_PRIVATE_KEY set);
//   * `pending-safe` is reported with its REASON (core's note: a Safe the key
//     does not solely own, or a guard that is not ours) and the exact Safe call
//     to propose — not as an undeployed Safe, and not as an error;
//   * `skipped` and a thrown chain error are warnings naming `s2s author init`.
//
// `installAuthorContracts` and the Safe prediction are the core worker's
// module; both are mocked here, so this file never touches an RPC. The store is
// real (XDG_CONFIG_HOME points at a temp dir).
// ============================================================================

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CliOut } from '../src/lib/out';
import { UsageError } from '../src/lib/errors';
import { bundlerEndpoints, type CliConfig } from '../src/core/config';
import { configFilePaths, writeConfigValue } from '../src/core/configfile';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SAFE = '0x00000000000000000000000000000000000000aa';
const OTHER_SAFE = '0x00000000000000000000000000000000000000bb';
const FACTORY = '0x00000000000000000000000000000000000000f1';
const DRAFTS = '0x00000000000000000000000000000000000000d1';
const OWNER_HISTORY = '0x00000000000000000000000000000000000000d2';
const GUARD = '0x00000000000000000000000000000000000000d3';
const RECORDS = '0x00000000000000000000000000000000000000d4';
const RPC = 'http://127.0.0.1:0/test-rpc';

interface InstallCall {
  privateKey: string;
  safe: string;
  rpcUrl: string;
  configKey: string | undefined;
  config: CliConfig;
  authorSafe: string | null | undefined;
}

/** The argument shape `installAuthorContracts` is called with (as we call it). */
interface InstallOpts {
  config: { privateKey?: string; author?: { safe?: string | null } };
  safe: string;
  rpcUrl: string;
  privateKey: string;
  out: CliOut;
}

/** The shape the mocked install answers with (mirrors `InstallResult`). */
interface InstallResultLike {
  factory: string;
  drafts: string | null;
  ownerHistory: string | null;
  guard: string | null;
  records: string | null;
  recordsNote?: string;
  state: 'installed' | 'already' | 'pending-safe' | 'skipped';
  txs: string[];
  note?: string;
  safeTx?: { to: string; data: string };
}

/** What the mocked install answers, and every argument it was handed. */
const installState = vi.hoisted(() => ({
  calls: [] as InstallCall[],
  /** The InstallResult to return; throwing here exercises the command's catch. */
  answer: undefined as (() => InstallResultLike) | undefined,
  safePrediction: null as { address: `0x${string}`; salt: string; deployed: boolean } | null,
}));

vi.mock('../src/core/author-contracts', () => ({
  authorContractsFactory: () => FACTORY,
  installAuthorContracts: (opts: InstallOpts): Promise<InstallResultLike> => {
    installState.calls.push({
      privateKey: opts.privateKey,
      safe: opts.safe,
      rpcUrl: opts.rpcUrl,
      configKey: opts.config.privateKey,
      config: opts.config as CliConfig,
      authorSafe: opts.config.author?.safe,
    });
    const answer = installState.answer;
    if (!answer) return Promise.reject(new Error('test did not set an install answer'));
    try {
      return Promise.resolve(answer());
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
  },
  readAuthorContracts: (): Promise<never> =>
    Promise.reject(new Error('readAuthorContracts is not used by author new')),
}));

/** The handle step after the install: recorded, never run against a chain. */
interface RegistryCall {
  safe: string;
  records: string | null;
  privateKey: string;
  rpcUrl: string;
  name: string | undefined;
}

const registryState = vi.hoisted(() => ({
  calls: [] as RegistryCall[],
  answer: undefined as (() => { handle: string | null; handleNote?: string }) | undefined,
}));

vi.mock('../src/core/author-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/author-registry')>();
  return {
    ...actual,
    registerOnInstall: (opts: {
      safe: string;
      records: string | null;
      privateKey: string;
      rpcUrl: string;
      name?: string;
    }): Promise<{ handle: string | null; handleNote?: string }> => {
      registryState.calls.push({
        safe: opts.safe,
        records: opts.records,
        privateKey: opts.privateKey,
        rpcUrl: opts.rpcUrl,
        name: opts.name,
      });
      const answer = registryState.answer;
      return Promise.resolve(answer ? answer() : { handle: null });
    },
  };
});

/** Persist calls, kept separate from the store so the test does not assume the
 * core write-back's field names — only that `author new` asked it to persist. */
const memory = vi.hoisted(() => ({
  contracts: [] as {
    name: string;
    drafts: string | null;
    ownerHistory: string | null;
    guard: string | null;
  }[],
}));

vi.mock('../src/core/authors', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/authors')>();
  return {
    ...actual,
    // The store is real; only the contracts write-back is recorded here (its
    // record shape belongs to the core module, not to this command).
    rememberAuthorContracts: (
      name: string,
      contracts: { drafts: string | null; ownerHistory: string | null; guard: string | null },
    ) => {
      memory.contracts.push({ name, ...contracts });
    },
  };
});

vi.mock('../src/core/author-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/author-safe')>();
  return {
    ...actual,
    predictAuthorSafe: () => {
      const prediction = installState.safePrediction;
      return prediction
        ? Promise.resolve(prediction)
        : Promise.reject(new Error('test did not set a safe prediction'));
    },
  };
});

vi.mock('../src/adapters/rpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/adapters/rpc')>();
  return { ...actual, buildRpcEndpoints: () => ({ L1: [], L2: [RPC] }) };
});

/** The paymaster-support request is mocked: no socket, and the call is recorded. */
interface SupportSignupLike {
  url: string;
  safe: string;
  chainId: number;
  token: string;
  expiresAt: string;
}

interface SupportCall {
  privateKey: string;
  safe: string;
  origin: string;
}

const supportState = vi.hoisted(() => ({
  calls: [] as SupportCall[],
  stored: [] as SupportSignupLike[],
  answer: undefined as (() => Promise<SupportSignupLike>) | undefined,
}));

vi.mock('../src/core/support', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/support')>();
  return {
    ...actual,
    requestSupport: (input: SupportCall): Promise<SupportSignupLike> => {
      supportState.calls.push(input);
      const answer = supportState.answer;
      if (!answer) return Promise.reject(new Error('test did not set a support answer'));
      return answer();
    },
    storeSupportSession: (session: SupportSignupLike): string => {
      supportState.stored.push(session);
      return '/tmp/custom.json';
    },
  };
});

import { authorNew } from '../src/commands/author-new';
import { parseCommandArgs } from '../src/lib/args';

/** A `CliOut` that keeps every channel, so a test can assert on each. */
interface Sink {
  out: CliOut;
  warnings: string[];
  logs: string[];
  data: Record<string, unknown>;
  human: string | undefined;
}

function recorder(): Sink {
  const sink: Sink = {
    out: undefined as unknown as CliOut,
    warnings: [],
    logs: [],
    data: {},
    human: undefined,
  };
  sink.out = {
    json: false,
    log: (msg) => sink.logs.push(msg),
    warn: (msg) => sink.warnings.push(msg),
    result: (data, human) => {
      sink.data = data as Record<string, unknown>;
      sink.human = human;
    },
  };
  return sink;
}

function installResult(
  state: InstallResultLike['state'],
  extra: Partial<InstallResultLike> = {},
): InstallResultLike {
  const pending = state === 'pending-safe';
  return {
    factory: FACTORY,
    drafts: pending ? null : DRAFTS,
    ownerHistory: pending ? null : OWNER_HISTORY,
    guard: pending ? null : GUARD,
    records: null,
    state,
    txs: state === 'installed' ? ['0xtx1'] : [],
    ...extra,
  };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-author-new-'));
  vi.stubEnv('XDG_CONFIG_HOME', dir);
  // The active config must NOT be the key under test: the install has to use
  // the key this run filed.
  vi.stubEnv('S2S_PRIVATE_KEY', '0x11'.repeat(32));
  installState.calls.length = 0;
  memory.contracts.length = 0;
  installState.answer = undefined;
  registryState.calls.length = 0;
  registryState.answer = undefined;
  installState.safePrediction = { address: SAFE, salt: 's2s_0x', deployed: false };
  supportState.calls.length = 0;
  supportState.stored.length = 0;
  supportState.answer = undefined;
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function store(): { authors: Record<string, Record<string, unknown>> } {
  return JSON.parse(readFileSync(join(dir, 's2s', 'authors.json'), 'utf8')) as {
    authors: Record<string, Record<string, unknown>>;
  };
}

describe('author new installs the author contracts', () => {
  it('installs with the key it filed and reports the addresses', async () => {
    installState.answer = () => installResult('installed');
    const sink = recorder();
    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['zomi'] });

    expect(installState.calls).toHaveLength(1);
    expect(installState.calls[0]).toMatchObject({
      privateKey: KEY,
      safe: SAFE,
      rpcUrl: RPC,
      configKey: KEY,
    });

    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.state).toBe('installed');
    expect(contracts.factory).toBe(FACTORY);
    expect(contracts.drafts).toBe(DRAFTS);
    expect(contracts.ownerHistory).toBe(OWNER_HISTORY);
    expect(contracts.guard).toBe(GUARD);

    expect(sink.human).toContain(`safe        : ${SAFE}`);
    expect(sink.human).toContain(`drafts      : ${DRAFTS}`);
    expect(sink.human).toContain(`ownerHistory: ${OWNER_HISTORY}`);
    expect(sink.human).toContain(`guard       : ${GUARD}`);
    expect(sink.human).toContain('contracts   : installed');
    // A supplied key is never echoed back, whatever the install did.
    expect(sink.data).not.toHaveProperty('privateKey');
  });

  it('installs as the new identity so a stale session for another author is not used', async () => {
    // A token for another Safe is sitting in the config, and S2S_PRIVATE_KEY
    // names a different key. Both loads resolve author.source as 'env' with no
    // Safe, so the first load already routed the derived drpc chain and the
    // install config must be forced to bob; otherwise the gate accepts the old
    // token and both RPC and the bundler URL point at the gateway.
    vi.stubEnv('S2S_PRIVATE_KEY', '0x22'.repeat(32));
    const file = configFilePaths().user;
    writeConfigValue(file, 'paymaster.key', 'pk_test');
    writeConfigValue(file, 'rpc.drpc.key', 'drpc-provider-key');
    writeConfigValue(file, 'gateway.token', 'stored-token');
    writeConfigValue(file, 'gateway.expiresAt', '2099-01-01T00:00:00.000Z');
    writeConfigValue(file, 'gateway.safe', OTHER_SAFE);

    installState.answer = () => installResult('installed');
    const sink = recorder();
    const parsed = parseCommandArgs(['bob', '-s', '--key', KEY], authorNew.flags);
    await authorNew.run(sink.out, {
      flags: parsed.flags,
      positionals: parsed.positionals,
    });

    expect(installState.calls).toHaveLength(1);
    const call = installState.calls[0]!;
    expect(call.authorSafe).toBe(SAFE);
    expect(call.config.author).toEqual({ name: 'bob', safe: SAFE, source: 'store' });
    // The derived drpc chain was routed by the first load; the install config
    // must carry the direct URL, not the gateway without a bearer.
    expect(call.config.rpc.l2[0]).toBe('https://lb.drpc.live/base/drpc-provider-key');
    expect(call.config.rpc.l2[0]).not.toContain('pimlico.transport-union.dev');

    const endpoints = bundlerEndpoints(call.config, 8453);
    expect(endpoints?.bundlerUrl).toBe('https://api.pimlico.io/v2/8453/rpc?apikey=pk_test');
    expect(endpoints?.bundlerUrl).not.toContain('pimlico.transport-union.dev');
  });

  it('reports the records module', async () => {
    installState.answer = () =>
      installResult('installed', {
        records: RECORDS,
        recordsNote: 'the module factory has no approved records implementation',
      });
    const sink = recorder();
    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['zomi'] });

    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.records).toBe(RECORDS);
    expect(contracts.recordsNote).toContain('no approved records implementation');
    expect(sink.human).toContain(`records     : ${RECORDS}`);
    expect(sink.human).toContain(
      'records note: the module factory has no approved records implementation',
    );
  });

  it('records the contracts so author list can report them offline', async () => {
    installState.answer = () => installResult('installed');
    const sink = recorder();
    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['zomi'] });

    expect(memory.contracts).toHaveLength(1);
    expect(memory.contracts[0]).toMatchObject({
      name: 'zomi',
      drafts: DRAFTS,
      ownerHistory: OWNER_HISTORY,
      guard: GUARD,
    });
    // The Safe itself is written back by the same run, so the store is current.
    expect(store().authors.zomi?.safe).toBe(SAFE);
  });

  it('reports pending-safe by its reason, with the call the owners must propose', async () => {
    const safeTx = { to: DRAFTS, data: '0xdeadbeef' };
    const note = 'the author Safe has owners this key does not control (2-of-3)';
    installState.answer = () => installResult('pending-safe', { safeTx, note });
    const sink = recorder();
    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['zomi'] });

    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.state).toBe('pending-safe');
    expect(contracts.safeTx).toEqual(safeTx);
    expect(contracts.note).toBe(note);
    // The reason is core's, not a guess about deployment.
    expect(sink.human).toContain(`pending — ${note}`);
    expect(sink.human).not.toContain('not deployed yet');
    expect(sink.logs.join('\n')).toContain(note);
    expect(sink.human).toContain(`1. to   ${DRAFTS}`);
    expect(sink.human).toContain('data 0xdeadbeef');
    // A pending install hands the owners a list: they propose each call in order.
    expect(sink.human).toContain('propose these Safe calls, in this order');
    // Still not an error: the author was created.
    expect(sink.data.active).toBe(true);
  });

  it('falls back to the guard wording when pending-safe carries no note', async () => {
    installState.answer = () =>
      installResult('pending-safe', { safeTx: { to: DRAFTS, data: '0xbeef' } });
    const sink = recorder();
    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['zomi'] });

    expect(sink.human).toContain('pending — the Safe owners must install the guard');
    expect(sink.logs.join('\n')).toContain('the Safe owners must install the guard');
  });

  it('prints no proposal when pending-safe carries no safeTx', async () => {
    // A reverted setGuard, a submitted-but-invisible userOp, a foreign guard:
    // core has no call to hand over, so the output must not promise one.
    const note =
      "the setGuard transaction did not install the guard (the Safe's guard slot is empty) — it may have reverted; run again";
    installState.answer = () => installResult('pending-safe', { note });
    const sink = recorder();
    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['zomi'] });

    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.state).toBe('pending-safe');
    expect(contracts.safeTx).toBeUndefined();
    expect(sink.human).toContain(`pending — ${note}`);
    expect(sink.human).not.toContain('Propose this call');
    expect(sink.human).not.toContain('could not be built');
    expect(sink.logs.join('\n')).not.toContain('the call to propose is below');
    // The reason is still the thing said, on every channel.
    expect(sink.logs.join('\n')).toContain(note);
    expect(sink.warnings).toHaveLength(0);
  });

  it('turns a skipped install into a warning pointing at author init', async () => {
    installState.answer = () =>
      installResult('skipped', {
        drafts: null,
        ownerHistory: null,
        guard: null,
        note: 'install pending the owners of the Safe',
      });
    const sink = recorder();
    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['zomi'] });

    expect(sink.warnings.join('\n')).toContain('s2s author init');
    expect(sink.warnings.join('\n')).toContain('install pending the owners of the Safe');
    expect((sink.data.contracts as Record<string, unknown>).state).toBe('skipped');
    // The author itself is still created: the key is filed and active.
    expect(sink.data.name).toBe('zomi');
    expect(sink.data.active).toBe(true);
  });

  it('keeps the key and the command when the chain throws', async () => {
    installState.answer = () => {
      throw new Error('execution reverted: factory out of gas');
    };
    const sink = recorder();
    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['zomi'] });

    expect(sink.warnings.join('\n')).toContain('factory out of gas');
    expect(sink.warnings.join('\n')).toContain('s2s author init');
    expect((sink.data.contracts as Record<string, unknown>).state).toBe('skipped');

    const record = store().authors.zomi ?? {};
    expect(String(record.privateKey).toLowerCase()).toBe(KEY.toLowerCase());
    expect(record.safe).toBe(SAFE);
  });
});

describe('author new files the name as the handle', () => {
  it('refuses a name that is not a handle before writing anything', async () => {
    for (const name of ['Alice', 'al', 'al ice', 'al_ice', '-alice', 'alice-']) {
      const sink = recorder();
      await expect(
        authorNew.run(sink.out, { flags: { key: KEY }, positionals: [name] }),
      ).rejects.toBeInstanceOf(UsageError);
      expect(existsSync(join(dir, 's2s', 'authors.json'))).toBe(false);
    }
  });

  it('registers the name after the install and shows the read-back', async () => {
    installState.answer = () => installResult('installed', { records: RECORDS });
    registryState.answer = () => ({ handle: 'alice' });
    const sink = recorder();

    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['alice'] });

    expect(registryState.calls).toHaveLength(1);
    expect(registryState.calls[0]).toEqual({
      safe: SAFE,
      records: RECORDS,
      privateKey: KEY,
      rpcUrl: RPC,
      name: 'alice',
    });
    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.handle).toBe('alice');
    expect(sink.human).toContain('handle      : alice');
    expect(store().authors.alice?.safe).toBe(SAFE);
  });

  it('leaves a taken name as a note and keeps the author installed', async () => {
    installState.answer = () => installResult('installed', { records: RECORDS });
    registryState.answer = () => ({
      handle: null,
      handleNote: "the name 'alice' was not registered: 'alice' is already registered",
    });
    const sink = recorder();

    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['alice'] });

    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.handle).toBeNull();
    expect(contracts.handleNote).toContain("the name 'alice' was not registered");
    expect(sink.human).toContain("handle note : the name 'alice' was not registered");
    expect(sink.data.name).toBe('alice');
    expect(sink.data.active).toBe(true);
    expect(store().authors.alice?.safe).toBe(SAFE);
  });

  it('notes the name when the install skipped and no records module exists', async () => {
    installState.answer = () =>
      installResult('skipped', {
        drafts: null,
        ownerHistory: null,
        guard: null,
        note: 'no records implementation',
      });
    registryState.answer = () => ({
      handle: null,
      handleNote: "the name 'alice' was not registered: the Safe has no records module",
    });
    const sink = recorder();

    await authorNew.run(sink.out, { flags: { key: KEY }, positionals: ['alice'] });

    expect(registryState.calls).toHaveLength(1);
    expect(registryState.calls[0]?.records).toBeNull();
    const contracts = sink.data.contracts as Record<string, unknown>;
    expect(contracts.handle).toBeNull();
    expect(contracts.handleNote).toContain("the name 'alice' was not registered");
  });
});

describe('author new asks for paymaster support', () => {
  it('requests support before the install for -s and marks the row', async () => {
    installState.answer = () => installResult('installed');
    supportState.answer = () =>
      Promise.resolve({
        url: 'https://gateway.example',
        safe: SAFE,
        chainId: 8453,
        token: 'support-token',
        expiresAt: '2099-01-02T03:04:05.000Z',
      });
    const sink = recorder();
    const parsed = parseCommandArgs(['zomi', '-s', '--key', KEY], authorNew.flags);
    await authorNew.run(sink.out, {
      flags: parsed.flags,
      positionals: parsed.positionals,
    });

    expect(supportState.calls).toHaveLength(1);
    expect(supportState.calls[0]).toMatchObject({
      privateKey: KEY,
      safe: SAFE,
      origin: 'https://pimlico.transport-union.dev',
    });
    expect(supportState.stored).toHaveLength(1);
    const support = sink.data.support as Record<string, unknown>;
    expect(support).toMatchObject({
      requested: true,
      safe: SAFE,
      expiresAt: '2099-01-02T03:04:05.000Z',
    });
    expect(sink.human).toContain(`support     : requested for ${SAFE}`);
    expect(store().authors.zomi?.supported).toBe(true);
  });

  it('leaves the author created with a warning when the request fails', async () => {
    installState.answer = () => installResult('installed');
    supportState.answer = () => Promise.reject(new Error('gateway is down'));
    const sink = recorder();
    const parsed = parseCommandArgs(['zomi', '--key', KEY, '--supported'], authorNew.flags);
    await authorNew.run(sink.out, {
      flags: parsed.flags,
      positionals: parsed.positionals,
    });

    expect(store().authors.zomi?.privateKey).toBe(KEY);
    expect(store().authors.zomi?.supported).toBeUndefined();
    expect(sink.warnings.join('\n')).toContain('paymaster support session not requested');
    expect(sink.warnings.join('\n')).toContain("run 's2s support request'");
    const support = sink.data.support as Record<string, unknown>;
    expect(support.requested).toBe(false);
    expect(String(support.note)).toContain('gateway is down');
    expect(sink.human).toContain('support     : not requested');
    expect(sink.data.action).toBe('author.new');
  });
});
