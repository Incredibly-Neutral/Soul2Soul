// ============================================================================
// Gateway routing — a real socket proves three things per provider leg:
//
//   1. the URL moved under `<gateway>/<provider>/…`,
//   2. no provider credential is in that request,
//   3. `Authorization: Bearer <session token>` is what arrived.
//
// The legs the gateway fronts are Pimlico, Kubo and Pinata. RPC and Filebase
// are not routed: RPC has no local credential any more, and Filebase keeps its
// own key, so both stay direct. A 401 must name `s2s support request`, because
// that is the one failure a retry cannot fix.
// ============================================================================

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Address } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createIpfs } from '../src/adapters/ipfs';
import { makeSafeTxService } from '../src/adapters/safe-tx';
import { bundlerEndpoints, loadConfig, type CliConfig } from '../src/core/config';
import {
  configureGatewayFetch,
  gatewaySession,
  gatewaySessionForConfig,
  gatewaySessionFrom,
  resetGatewayFetchForTests,
  routeFilecoinRpc,
} from '../src/core/gateway';

const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;
const OTHER_SAFE = '0x1111111111111111111111111111111111111111' as Address;
const AUTHOR_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const TOKEN = 'gateway-session-token';
const EXPIRES_AT = '2030-01-02T03:04:05.000Z';
const PIMLICO_KEY = 'pimlico-provider-key';
const SAFE_KEY = 'safetx-provider-key';

interface Received {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

interface Stub {
  url: string;
  received: Received[];
  reply: (status: number, body: unknown) => void;
  close: () => Promise<void>;
}

async function stubGateway(): Promise<Stub> {
  const received: Received[] = [];
  let status = 200;
  let payload: unknown = {};
  const server = createServer((req, res: ServerResponse) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      received.push({
        method: req.method,
        path: req.url,
        headers: req.headers,
        body,
      });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub did not bind');
  return {
    url: `http://127.0.0.1:${String((address as { port: number }).port)}`,
    received,
    reply: (nextStatus: number, nextPayload: unknown) => {
      status = nextStatus;
      payload = nextPayload;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

let dir: string;
let stub: Stub;

function lastReceived(): Received {
  const seen = stub.received.at(-1);
  if (seen === undefined) throw new Error('the stub received no request');
  return seen;
}

function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} is undefined`);
  return value;
}

const paths = (): {
  userConfigPath: string;
  projectConfigPath: string;
  defaultsPath: string;
  authorsPath: string;
} => ({
  userConfigPath: join(dir, 'custom.json'),
  projectConfigPath: join(dir, '.s2sconfig.json'),
  defaultsPath: join(dir, 'defaults.json'),
  authorsPath: join(dir, 'authors.json'),
});

function config(overrides: NodeJS.ProcessEnv = {}): CliConfig {
  return loadConfig(
    {
      S2S_GATEWAY_URL: stub.url,
      S2S_GATEWAY_TOKEN: TOKEN,
      S2S_GATEWAY_EXPIRES_AT: EXPIRES_AT,
      ...overrides,
    },
    paths(),
  );
}

function noSession(overrides: NodeJS.ProcessEnv = {}): CliConfig {
  return loadConfig(
    {
      S2S_GATEWAY_TOKEN: '',
      ...overrides,
    },
    paths(),
  );
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 's2s-gateway-routing-'));
  stub = await stubGateway();
});

afterEach(async () => {
  resetGatewayFetchForTests();
  await stub.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('rpc routing', () => {
  it('leaves explicit custom URLs direct even with a live session', () => {
    const resolved = config({
      S2S_RPC_L1: 'https://my-own-l1.example',
      S2S_RPC_L2: 'https://my-own-base.example',
    });
    expect(resolved.rpc.l1[0]).toBe('https://my-own-l1.example');
    expect(resolved.rpc.l2[0]).toBe('https://my-own-base.example');
  });

  it('never derives an RPC URL from a removed drpc key', () => {
    const resolved = config({
      S2S_DRPC_KEY: 'drpc-provider-key',
      VITE_DRPC_API_KEY: 'drpc-provider-key',
    });
    expect(resolved.rpc.l2[0]).toBe('https://mainnet.base.org');
    expect(JSON.stringify(resolved.rpc)).not.toContain('drpc-provider-key');
    expect(JSON.stringify(resolved.rpc)).not.toContain(stub.url);
  });

  it('keeps an explicit drpc URL in the custom list direct', () => {
    const resolved = config({
      S2S_RPC_L2: 'https://lb.drpc.live/base/explicit-key',
    });
    expect(resolved.rpc.l2[0]).toBe('https://lb.drpc.live/base/explicit-key');
  });
});

describe('bundler routing', () => {
  it('moves the Pimlico endpoints under the gateway', async () => {
    const resolved = config();
    const endpoints = bundlerEndpoints(resolved, 8453);
    expect(endpoints?.bundlerUrl).toBe(`${stub.url}/pimlico/rpc/8453`);
    expect(endpoints?.paymasterUrl).toBe(`${stub.url}/pimlico/rpc/8453`);

    configureGatewayFetch(gatewaySession(resolved));
    await fetch(required(endpoints?.bundlerUrl, 'bundler url'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const seen = lastReceived();
    expect(seen.path).toBe('/pimlico/rpc/8453');
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen.path).not.toContain('apikey');
  });

  it('keeps an explicit Pimlico bundler direct and takes only the paymaster from the session', () => {
    const bundlerUrl = `https://api.pimlico.io/v2/8453/rpc?apikey=${PIMLICO_KEY}`;
    const endpoints = bundlerEndpoints(
      config({ S2S_BUNDLER_URL: bundlerUrl }),
      8453,
    );
    // Per-role escape hatch: an explicit bundler is never rewritten, even when
    // it is a Pimlico URL the gateway could front and a session is live.
    expect(endpoints).toEqual({
      bundlerUrl,
      paymasterUrl: `${stub.url}/pimlico/rpc/8453`,
    });
  });

  it('keeps an explicit Pimlico paymaster direct and takes only the bundler from the session', () => {
    const paymasterUrl = `https://api.pimlico.io/v2/8453/rpc?apikey=${PIMLICO_KEY}`;
    const endpoints = bundlerEndpoints(
      config({ S2S_PAYMASTER_URL: paymasterUrl }),
      8453,
    );
    expect(endpoints).toEqual({
      bundlerUrl: `${stub.url}/pimlico/rpc/8453`,
      paymasterUrl,
    });
  });

  it('keeps explicit endpoints direct with no session', () => {
    const endpoints = bundlerEndpoints(
      noSession({
        S2S_BUNDLER_URL: 'https://bundler.example',
        S2S_PAYMASTER_URL: 'https://paymaster.example',
      }),
      8453,
    );
    expect(endpoints).toEqual({
      bundlerUrl: 'https://bundler.example',
      paymasterUrl: 'https://paymaster.example',
    });
  });

  it('never derives the endpoints from a removed Pimlico key', () => {
    const endpoints = bundlerEndpoints(
      noSession({
        S2S_PIMLICO_KEY: PIMLICO_KEY,
        PIMLICO_KEY: PIMLICO_KEY,
        PIMLICO_API_KEY: PIMLICO_KEY,
      }),
      8453,
    );
    expect(endpoints).toBeUndefined();
  });

  it('keeps explicit endpoints direct when the session belongs to another Safe', () => {
    writeFileSync(
      join(dir, 'authors.json'),
      JSON.stringify({
        active: 'zomi',
        authors: { zomi: { privateKey: AUTHOR_KEY, safe: SAFE } },
      }),
      { mode: 0o600 },
    );
    const resolved = config({
      S2S_PRIVATE_KEY: '',
      S2S_BUNDLER_URL: 'https://bundler.example',
      S2S_PAYMASTER_URL: 'https://paymaster.example',
      S2S_GATEWAY_SAFE: OTHER_SAFE,
    });

    expect(resolved.author).toMatchObject({ source: 'store', safe: SAFE });
    expect(gatewaySessionForConfig(resolved)).toBeUndefined();
    expect(bundlerEndpoints(resolved, 8453)).toEqual({
      bundlerUrl: 'https://bundler.example',
      paymasterUrl: 'https://paymaster.example',
    });
  });

  it('keeps an explicit authorization header set by the transport', async () => {
    // `publication new --supported` mints a session for the publication Safe
    // and sets it on its own transports. The process-wide author session must
    // not overwrite that bearer, or the gateway answers `sender mismatch`.
    const resolved = config();
    configureGatewayFetch(gatewaySession(resolved));
    await fetch(required(bundlerEndpoints(resolved, 8453)?.bundlerUrl, 'bundler url'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer publication-session',
      },
      body: '{}',
    });
    expect(lastReceived().headers.authorization).toBe('Bearer publication-session');
  });

  it('replaces an explicit authorization on a non-pimlico gateway route', async () => {
    // safeTx shares the gateway origin in an assisted install and carries its
    // own service key. That key is a provider credential: the session bearer
    // replaces it, exactly as before the per-transport token existed.
    const resolved = config();
    configureGatewayFetch(gatewaySession(resolved));
    stub.reply(200, { count: 0, results: [], next: null });
    await fetch(`${stub.url}/direct/api/v1/safes/${SAFE}/multisig-transactions/`, {
      method: 'GET',
      headers: { authorization: `Bearer ${SAFE_KEY}` },
    });
    expect(lastReceived().headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('gives a pimlico request with no explicit header the session bearer and translates 401', async () => {
    const resolved = config();
    configureGatewayFetch(gatewaySession(resolved));
    stub.reply(401, { error: 'expired' });
    await expect(
      fetch(required(bundlerEndpoints(resolved, 8453)?.bundlerUrl, 'bundler endpoint'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    ).rejects.toThrow(/s2s support request/);
    expect(lastReceived().headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('lets the gateway answer a pimlico 401 when the request carried its own authorization', async () => {
    // `publication new --supported` sets a session for the publication Safe on
    // its own transports. A 401 there is about that session; `s2s support
    // request` renews the stored author session and cannot fix it, so the
    // wrapper returns the response and viem surfaces the gateway's words.
    const resolved = config();
    configureGatewayFetch(gatewaySession(resolved));
    const words = { error: 'session belongs to another Safe' };
    stub.reply(401, words);
    const response = await fetch(
      required(bundlerEndpoints(resolved, 8453)?.bundlerUrl, 'bundler endpoint'),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer publication-session',
        },
        body: '{}',
      },
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(words);
  });

  it('leaves a gateway signup request unauthenticated', async () => {
    // `publication new` reaches signup after prepareGateway installed the
    // wrapper. The signup is authenticated by its signed body; stamping the
    // stored author bearer could make the gateway mint the new session for the
    // author Safe instead of the publication Safe.
    const resolved = config();
    configureGatewayFetch(gatewaySession(resolved));

    stub.reply(200, { token: 'new-token', expiresAt: EXPIRES_AT });
    await fetch(`${stub.url}/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const signup = lastReceived();
    expect(signup.path).toBe('/auth/signup');
    expect(signup.headers.authorization).toBeUndefined();

    // A normal routed request still carries the session bearer.
    await fetch(required(bundlerEndpoints(resolved, 8453)?.bundlerUrl, 'bundler url'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(lastReceived().headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('turns a gateway 401 into a message that names `s2s support request`', async () => {
    const resolved = config();
    configureGatewayFetch(gatewaySession(resolved));
    stub.reply(401, { error: 'expired' });
    await expect(
      fetch(required(bundlerEndpoints(resolved, 8453)?.bundlerUrl, 'bundler endpoint'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    ).rejects.toThrow(/s2s support request/);
  });
});

describe('ipfs routing', () => {
  const ipfsEnv = {
    S2S_KUBO_GATEWAY: 'kubo.example',
    S2S_PINATA_GATEWAY: 'pinata.example',
  };

  it('sends Kubo writes to the gateway with the session bearer', async () => {
    stub.reply(200, { Hash: 'bafyadd' });
    const cid = await createIpfs(config(ipfsEnv)).addToKubo('hello', 'note.txt');
    expect(cid).toBe('bafyadd');

    const seen = lastReceived();
    expect(seen.path).toBe('/kubo/api/v0/add');
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('keeps the configured Kubo read host as the gateway, not the session origin', () => {
    // ConfigBuilder writes `ipfs.gateway` into the publication config's
    // `dataGateway`; readers fetch `/ipfs/<cid>` from it, so it must never be
    // the assisted-access proxy.
    expect(createIpfs(config(ipfsEnv)).gateway).toBe('kubo.example');
    expect(createIpfs(noSession(ipfsEnv)).gateway).toBe('kubo.example');
  });

  it('sends Pinata pins to the gateway with the session bearer', async () => {
    stub.reply(200, { IpfsHash: 'bafypin' });
    const cid = await createIpfs(config(ipfsEnv)).uploadToPinata('hello', 'note.txt', 'pinata');
    expect(cid).toBe('bafypin');

    const seen = lastReceived();
    expect(seen.path).toBe('/pinata/pinning/pinFileToIPFS');
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('gives Pinata the public Kubo source, never the gateway', async () => {
    stub.reply(200, {});
    const ok = await createIpfs(config(ipfsEnv)).pinCidRemote('bafypin', 'pinata');
    expect(ok).toBe(true);

    const seen = lastReceived();
    expect(seen.path).toBe('/pinata/pinning/pinByHash');
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const body = JSON.parse(seen.body) as {
      pinataOptions?: { sourceIpfs?: { apiUrl?: string } };
    };
    expect(body.pinataOptions?.sourceIpfs?.apiUrl).toBe('https://kubo.example/api/v0');
    expect(JSON.stringify(body)).not.toContain(stub.url);
  });

  it('refuses Kubo writes without a session and names the support request', async () => {
    const direct = createIpfs(noSession(ipfsEnv));
    await expect(direct.addToKubo('hello', 'note.txt')).rejects.toThrow(/s2s support request/);
    await expect(direct.dagPut('{}', 'dag.json')).rejects.toThrow(/s2s support request/);
  });

  it('refuses Pinata writes without a session and names the support request', async () => {
    const direct = createIpfs(noSession(ipfsEnv));
    await expect(direct.uploadToPinata('hello', 'note.txt', 'pinata')).rejects.toThrow(
      /s2s support request/,
    );
    await expect(direct.pinCidRemote('bafypin', 'pinata')).rejects.toThrow(
      /s2s support request/,
    );
  });

  it('refuses Kubo and Pinata writes when the session belongs to another Safe', async () => {
    writeFileSync(
      join(dir, 'authors.json'),
      JSON.stringify({
        active: 'zomi',
        authors: { zomi: { privateKey: AUTHOR_KEY, safe: SAFE } },
      }),
      { mode: 0o600 },
    );
    const direct = createIpfs(
      config({ ...ipfsEnv, S2S_PRIVATE_KEY: '', S2S_GATEWAY_SAFE: OTHER_SAFE }),
    );
    await expect(direct.addToKubo('hello', 'note.txt')).rejects.toThrow(/s2s support request/);
    await expect(direct.uploadToPinata('hello', 'note.txt', 'pinata')).rejects.toThrow(
      /s2s support request/,
    );
  });
});

describe('safe transaction routing', () => {
  it('is untouched by a live gateway session', async () => {
    stub.reply(200, { count: 0, results: [], next: null });
    const service = makeSafeTxService({
      config: config({
        S2S_SAFE_TX_URL: `${stub.url}/direct`,
        S2S_SAFE_TX_API_KEY: SAFE_KEY,
      }),
    });
    await service.pending(SAFE);

    const seen = lastReceived();
    expect(seen.path).toBe(`/direct/api/v1/safes/${SAFE}/multisig-transactions/?executed=false&ordering=nonce&limit=100`);
    expect(seen.headers.authorization).toBe(`Bearer ${SAFE_KEY}`);
    expect(seen.headers.authorization).not.toContain(TOKEN);
  });

  it('keeps the direct service URL and its key with no session', async () => {
    stub.reply(200, { count: 0, results: [], next: null });
    const service = makeSafeTxService({
      config: noSession({
        S2S_SAFE_TX_URL: `${stub.url}/direct`,
        S2S_SAFE_TX_API_KEY: SAFE_KEY,
      }),
    });
    await service.pending(SAFE);

    const seen = lastReceived();
    expect(seen.path).toBe(`/direct/api/v1/safes/${SAFE}/multisig-transactions/?executed=false&ordering=nonce&limit=100`);
    expect(seen.headers.authorization).toBe(`Bearer ${SAFE_KEY}`);
  });
});

describe('filecoin routing', () => {
  it('moves the Glif endpoint to the chain path, and only the Glif endpoint', () => {
    const session = gatewaySession(config());
    expect(session).toBeDefined();
    expect(routeFilecoinRpc('https://api.node.glif.io/rpc/v1', 'mainnet', session)).toBe(
      `${stub.url}/filecoin/rpc/314`,
    );
    expect(
      routeFilecoinRpc('https://api.calibration.node.glif.io/rpc/v1', 'mainnet', session),
    ).toBe(`${stub.url}/filecoin/rpc/314159`);
    expect(routeFilecoinRpc('https://api.node.glif.io/rpc/v1', 'calibration', session)).toBe(
      `${stub.url}/filecoin/rpc/314159`,
    );
    expect(routeFilecoinRpc('https://glif.example/rpc/v1', 'mainnet', session)).toBe(
      'https://glif.example/rpc/v1',
    );
    expect(routeFilecoinRpc('https://api.node.glif.io/rpc/v1', 'mainnet', undefined)).toBe(
      'https://api.node.glif.io/rpc/v1',
    );
  });
});

describe('session validity', () => {
  it('ignores an expired session', () => {
    expect(
      gatewaySessionFrom({
        url: 'https://gateway.example',
        token: TOKEN,
        expiresAt: '2000-01-01T00:00:00.000Z',
      }),
    ).toBeUndefined();
    expect(
      gatewaySessionFrom({
        url: 'https://gateway.example',
        token: TOKEN,
        expiresAt: EXPIRES_AT,
      }),
    ).toEqual({ url: 'https://gateway.example', token: TOKEN });
  });
});
