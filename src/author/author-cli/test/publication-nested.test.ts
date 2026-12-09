// ============================================================================
// The publication signup when the publication Safe's only owner is the author
// Safe: `signer` must be that Safe, and the signature must be the SafeMessage
// its EOA owner signs. Nothing here opens a socket except the stub gateway.
// ============================================================================

import { createServer } from 'node:http';

import {
  hashTypedData,
  recoverAddress,
  recoverTypedDataAddress,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it, vi } from 'vitest';

import type { SafeRunnerHandle } from '../src/adapters/tx-runner';
import type { CliContext } from '../src/core/context';
import { openPublicationRunner, type PublicationRunnerSeams } from '../src/core/publication-runner';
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

function context(origin: string): CliContext {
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
    rpcs: { L1: [RPC], L2: [RPC] },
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
});
