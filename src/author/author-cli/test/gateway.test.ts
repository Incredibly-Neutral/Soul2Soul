// ============================================================================
// `s2s gateway` — signup over a real socket, the stored session, and the one
// thing the token must never do: appear on stdout.
//
// The stub speaks the proxy's contract (POST <origin>/auth/signup, JSON in,
// JSON out). The signature is recovered with the same domain and types the
// command signs, so a field renamed on either side fails here.
// ============================================================================

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { recoverTypedDataAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { findConfigCommand } from '../src/commands/config';
import { findGatewayCommand } from '../src/commands/gateway';
import { authorsFilePath, writeAuthors } from '../src/core/authors';
import { configFilePaths, readConfigFile } from '../src/core/configfile';
import { parseCommandArgs, parseArgs, type ParsedArgs } from '../src/lib/args';
import { CliError } from '../src/lib/errors';
import type { CliOut } from '../src/lib/out';

const KEY: `0x${string}` = `0x${'11'.repeat(32)}`;
const EOA = privateKeyToAccount(KEY).address;
const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;
const TOKEN = 'session-token-that-must-not-be-printed';
const EXPIRES_AT = '2030-01-02T03:04:05.000Z';
const CHAIN_ID = 8453;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-gateway-'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
  writeAuthors({ active: 'zomi', authors: { zomi: { privateKey: KEY, safe: SAFE } } });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

interface Captured {
  out: CliOut;
  results: Record<string, unknown>[];
  humans: string[];
  warnings: string[];
}

function capture(): Captured {
  const results: Record<string, unknown>[] = [];
  const humans: string[] = [];
  const warnings: string[] = [];
  const out: CliOut = {
    json: true,
    log: () => undefined,
    warn: (message: string) => warnings.push(message),
    result: (data: unknown, text?: string) => {
      results.push(data as Record<string, unknown>);
      if (text !== undefined) humans.push(text);
    },
  };
  return { out, results, humans, warnings };
}

interface Received {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

interface Stub {
  url: string;
  received: Received[];
  close: () => Promise<void>;
}

/** A local gateway that answers every POST with the same status and JSON body. */
async function stubGateway(status: number, body: Record<string, unknown>): Promise<Stub> {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on('end', () => {
      received.push({
        method: req.method,
        path: req.url,
        headers: req.headers,
        body: JSON.parse(raw) as Record<string, unknown>,
      });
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
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}

async function runGateway(action: 'login' | 'status' | 'logout', argv: string[]) {
  const command = findGatewayCommand(action);
  if (!command) throw new Error(`no gateway action '${action}'`);
  const sink = capture();
  const args: ParsedArgs = parseCommandArgs(argv, command.flags);
  await command.run(sink.out, { flags: args.flags, positionals: args.positionals });
  return sink;
}

describe('gateway login', () => {
  it('posts the Safe signup and the signature recovers to the stored key', async () => {
    const stub = await stubGateway(200, {
      token: TOKEN,
      expiresAt: EXPIRES_AT,
      safe: SAFE,
      signer: EOA,
    });
    try {
      const sink = await runGateway('login', ['--url', stub.url]);
      expect(sink.results[0]).toMatchObject({
        action: 'gateway.login',
        url: stub.url,
        safe: SAFE,
        chainId: CHAIN_ID,
        expiresAt: EXPIRES_AT,
      });

      const request = stub.received[0];
      expect(request?.method).toBe('POST');
      expect(request?.path).toBe('/auth/signup');
      expect(request?.headers['content-type']).toContain('application/json');
      expect(request?.body).toMatchObject({
        safe: SAFE,
        chainId: CHAIN_ID,
        signer: EOA,
      });
      expect(typeof request?.body.issuedAt).toBe('number');
      expect(request?.body.nonce).toMatch(/^0x[0-9a-f]{64}$/);
      expect(request?.body.signature).toMatch(/^0x[0-9a-f]+$/);

      const recovered = await recoverTypedDataAddress({
        domain: { name: 's2s-assisted-access', version: '1', chainId: CHAIN_ID },
        types: {
          Signup: [
            { name: 'safe', type: 'address' },
            { name: 'issuedAt', type: 'uint256' },
            { name: 'nonce', type: 'bytes32' },
          ],
        },
        primaryType: 'Signup',
        message: {
          safe: request?.body.safe as Address,
          issuedAt: BigInt(request?.body.issuedAt as number),
          nonce: request?.body.nonce as Hex,
        },
        signature: request?.body.signature as Hex,
      });
      expect(recovered).toBe(EOA);
    } finally {
      await stub.close();
    }
  });

  it('stores the session in the custom config, never stdout, on 200', async () => {
    const stub = await stubGateway(200, {
      token: TOKEN,
      expiresAt: EXPIRES_AT,
      safe: SAFE,
      signer: EOA,
    });
    try {
      const sink = await runGateway('login', ['--url', stub.url]);
      const config = readConfigFile(configFilePaths().user);
      expect(config.gateway).toMatchObject({
        url: stub.url,
        token: TOKEN,
        expiresAt: EXPIRES_AT,
        safe: SAFE,
        chainId: CHAIN_ID,
      });
      expect(JSON.stringify(sink.results)).not.toContain(TOKEN);
      expect(sink.humans.join('\n')).not.toContain(TOKEN);
    } finally {
      await stub.close();
    }
  });

  it('prints the gateway error and stores nothing on 403', async () => {
    const stub = await stubGateway(403, { error: 'signer is not an owner of this Safe' });
    try {
      const sink = capture();
      await expect(runGateway('login', ['--url', stub.url])).rejects.toThrow(CliError);
      await expect(runGateway('login', ['--url', stub.url])).rejects.toThrow(/not an owner/);
      expect(stub.received).toHaveLength(2);
      expect(existsSync(configFilePaths().user)).toBe(false);
      expect(sink.results).toEqual([]);
      expect(JSON.stringify(sink.results)).not.toContain(TOKEN);
    } finally {
      await stub.close();
    }
  });
});

describe('gateway status', () => {
  it('reports url, safe, chain, expiry and never the token', async () => {
    const stub = await stubGateway(200, {
      token: TOKEN,
      expiresAt: EXPIRES_AT,
      safe: SAFE,
      signer: EOA,
    });
    try {
      await runGateway('login', ['--url', stub.url]);
      const sink = await runGateway('status', []);

      expect(sink.results[0]).toMatchObject({
        action: 'gateway.status',
        url: stub.url,
        safe: SAFE,
        chainId: CHAIN_ID,
        expiresAt: EXPIRES_AT,
        expired: false,
      });
      const output = `${JSON.stringify(sink.results)}\n${sink.humans.join('\n')}`;
      expect(output).not.toContain(TOKEN);
    } finally {
      await stub.close();
    }
  });

  it('omits the Safe from config get and lists no token', async () => {
    const stub = await stubGateway(200, {
      token: TOKEN,
      expiresAt: EXPIRES_AT,
      safe: SAFE,
      signer: EOA,
    });
    try {
      await runGateway('login', ['--url', stub.url]);

      const get = findConfigCommand('get');
      const sink = capture();
      get?.run(sink.out, parseArgs(['gateway.safe']));
      expect(sink.results[0]).toEqual({ key: 'gateway.safe', value: null });

      const list = findConfigCommand('list');
      const listed = capture();
      list?.run(listed.out, parseArgs([]));
      const listedConfig = (listed.results[0] as { config: Record<string, unknown> }).config;
      expect(listedConfig.gateway).not.toHaveProperty('safe');
      expect(JSON.stringify(listedConfig)).not.toContain(TOKEN);
      expect(JSON.stringify(listedConfig)).not.toContain(SAFE);
    } finally {
      await stub.close();
    }
  });
});
