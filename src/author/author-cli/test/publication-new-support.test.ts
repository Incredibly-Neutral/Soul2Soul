// ============================================================================
// `s2s publication new --supported` mints per-chain paymaster sessions for the
// publication Safe, before anything is written.
//
// The session a machine already holds belongs to the author Safe, while the
// create sends its userOps from the publication Safe: the gateway answers
// `sender mismatch` at the first L1 userOp. So the flag asks for a session for
// the predicted publication Safe on each chain, applies it to that chain's
// runner, and only then starts the create. The sessions are transient — minted,
// used, discarded — and a refused signup is fatal before the create runs.
//
// The gateway is a local stub speaking the real `POST <origin>/auth/signup`
// contract; the chain work is mocked per file, because this test is about who
// signs up for what and when.
// ============================================================================

import { createServer } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import { parseCommandArgs } from '../src/lib/args';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const EOA = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const AUTHOR_SAFE = '0x00000000000000000000000000000000000000a1';
const PUBLICATION_SAFE = '0x00000000000000000000000000000000000000aa';
const FACTORY = '0x00000000000000000000000000000000000000f1';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f2';
const RPC = 'http://127.0.0.1:0/test-rpc';
const EXPLICIT_BUNDLER = 'https://bundler.example';
const EXPLICIT_PAYMASTER = 'https://paymaster.example';

/** What happened, in order: the stub's signup, then the create. */
const order = vi.hoisted(() => [] as string[]);

interface RunnerTrace {
  chainId: number;
  bundlerUrl: string;
  paymasterUrl: string | undefined;
  authTokens: string[];
  salts: string[];
}

const runnerState = vi.hoisted(() => ({
  created: [] as RunnerTrace[],
}));

/** Per-chain prediction, so a test can make the twins disagree. */
const predictions = vi.hoisted(() => ({} as Record<number, string>));

const createState = vi.hoisted(() => ({
  calls: 0,
}));

vi.mock('../src/adapters/tx-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/adapters/tx-runner')>();
  const create = (opts: {
    chain: { id: number };
    bundlerUrl: string;
    paymasterUrl: string | undefined;
  }): Promise<unknown> => {
    const trace: RunnerTrace = {
      chainId: opts.chain.id,
      bundlerUrl: opts.bundlerUrl,
      paymasterUrl: opts.paymasterUrl,
      authTokens: [],
      salts: [],
    };
    runnerState.created.push(trace);
    return Promise.resolve({
      address: () => PUBLICATION_SAFE,
      isDeployed: () => Promise.resolve(false),
      deploy: () => Promise.resolve('0x'),
      setAuthorization: (token: string) => {
        trace.authTokens.push(token);
      },
      connectToFreshSafe: (salt: string) => {
        trace.salts.push(salt);
        return Promise.resolve(predictions[opts.chain.id] ?? PUBLICATION_SAFE);
      },
      updateSigner: () => Promise.resolve(PUBLICATION_SAFE),
      connectToExistingSafe: () => Promise.resolve(PUBLICATION_SAFE),
      genericRead: () => Promise.resolve(null),
      genericTx: () => Promise.resolve('0x'),
      batchGenericTx: () => Promise.resolve([]),
      sendCall: () => Promise.resolve('0x'),
    });
  };
  return {
    ...actual,
    createSafeRunner: create as unknown as typeof actual.createSafeRunner,
  };
});

vi.mock('../src/core/publication-create', () => ({
  createPublication: (): Promise<unknown> => {
    order.push('create');
    createState.calls += 1;
    return Promise.resolve({
      name: 'blog.soul2soul.eth',
      safe: PUBLICATION_SAFE,
      recordsModule: '0x00000000000000000000000000000000000000b1',
      publicationModule: '0x00000000000000000000000000000000000000b2',
      authors: [AUTHOR_SAFE],
      owners: { l1: [EOA], l2: [EOA, AUTHOR_SAFE] },
      repo: 'acme/site',
      branch: 'main',
      configCid: 'bafyconfig',
      feed: '0x0000000000000000000000000000000000000000',
    });
  },
}));

vi.mock('../src/core/author-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/author-safe')>();
  return {
    ...actual,
    authorSafeState: (): Promise<Awaited<ReturnType<typeof actual.authorSafeState>>> =>
      Promise.resolve({
        address: AUTHOR_SAFE as `0x${string}`,
        eoa: EOA as `0x${string}`,
        salt: null,
        chain: 'base',
        safeSource: 'given',
        deployed: true,
      }),
  };
});

vi.mock('../src/core/publications', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/publications')>();
  return {
    ...actual,
    findPublication: () => undefined,
    readPublications: () => ({ v: 1, publications: {} }),
    upsertPublication: () => '/tmp/publications.json',
  };
});

vi.mock('../src/core/starter-home', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/starter-home')>();
  return {
    ...actual,
    renderStarterHome: (): Promise<unknown> => {
      order.push('render');
      return Promise.resolve({
        cid: 'bafystarter',
        rootTx: { success: true, hash: '0xstarterroot' },
        trace: [],
      });
    },
  };
});

import { newPublication } from '../src/commands/new';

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
  /** Status to answer with, per signup body; 200 unless this says otherwise. */
  fail: ((body: Record<string, unknown>) => number | undefined) | undefined;
  close: () => Promise<void>;
}

/** A local gateway answering `POST /auth/signup` with a token per chain. */
async function stubGateway(): Promise<Stub> {
  const stub: Stub = {
    url: '',
    received: [],
    fail: undefined,
    close: async () => undefined,
  };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      order.push('signup');
      stub.received.push({ path: req.url, body });
      const status = stub.fail?.(body) ?? 200;
      if (status !== 200) {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `refused on chain ${String(body.chainId)}` }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          token: `token-${String(body.chainId)}`,
          expiresAt: '2099-01-02T03:04:05.000Z',
          safe: body.safe,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub did not bind');
  stub.url = `http://127.0.0.1:${String(address.port)}`;
  stub.close = () =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    });
  return stub;
}

let stub: Stub;

beforeEach(async () => {
  stub = await stubGateway();
  order.length = 0;
  runnerState.created.length = 0;
  createState.calls = 0;
  for (const key of Object.keys(predictions)) delete predictions[Number(key)];
});

afterEach(async () => {
  await stub.close();
});

function context(gatewayUrl: string | undefined): CliContext {
  return {
    config: {
      privateKey: KEY,
      entryPoint: '0.7',
      gateway: { url: gatewayUrl },
      bundler: { url: EXPLICIT_BUNDLER },
      paymaster: { url: EXPLICIT_PAYMASTER },
      github: { token: 'gh-token' },
      author: { name: 'zomi', safe: AUTHOR_SAFE, source: 'store' },
    },
    out: undefined as unknown as CliOut,
    rpcs: { L1: [RPC], L2: [RPC] },
    protocolInfo: { publicationFactory: FACTORY, ensRegistry: ENS_REGISTRY },
    ipfs: {},
  } as unknown as CliContext;
}

async function runNew(argv: string[], gatewayUrl: string | undefined): Promise<Sink> {
  const sink = recorder();
  const ctx = context(gatewayUrl);
  ctx.out = sink.out;
  const parsed = parseCommandArgs(argv, newPublication.flags);
  await newPublication.run(ctx, { flags: parsed.flags, positionals: parsed.positionals });
  return sink;
}

function runnerFor(chainId: number): RunnerTrace {
  const found = runnerState.created.find((trace) => trace.chainId === chainId);
  if (found === undefined) throw new Error(`no runner created for chain ${String(chainId)}`);
  return found;
}

describe('publication new --supported', () => {
  it('signs up for the publication Safe on both chains, then creates through both tokens', async () => {
    const sink = await runNew(
      ['blog', '--repo', 'acme/site', '--branch', 'main', '--supported'],
      stub.url,
    );

    // Two signups, L1 then L2, for the predicted publication Safe and signed by
    // the run's EOA — and both before the create touches the chain.
    expect(order).toEqual(['signup', 'signup', 'create', 'render']);
    expect(stub.received.map((entry) => entry.path)).toEqual(['/auth/signup', '/auth/signup']);
    expect(stub.received.map((entry) => entry.body.chainId)).toEqual([1, 8453]);
    for (const entry of stub.received) {
      expect(String(entry.body.safe).toLowerCase()).toBe(PUBLICATION_SAFE.toLowerCase());
      expect(String(entry.body.signer).toLowerCase()).toBe(EOA.toLowerCase());
    }

    // The Safe was predicted before any signup, on both runners.
    expect(runnerFor(1).salts).toEqual(['publication_safe_blog.soul2soul.eth']);
    expect(runnerFor(8453).salts).toEqual(['publication_safe_blog.soul2soul.eth']);

    // Each chain's session rides its own runner, and the routed endpoints win
    // over the explicit ones in the config.
    expect(runnerFor(1).authTokens).toEqual(['token-1']);
    expect(runnerFor(8453).authTokens).toEqual(['token-8453']);
    expect(runnerFor(1).bundlerUrl).toBe(`${stub.url}/pimlico/rpc/1`);
    expect(runnerFor(1).paymasterUrl).toBe(`${stub.url}/pimlico/rpc/1`);
    expect(runnerFor(8453).bundlerUrl).toBe(`${stub.url}/pimlico/rpc/8453`);
    expect(runnerFor(8453).paymasterUrl).toBe(`${stub.url}/pimlico/rpc/8453`);

    expect(sink.data.supported).toBe(true);
    expect(sink.human).toContain(
      `  support      : session for ${PUBLICATION_SAFE} on chains 1, 8453`,
    );
  });

  it('aborts before the create when the chain-1 signup is refused', async () => {
    stub.fail = (body) => (body.chainId === 1 ? 503 : undefined);

    await expect(
      runNew(['blog', '--repo', 'acme/site', '--branch', 'main', '--supported'], stub.url),
    ).rejects.toThrow(/chain 1.*refused on chain 1/s);

    expect(createState.calls).toBe(0);
    expect(order).toEqual(['signup']);
    expect(runnerState.created.every((trace) => trace.authTokens.length === 0)).toBe(true);
  });

  it('asks for no session without the flag and reports supported: false', async () => {
    const sink = await runNew(['blog', '--repo', 'acme/site', '--branch', 'main'], stub.url);

    expect(stub.received).toHaveLength(0);
    expect(order).toEqual(['create', 'render']);
    expect(runnerFor(1).bundlerUrl).toBe(EXPLICIT_BUNDLER);
    expect(runnerFor(1).paymasterUrl).toBe(EXPLICIT_PAYMASTER);
    expect(runnerFor(1).authTokens).toEqual([]);
    expect(sink.data.supported).toBe(false);
    expect(sink.human).not.toContain('support      :');
  });

  it('aborts before any signup when the twin predictions differ', async () => {
    predictions[1] = '0x0000000000000000000000000000000000000011';
    predictions[8453] = '0x0000000000000000000000000000000000000022';

    await expect(
      runNew(['blog', '--repo', 'acme/site', '--branch', 'main', '--supported'], stub.url),
    ).rejects.toThrow(/twin Safes differ/);

    expect(stub.received).toHaveLength(0);
    expect(createState.calls).toBe(0);
    expect(order).toEqual([]);
  });

  it('refuses --supported without a gateway URL before building anything', async () => {
    await expect(
      runNew(['blog', '--repo', 'acme/site', '--branch', 'main', '--supported'], undefined),
    ).rejects.toThrow(/gateway\.url/);

    expect(stub.received).toHaveLength(0);
    expect(runnerState.created).toHaveLength(0);
    expect(createState.calls).toBe(0);
  });
});
