// ============================================================================
// `s2s author new -s` asks for paymaster support BEFORE the install.
//
// A fresh install has no Pimlico key, so the first Safe deploy has to be
// sponsored: the session must exist, and its bearer routing must be in place,
// before `installAuthorContracts` runs. The gateway is a local stub speaking
// the real `POST <origin>/auth/signup` contract, so the ordering, the stored
// token and the routed bundler URL are all tested over the real support code —
// no mocks of `core/support`, and no external network.
//
// The chain work (Safe prediction, the contracts install, the handle step, the
// RPC list) is mocked per file: this test is about the order, not the chain.
// ============================================================================

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CliOut } from '../src/lib/out';
import { bundlerEndpoints, type CliConfig } from '../src/core/config';
import { configFilePaths, writeConfigValue } from '../src/core/configfile';
import { resetGatewayFetchForTests } from '../src/core/gateway';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SAFE = '0x00000000000000000000000000000000000000aa';
const FACTORY = '0x00000000000000000000000000000000000000f1';
const RPC = 'http://127.0.0.1:0/test-rpc';

/** What happened, in order: the stub's signup, and the install call. */
const order = vi.hoisted(() => [] as string[]);

interface InstallCall {
  config: CliConfig;
  safe: string;
  privateKey: string;
}

const installState = vi.hoisted(() => ({
  calls: [] as InstallCall[],
}));

vi.mock('../src/core/author-contracts', () => ({
  authorContractsFactory: () => FACTORY,
  installAuthorContracts: (opts: {
    config: CliConfig;
    safe: string;
    privateKey: string;
  }): Promise<unknown> => {
    order.push('install');
    installState.calls.push({
      config: opts.config,
      safe: opts.safe,
      privateKey: opts.privateKey,
    });
    return Promise.resolve({
      factory: FACTORY,
      drafts: null,
      ownerHistory: null,
      guard: null,
      records: null,
      state: 'installed',
      txs: ['0xtx1'],
    });
  },
  readAuthorContracts: (): Promise<never> =>
    Promise.reject(new Error('readAuthorContracts is not used by author new')),
}));

vi.mock('../src/core/author-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/author-registry')>();
  return {
    ...actual,
    registerOnInstall: (): Promise<{ handle: string | null }> => Promise.resolve({ handle: null }),
  };
});

vi.mock('../src/core/author-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/author-safe')>();
  return {
    ...actual,
    predictAuthorSafe: () =>
      Promise.resolve({ address: SAFE, salt: 's2s_0x', deployed: false }),
  };
});

vi.mock('../src/adapters/rpc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/adapters/rpc')>();
  return { ...actual, buildRpcEndpoints: () => ({ L1: [], L2: [RPC] }) };
});

import { authorNew } from '../src/commands/author-new';
import { parseCommandArgs } from '../src/lib/args';

interface Sink {
  out: CliOut;
  warnings: string[];
  data: Record<string, unknown>;
  human: string | undefined;
}

function recorder(): Sink {
  const sink: Sink = {
    out: undefined as unknown as CliOut,
    warnings: [],
    data: {},
    human: undefined,
  };
  sink.out = {
    json: false,
    log: () => undefined,
    warn: (msg) => sink.warnings.push(msg),
    result: (data, human) => {
      sink.data = data as Record<string, unknown>;
      sink.human = human;
    },
  };
  return sink;
}

interface Received {
  path: string | undefined;
  body: Record<string, unknown>;
}

interface Stub {
  url: string;
  received: Received[];
  close: () => Promise<void>;
}

/** A local gateway answering every POST with one status and JSON body. */
async function stubGateway(status: number, body: Record<string, unknown>): Promise<Stub> {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on('end', () => {
      order.push('signup');
      received.push({ path: req.url, body: JSON.parse(raw) as Record<string, unknown> });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    received,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

let dir: string;
let stub: Stub | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-author-new-support-'));
  vi.stubEnv('XDG_CONFIG_HOME', dir);
  // The active config must not be the key under test: the install has to use
  // the key this run filed, and the reload must still be forced to the new Safe.
  vi.stubEnv('S2S_PRIVATE_KEY', '0x11'.repeat(32));
  resetGatewayFetchForTests();
  order.length = 0;
  installState.calls.length = 0;
  stub = undefined;
});

afterEach(async () => {
  resetGatewayFetchForTests();
  await stub?.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function runNew(argv: string[]): Promise<Sink> {
  const sink = recorder();
  const parsed = parseCommandArgs(argv, authorNew.flags);
  await authorNew.run(sink.out, { flags: parsed.flags, positionals: parsed.positionals });
  return sink;
}

function store(): { authors: Record<string, Record<string, unknown>> } {
  return JSON.parse(readFileSync(join(dir, 's2s', 'authors.json'), 'utf8')) as {
    authors: Record<string, Record<string, unknown>>;
  };
}

describe('author new asks for support before installing', () => {
  it('signs up for the predicted Safe, then installs routed through the gateway', async () => {
    stub = await stubGateway(200, {
      token: 'stub-token',
      expiresAt: '2099-01-02T03:04:05.000Z',
      safe: SAFE,
    });
    writeConfigValue(configFilePaths().user, 'gateway.url', stub.url);

    const sink = await runNew(['zomi', '-s', '--key', KEY]);

    // The signup is the first chain-facing act, and it names the Safe that was
    // predicted for this key, not a deployed one.
    expect(order).toEqual(['signup', 'install']);
    expect(stub.received).toHaveLength(1);
    expect(stub.received[0]?.path).toBe('/auth/signup');
    expect(stub.received[0]?.body).toMatchObject({ safe: SAFE, chainId: 8453 });

    expect(installState.calls).toHaveLength(1);
    const install = installState.calls[0]!;
    expect(install.safe).toBe(SAFE);
    // The install runs as the key this run filed, not the env key that shadows
    // it in every config load.
    expect(install.privateKey).toBe(KEY);
    expect(install.config.author).toEqual({ name: 'zomi', safe: SAFE, source: 'store' });
    // The session token reached the install config, and with no explicit
    // endpoint the session alone supplies the bundler: the deploy rides the
    // sponsored route.
    expect(install.config.paymaster.url).toBeUndefined();
    expect(install.config.gateway.token).toBe('stub-token');
    expect(install.config.gateway.safe?.toLowerCase()).toBe(SAFE.toLowerCase());
    expect(bundlerEndpoints(install.config, 8453)?.bundlerUrl).toBe(
      `${stub.url}/pimlico/rpc/8453`,
    );

    const support = sink.data.support as Record<string, unknown>;
    expect(support).toMatchObject({
      requested: true,
      expiresAt: '2099-01-02T03:04:05.000Z',
    });
    expect(String(support.safe).toLowerCase()).toBe(SAFE.toLowerCase());
    expect(sink.human).toContain('support     : requested for');
  });

  it('installs direct with a warning when the signup is refused', async () => {
    stub = await stubGateway(503, { error: 'no paymaster capacity' });
    writeConfigValue(configFilePaths().user, 'gateway.url', stub.url);

    const sink = await runNew(['zomi', '--key', KEY, '--supported']);

    expect(stub.received).toHaveLength(1);
    expect(order).toEqual(['signup', 'install']);
    expect(installState.calls).toHaveLength(1);
    const install = installState.calls[0]!;
    expect(install.privateKey).toBe(KEY);
    expect(install.config.author).toEqual({ name: 'zomi', safe: SAFE, source: 'store' });
    // No session was stored, so the install config carries none and, with no
    // Pimlico key either, there is no bundler to send through.
    expect(install.config.gateway.token).toBeUndefined();
    expect(bundlerEndpoints(install.config, 8453)).toBeUndefined();
    expect(store().authors.zomi?.privateKey).toBe(KEY);

    const support = sink.data.support as Record<string, unknown>;
    expect(support.requested).toBe(false);
    expect(String(support.note)).toContain('503');
    expect(sink.warnings.join('\n')).toContain('paymaster support session not requested');
    expect(sink.human).toContain('support     : not requested');
  });

  it('makes no gateway request without -s', async () => {
    stub = await stubGateway(200, {
      token: 'stub-token',
      expiresAt: '2099-01-02T03:04:05.000Z',
      safe: SAFE,
    });
    writeConfigValue(configFilePaths().user, 'gateway.url', stub.url);

    const sink = await runNew(['zomi', '--key', KEY]);

    expect(stub.received).toHaveLength(0);
    expect(order).toEqual(['install']);
    expect(installState.calls[0]?.config.gateway.token).toBeUndefined();
    expect(sink.data.support).toEqual({ requested: false });
  });
});
