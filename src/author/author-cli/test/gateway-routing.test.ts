// ============================================================================
// Gateway routing — a real socket proves four things per provider leg:
//
//   1. the URL moved under `<gateway>/<provider>/…`,
//   2. the provider credential is gone from that request,
//   3. `Authorization: Bearer <session token>` is what arrived,
//   4. with no session the direct URL and its provider credential are intact.
//
// The stub is one server for every leg: each test swaps the reply for the path
// it is about to hit. A 401 must name `s2s support request`, because that is the
// one failure a retry cannot fix.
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
const DRPC_KEY = 'drpc-provider-key';
const PIMLICO_KEY = 'pimlico-provider-key';
const KUBO_TOKEN = 'kubo-provider-token';
const PINATA_JWT = 'pinata-provider-jwt';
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
  legacyConfigPath: string;
  defaultsPath: string;
  authorsPath: string;
} => ({
  userConfigPath: join(dir, 'custom.json'),
  projectConfigPath: join(dir, '.s2sconfig.json'),
  legacyConfigPath: join(dir, 'config.json'),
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
  it('moves the drpc key path to the gateway and sends only the session bearer', async () => {
    const resolved = config({ S2S_DRPC_KEY: DRPC_KEY });
    const url = resolved.rpc.l2[0];
    expect(url).toBe(`${stub.url}/drpc/rpc/8453`);

    configureGatewayFetch(gatewaySession(resolved));
    stub.reply(200, { jsonrpc: '2.0', id: 1, result: '0x1' });
    const response = await fetch(required(url, 'rpc endpoint'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
    });
    expect(response.status).toBe(200);

    const seen = lastReceived();
    expect(seen.path).toBe('/drpc/rpc/8453');
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(seen.path).not.toContain(DRPC_KEY);
    expect(JSON.stringify(seen.headers)).not.toContain(DRPC_KEY);
  });

  it('keeps the direct drpc URL and its key with no session', () => {
    const resolved = noSession({ S2S_DRPC_KEY: DRPC_KEY });
    expect(resolved.rpc.l2[0]).toBe(`https://lb.drpc.live/base/${DRPC_KEY}`);
  });

  it('keeps provider URLs direct when the session belongs to another Safe', () => {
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
      S2S_DRPC_KEY: DRPC_KEY,
      S2S_PIMLICO_KEY: PIMLICO_KEY,
      S2S_GATEWAY_SAFE: OTHER_SAFE,
    });

    expect(resolved.author).toMatchObject({ source: 'store', safe: SAFE });
    expect(gatewaySessionForConfig(resolved)).toBeUndefined();
    expect(resolved.rpc.l2[0]).toBe(`https://lb.drpc.live/base/${DRPC_KEY}`);
    expect(bundlerEndpoints(resolved, 8453)?.bundlerUrl).toBe(
      `https://api.pimlico.io/v2/8453/rpc?apikey=${PIMLICO_KEY}`,
    );
  });

  it('routes derived drpc URLs in the custom lists with only the session bearer', async () => {
    const resolved = config({
      S2S_DRPC_KEY: DRPC_KEY,
      S2S_RPC_L1: `https://lb.drpc.live/eth/${DRPC_KEY}`,
      S2S_RPC_L2: `https://lb.drpc.live/base/${DRPC_KEY}`,
    });
    expect(resolved.rpc.l1[0]).toBe(`${stub.url}/drpc/rpc/1`);
    expect(resolved.rpc.l2[0]).toBe(`${stub.url}/drpc/rpc/8453`);

    configureGatewayFetch(gatewaySession(resolved));
    stub.reply(200, { jsonrpc: '2.0', id: 1, result: '0x1' });
    await fetch(required(resolved.rpc.l1[0], 'l1 rpc endpoint'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const l1 = lastReceived();
    expect(l1.path).toBe('/drpc/rpc/1');
    expect(l1.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(l1.path).not.toContain(DRPC_KEY);

    await fetch(required(resolved.rpc.l2[0], 'l2 rpc endpoint'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const l2 = lastReceived();
    expect(l2.path).toBe('/drpc/rpc/8453');
    expect(l2.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(l2.path).not.toContain(DRPC_KEY);
  });

  it('keeps a non-drpc custom URL direct while routing the derived one', () => {
    const resolved = config({
      S2S_DRPC_KEY: DRPC_KEY,
      S2S_RPC_L1: `https://lb.drpc.live/eth/${DRPC_KEY}`,
      S2S_RPC_L2: 'https://my-own-base.example',
    });
    expect(resolved.rpc.l1[0]).toBe(`${stub.url}/drpc/rpc/1`);
    expect(resolved.rpc.l2[0]).toBe('https://my-own-base.example');
  });

  it('keeps derived drpc URLs in the custom lists direct with no session', () => {
    const l1 = `https://lb.drpc.live/eth/${DRPC_KEY}`;
    const l2 = `https://lb.drpc.live/base/${DRPC_KEY}`;
    const resolved = noSession({
      S2S_DRPC_KEY: DRPC_KEY,
      S2S_RPC_L1: l1,
      S2S_RPC_L2: l2,
    });
    expect(resolved.rpc.l1[0]).toBe(l1);
    expect(resolved.rpc.l2[0]).toBe(l2);
  });

  it('routes derived drpc URLs from a legacy config file', () => {
    const l1 = `https://lb.drpc.live/eth/${DRPC_KEY}`;
    const l2 = `https://lb.drpc.live/base/${DRPC_KEY}`;
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ rpcL1: l1, rpcL2: l2 }),
      { mode: 0o600 },
    );

    const resolved = config({ S2S_DRPC_KEY: DRPC_KEY });
    expect(resolved.rpc.l1[0]).toBe(`${stub.url}/drpc/rpc/1`);
    expect(resolved.rpc.l2[0]).toBe(`${stub.url}/drpc/rpc/8453`);
  });

  it('routes a lone derived custom URL and dedupes it against the fallback', () => {
    const resolved = config({
      S2S_DRPC_KEY: DRPC_KEY,
      S2S_RPC_L1: `https://lb.drpc.live/eth/${DRPC_KEY}`,
    });
    const routed = `${stub.url}/drpc/rpc/1`;
    expect(resolved.rpc.l1[0]).toBe(routed);
    expect(resolved.rpc.l1.filter((url) => url === routed)).toHaveLength(1);
  });

  it('routes only the derived drpc entry in a mixed custom list', () => {
    const derived = `https://lb.drpc.live/eth/${DRPC_KEY}`;
    const explicit = 'https://my-own-l1.example';
    const resolved = config({
      S2S_DRPC_KEY: DRPC_KEY,
      S2S_RPC_L1: `${derived},${explicit}`,
      S2S_RPC_L2: 'https://my-own-base.example',
    });
    expect(resolved.rpc.l1[0]).toBe(`${stub.url}/drpc/rpc/1`);
    expect(resolved.rpc.l1[1]).toBe(explicit);
    expect(resolved.rpc.l2[0]).toBe('https://my-own-base.example');
  });

  it('leaves an explicit RPC URL direct', () => {
    const resolved = config({
      S2S_DRPC_KEY: DRPC_KEY,
      S2S_RPC_L2: 'https://my-own-base.example',
    });
    expect(resolved.rpc.l2[0]).toBe('https://my-own-base.example');
  });

  it('turns a gateway 401 into a message that names `s2s support request`', async () => {
    const resolved = config({ S2S_DRPC_KEY: DRPC_KEY });
    configureGatewayFetch(gatewaySession(resolved));
    stub.reply(401, { error: 'expired' });
    await expect(
      fetch(required(resolved.rpc.l2[0], 'rpc endpoint'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    ).rejects.toThrow(/s2s support request/);
  });
});

describe('bundler routing', () => {
  it('moves the derived Pimlico endpoint and drops the apikey query', async () => {
    const resolved = config({ S2S_PIMLICO_KEY: PIMLICO_KEY });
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
    expect(seen.path).not.toContain(PIMLICO_KEY);
  });

  it('keeps the direct Pimlico URL and apikey with no session', () => {
    const endpoints = bundlerEndpoints(
      noSession({ S2S_PIMLICO_KEY: PIMLICO_KEY }),
      8453,
    );
    expect(endpoints?.bundlerUrl).toBe(
      `https://api.pimlico.io/v2/8453/rpc?apikey=${PIMLICO_KEY}`,
    );
  });
});

describe('ipfs routing', () => {
  const ipfsEnv = {
    S2S_KUBO_GATEWAY: 'kubo.example',
    S2S_KUBO_TOKEN: KUBO_TOKEN,
    S2S_PINATA_JWT: PINATA_JWT,
    S2S_PINATA_GATEWAY: 'pinata.example',
  };

  it('sends Kubo writes to the gateway with the session bearer', async () => {
    stub.reply(200, { Hash: 'bafyadd' });
    const cid = await createIpfs(config(ipfsEnv)).addToKubo('hello', 'note.txt');
    expect(cid).toBe('bafyadd');

    const seen = lastReceived();
    expect(seen.path).toBe('/kubo/api/v0/add');
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(seen.headers)).not.toContain(KUBO_TOKEN);
  });

  it('sends Pinata pins to the gateway with the session bearer', async () => {
    stub.reply(200, { IpfsHash: 'bafypin' });
    const cid = await createIpfs(config(ipfsEnv)).uploadToPinata('hello', 'note.txt', 'pinata');
    expect(cid).toBe('bafypin');

    const seen = lastReceived();
    expect(seen.path).toBe('/pinata/pinning/pinFileToIPFS');
    expect(seen.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(seen.headers)).not.toContain(PINATA_JWT);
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

  it('keeps the configured provider with no session', () => {
    const direct = createIpfs(noSession(ipfsEnv));
    expect(direct.gateway).toBe('kubo.example');
  });

  it('keeps the configured provider when the session belongs to another Safe', () => {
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
    expect(direct.gateway).toBe('kubo.example');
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
