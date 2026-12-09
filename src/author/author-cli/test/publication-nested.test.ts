// ============================================================================
// The publication signup when the publication Safe's only owner is the author
// Safe: `signer` must be that Safe, and the signature must be the SafeMessage
// its EOA owner signs. Nothing here opens a socket except the stub gateway.
// ============================================================================

import { createServer } from 'node:http';

import {
  encodeAbiParameters,
  encodeFunctionData,
  hashTypedData,
  recoverAddress,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';

import { safeAbi } from '@s2s/soul2soul-shared';

import type { SafeRunnerHandle } from '../src/adapters/tx-runner';
import type { CliContext } from '../src/core/context';
import {
  defaultPublicationRunnerSeams,
  openPublicationRunner,
  type PublicationRunnerSeams,
} from '../src/core/publication-runner';
import { CliError } from '../src/lib/errors';
import {
  requestSupport,
  SIGNUP_DOMAIN,
  SIGNUP_TYPES,
  type SupportSignupInput,
} from '../src/core/support';
import { safeMessageHash } from '../src/adapters/safe-nested';

const KEY: Hex = `0x${'11'.repeat(32)}`;
const EOA = privateKeyToAccount(KEY).address;
const PUBLICATION_SAFE = '0x00000000000000000000000000000000000000aa' as Address;
const AUTHOR_SAFE = '0x00000000000000000000000000000000000000a1' as Address;
const CHAIN_ID = 8453;
const RPC = 'http://127.0.0.1:1';
const TOKEN = 'publication-session';

interface Received {
  body: Record<string, unknown>;
}

async function stubGateway(): Promise<{
  url: string;
  received: Received[];
  close: () => Promise<void>;
}> {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on('end', () => {
      received.push({ body: JSON.parse(raw) as Record<string, unknown> });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          token: TOKEN,
          expiresAt: '2030-01-02T03:04:05.000Z',
          safe: PUBLICATION_SAFE,
        }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub did not bind');
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

interface StubServer {
  url: string;
  close: () => Promise<void>;
}

/** One JSON-RPC server; a thrown handler becomes a JSON-RPC error. */
async function jsonRpcStub(
  handler: (method: string, params: unknown) => unknown,
): Promise<StubServer> {
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on('end', () => {
      const parsed = JSON.parse(raw) as { id?: unknown; method: string; params?: unknown };
      let payload: Record<string, unknown>;
      try {
        payload = {
          jsonrpc: '2.0',
          id: parsed.id ?? 1,
          result: handler(parsed.method, parsed.params),
        };
      } catch (err) {
        payload = {
          jsonrpc: '2.0',
          id: parsed.id ?? 1,
          error: {
            code: -32601,
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub did not bind');
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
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

function context(origin: string, rpcUrl = RPC): CliContext {
  return {
    config: {
      privateKey: KEY,
      entryPoint: '0.7',
      // No explicit bundler or paymaster: both roles route through the gateway,
      // which is what makes the runner mint its own session.
      bundler: {},
      paymaster: {},
      gateway: { url: origin },
    },
    rpcs: { L1: [rpcUrl], L2: [rpcUrl] },
    out: { json: true, log: () => undefined, warn: () => undefined, result: () => undefined },
    l1: {},
    l2: {},
  } as unknown as CliContext;
}

function runnerHandle(): SafeRunnerHandle {
  return {
    connectToExistingSafe: () => Promise.resolve(PUBLICATION_SAFE),
  } as unknown as SafeRunnerHandle;
}

describe('openPublicationRunner signup for a nested publication Safe', () => {
  it('signs as the author Safe with its SafeMessage, before the first userOp', async () => {
    const gateway = await stubGateway();
    const order: string[] = [];
    const createRunner = vi.fn(async () => {
      order.push('runner');
      return runnerHandle();
    });
    const seams: PublicationRunnerSeams = {
      createRunner,
      requestSupport: async (input: SupportSignupInput) => {
        order.push('signup');
        return requestSupport(input);
      },
      readNestedOwner: () => Promise.resolve(AUTHOR_SAFE),
    };

    try {
      const runner = await openPublicationRunner(
        context(gateway.url),
        PUBLICATION_SAFE,
        seams,
        'manifest set',
      );

      expect(order).toEqual(['signup', 'runner']);
      expect(runner).toBeDefined();
      expect(createRunner).toHaveBeenCalledWith(
        expect.objectContaining({ authToken: TOKEN }),
      );

      const body = gateway.received[0]?.body;
      expect(body, 'the gateway received no signup').toBeDefined();
      expect(body?.signer).toBe(AUTHOR_SAFE);
      expect(body?.safe).toBe(PUBLICATION_SAFE);

      const signupHash = hashTypedData({
        domain: { ...SIGNUP_DOMAIN, chainId: CHAIN_ID },
        types: SIGNUP_TYPES,
        primaryType: 'Signup',
        message: {
          safe: PUBLICATION_SAFE,
          issuedAt: BigInt(Number(body?.issuedAt)),
          nonce: body?.nonce as Hex,
        },
      });
      const safeMessage = safeMessageHash({
        chainId: CHAIN_ID,
        safe: AUTHOR_SAFE,
        message: signupHash,
      });
      expect(
        await recoverAddress({ hash: safeMessage, signature: body?.signature as Hex }),
      ).toBe(EOA);
    } finally {
      await gateway.close();
    }
  });

  it('still signs as the EOA when the publication Safe is owned by an EOA', async () => {
    const gateway = await stubGateway();
    const seams: PublicationRunnerSeams = {
      createRunner: async () => runnerHandle(),
      requestSupport,
      readNestedOwner: () => Promise.resolve(undefined),
    };

    try {
      await openPublicationRunner(context(gateway.url), PUBLICATION_SAFE, seams, 'accept');
      const body = gateway.received[0]?.body;
      expect(body?.signer).toBe(EOA);

      expect(
        await recoverTypedDataAddress({
          domain: { ...SIGNUP_DOMAIN, chainId: CHAIN_ID },
          types: SIGNUP_TYPES,
          primaryType: 'Signup',
          message: {
            safe: PUBLICATION_SAFE,
            issuedAt: BigInt(Number(body?.issuedAt)),
            nonce: body?.nonce as Hex,
          },
          signature: body?.signature as Hex,
        }),
      ).toBe(EOA);
    } finally {
      await gateway.close();
    }
  });

  it('stops with owner_read_failed when a deployed Safe’s owners cannot be read', async () => {
    const gateway = await stubGateway();
    const rpc = await jsonRpcStub((method) => {
      switch (method) {
        case 'eth_getCode':
          return '0x6080604052';
        case 'eth_chainId':
          return `0x${CHAIN_ID.toString(16)}`;
        case 'eth_call':
          throw new Error('rpc unavailable');
        default:
          throw new Error(`rpc stub: unexpected ${method}`);
      }
    });
    const requestSupportSpy = vi.fn(async () => ({ token: TOKEN }));
    const seams: PublicationRunnerSeams = {
      createRunner: async () => runnerHandle(),
      requestSupport: requestSupportSpy,
      readNestedOwner: defaultPublicationRunnerSeams.readNestedOwner,
    };

    try {
      let caught: unknown;
      try {
        await openPublicationRunner(
          context(gateway.url, rpc.url),
          PUBLICATION_SAFE,
          seams,
          'manifest set',
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(CliError);
      expect((caught as CliError).code).toBe('owner_read_failed');
      expect((caught as CliError).message).toContain(PUBLICATION_SAFE);
      expect((caught as CliError).message).toContain(rpc.url);
      expect(requestSupportSpy).not.toHaveBeenCalled();
      expect(gateway.received, 'a signup was sent for an unreadable Safe').toHaveLength(0);
    } finally {
      await Promise.all([gateway.close(), rpc.close()]);
    }
  });

  it('takes the EOA signup path when the publication Safe has no code yet', async () => {
    const gateway = await stubGateway();
    const rpc = await jsonRpcStub((method) => {
      switch (method) {
        case 'eth_getCode':
          return '0x';
        case 'eth_chainId':
          return `0x${CHAIN_ID.toString(16)}`;
        case 'eth_call':
          throw new Error('a counterfactual Safe has no owner list to read');
        default:
          throw new Error(`rpc stub: unexpected ${method}`);
      }
    });
    const seams: PublicationRunnerSeams = {
      createRunner: async () => runnerHandle(),
      requestSupport,
      readNestedOwner: defaultPublicationRunnerSeams.readNestedOwner,
    };

    try {
      await openPublicationRunner(context(gateway.url, rpc.url), PUBLICATION_SAFE, seams, 'accept');
      const body = gateway.received[0]?.body;
      expect(body?.signer).toBe(EOA);
    } finally {
      await Promise.all([gateway.close(), rpc.close()]);
    }
  });

  it('names the one contract owner that has code as signerSafe', async () => {
    const gateway = await stubGateway();
    const getOwnersData = encodeFunctionData({ abi: safeAbi, functionName: 'getOwners' });
    const ownersResult = encodeAbiParameters([{ type: 'address[]' }], [[AUTHOR_SAFE]]);
    const rpc = await jsonRpcStub((method, params) => {
      switch (method) {
        case 'eth_getCode':
          return '0x6080604052';
        case 'eth_call': {
          const call = (params as readonly { data?: string }[])[0];
          if (call?.data?.startsWith(getOwnersData)) return ownersResult;
          throw new Error('rpc stub: unexpected eth_call');
        }
        case 'eth_chainId':
          return `0x${CHAIN_ID.toString(16)}`;
        default:
          throw new Error(`rpc stub: unexpected ${method}`);
      }
    });
    const seams: PublicationRunnerSeams = {
      createRunner: async () => runnerHandle(),
      requestSupport,
      readNestedOwner: defaultPublicationRunnerSeams.readNestedOwner,
    };

    try {
      await openPublicationRunner(
        context(gateway.url, rpc.url),
        PUBLICATION_SAFE,
        seams,
        'manifest set',
      );
      const body = gateway.received[0]?.body;
      expect(String(body?.signer).toLowerCase()).toBe(AUTHOR_SAFE.toLowerCase());
    } finally {
      await Promise.all([gateway.close(), rpc.close()]);
    }
  });
});
