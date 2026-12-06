// ============================================================================
// Background support refresh — the request nobody should have to make twice.
//
// `ensureSupportSession` reads the author store, decides whether the active
// author asked for support, and mints a session only when the stored one is
// missing, expired or for another Safe. `gatewaySessionFor` is the routing half
// of the same rule: a session for another Safe is never used, even when a
// refresh cannot happen.
//
// The gateway is a local stub over a real socket, so the signature path is the
// same one the command uses.
// ============================================================================

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Address } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { activeAuthorRecord, readAuthors, writeAuthors } from '../src/core/authors';
import { configFilePaths, writeConfigValue } from '../src/core/configfile';
import { gatewaySessionFor } from '../src/core/gateway';
import { ensureSupportSession } from '../src/core/support';
import type { CliOut } from '../src/lib/out';

const KEY: `0x${string}` = `0x${'11'.repeat(32)}`;
const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;
const OTHER_SAFE = '0x1111111111111111111111111111111111111111' as Address;
const TOKEN = 'refreshed-session-token';
const OLD_TOKEN = 'stale-session-token';
const EXPIRES_AT = '2099-01-02T03:04:05.000Z';
const OLD_EXPIRY = '2000-01-01T00:00:00.000Z';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-support-refresh-'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
  vi.stubEnv('S2S_PRIVATE_KEY', '');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

interface Sink {
  out: CliOut;
  warnings: string[];
}

function sink(): Sink {
  const warnings: string[] = [];
  return {
    warnings,
    out: {
      json: true,
      log: () => undefined,
      warn: (message: string) => warnings.push(message),
      result: () => undefined,
    },
  };
}

interface Stub {
  url: string;
  received: number;
  close: () => Promise<void>;
}

async function stubGateway(status: number, body: Record<string, unknown>): Promise<Stub> {
  const stub: Stub = { url: '', received: 0, close: async () => undefined };
  const server = createServer((req, res) => {
    req.on('data', () => undefined);
    req.on('end', () => {
      stub.received += 1;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  stub.url = `http://127.0.0.1:${String(address.port)}`;
  stub.close = () =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  return stub;
}

function storeSupported(supported: boolean): void {
  writeAuthors({
    active: 'zomi',
    authors: {
      zomi: { privateKey: KEY, safe: SAFE, ...(supported ? { supported: true as const } : {}) },
    },
  });
}

function storeSession(safe: string, expiresAt: string): void {
  const file = configFilePaths().user;
  writeConfigValue(file, 'gateway.token', OLD_TOKEN);
  writeConfigValue(file, 'gateway.expiresAt', expiresAt);
  writeConfigValue(file, 'gateway.safe', safe);
}

describe('ensureSupportSession', () => {
  it('mints and stores a session for a supported author with no session', async () => {
    storeSupported(true);
    const stub = await stubGateway(200, {
      token: TOKEN,
      expiresAt: EXPIRES_AT,
      safe: SAFE,
    });
    vi.stubEnv('S2S_GATEWAY_URL', stub.url);
    const captured = sink();
    try {
      await ensureSupportSession(captured.out);
      expect(stub.received).toBe(1);
      expect(captured.warnings).toEqual([]);
      const config = JSON.parse(readFileSync(configFilePaths().user, 'utf8')) as {
        gateway: Record<string, unknown>;
      };
      expect(config.gateway).toMatchObject({
        url: stub.url,
        token: TOKEN,
        expiresAt: EXPIRES_AT,
        safe: SAFE,
        chainId: 8453,
      });
    } finally {
      await stub.close();
    }
  });

  it('does not post for an author who never asked', async () => {
    storeSupported(false);
    const stub = await stubGateway(200, {
      token: TOKEN,
      expiresAt: EXPIRES_AT,
      safe: SAFE,
    });
    vi.stubEnv('S2S_GATEWAY_URL', stub.url);
    try {
      await ensureSupportSession(sink().out);
      expect(stub.received).toBe(0);
      expect(activeAuthorRecord(readAuthors())?.supported).toBeUndefined();
    } finally {
      await stub.close();
    }
  });

  it('mints again when the session has expired', async () => {
    storeSupported(true);
    const stub = await stubGateway(200, {
      token: TOKEN,
      expiresAt: EXPIRES_AT,
      safe: SAFE,
    });
    vi.stubEnv('S2S_GATEWAY_URL', stub.url);
    storeSession(SAFE, OLD_EXPIRY);
    try {
      await ensureSupportSession(sink().out);
      expect(stub.received).toBe(1);
    } finally {
      await stub.close();
    }
  });

  it('mints again when the session belongs to another Safe', async () => {
    storeSupported(true);
    const stub = await stubGateway(200, {
      token: TOKEN,
      expiresAt: EXPIRES_AT,
      safe: SAFE,
    });
    vi.stubEnv('S2S_GATEWAY_URL', stub.url);
    storeSession(OTHER_SAFE, EXPIRES_AT);
    try {
      await ensureSupportSession(sink().out);
      expect(stub.received).toBe(1);
      const config = JSON.parse(readFileSync(configFilePaths().user, 'utf8')) as {
        gateway: Record<string, unknown>;
      };
      expect(config.gateway.safe).toBe(SAFE);
    } finally {
      await stub.close();
    }
  });

  it('posts nothing when a valid session matches the Safe', async () => {
    storeSupported(true);
    const stub = await stubGateway(200, {
      token: TOKEN,
      expiresAt: EXPIRES_AT,
      safe: SAFE,
    });
    vi.stubEnv('S2S_GATEWAY_URL', stub.url);
    storeSession(SAFE.toLowerCase(), EXPIRES_AT);
    try {
      await ensureSupportSession(sink().out);
      expect(stub.received).toBe(0);
    } finally {
      await stub.close();
    }
  });

  it('warns, and does not throw, when the gateway fails', async () => {
    storeSupported(true);
    const stub = await stubGateway(500, { error: 'gateway is down' });
    vi.stubEnv('S2S_GATEWAY_URL', stub.url);
    const captured = sink();
    try {
      await expect(ensureSupportSession(captured.out)).resolves.toBeUndefined();
      expect(stub.received).toBe(1);
      expect(captured.warnings).toHaveLength(1);
      expect(captured.warnings[0]).toContain('paymaster support session not refreshed');
      expect(captured.warnings[0]).toContain("run 's2s support request'");
      expect(captured.warnings.join('\n')).not.toContain(TOKEN);
    } finally {
      await stub.close();
    }
  });
});

describe('gatewaySessionFor', () => {
  const config = (safe: string | undefined) => ({
    gateway: {
      url: 'https://gateway.example',
      token: TOKEN,
      expiresAt: EXPIRES_AT,
      safe,
    },
  });

  it('returns the session when the stored Safe matches, case insensitively', () => {
    expect(gatewaySessionFor(config(SAFE), SAFE.toLowerCase())).toEqual({
      url: 'https://gateway.example',
      token: TOKEN,
    });
  });

  it('returns undefined when the session belongs to another Safe', () => {
    expect(gatewaySessionFor(config(OTHER_SAFE), SAFE)).toBeUndefined();
  });

  it("keeps today's behaviour when either Safe is unknown", () => {
    expect(gatewaySessionFor(config(undefined), SAFE)).toEqual({
      url: 'https://gateway.example',
      token: TOKEN,
    });
    expect(gatewaySessionFor(config(OTHER_SAFE), undefined)).toEqual({
      url: 'https://gateway.example',
      token: TOKEN,
    });
  });
});
