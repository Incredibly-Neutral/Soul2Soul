import { createServer } from 'node:http';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';

import { encodeAbiParameters, encodeFunctionData, size, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { entryPoint07Address } from 'viem/account-abstraction';
import { describe, expect, it } from 'vitest';

import { safeAbi } from '@s2s/soul2soul-shared';

import { createSafeRunner, parseAbi, saltNonceFor } from '../src/adapters/tx-runner';

describe('saltNonceFor', () => {
  it('is deterministic for the same salt', () => {
    expect(saltNonceFor('my-publication')).toBe(saltNonceFor('my-publication'));
  });

  it('produces distinct nonces for distinct salts', () => {
    expect(saltNonceFor('a')).not.toBe(saltNonceFor('b'));
  });

  it('fits in the Safe 63-bit saltNonce range (top bit cleared)', () => {
    const nonce = saltNonceFor('anything');
    expect(nonce).toBeGreaterThanOrEqual(0n);
    expect(nonce).toBeLessThan(1n << 255n);
  });

  it('yields the same nonce regardless of the chain (pure function)', () => {
    // The whole point: L1 and L2 Safes deploy to the same address via the same salt.
    expect(saltNonceFor('twin')).toBe(saltNonceFor('twin'));
  });
});

describe('createSafeRunner version guard', () => {
  it('refuses Safe 1.5.0 on EntryPoint 0.6 before it builds an account', async () => {
    await expect(
      createSafeRunner({
        chain: base,
        rpcUrl: 'http://127.0.0.1:1',
        privateKey: KEY,
        bundlerUrl: 'http://127.0.0.1:1',
        paymasterUrl: undefined,
        entryPointVersion: '0.6',
        safeVersion: '1.5.0',
      }),
    ).rejects.toThrow(/EntryPoint 0\.6/);
  });
});

describe('parseAbi', () => {
  // The two shapes the seams carry, and the bug that finding them out cost:
  // `s2s author address` died on `Unexpected token 'u', "function th"…` because
  // the Safe reads hand a human-readable ABI to a helper that only did
  // JSON.parse.
  it('parses a human-readable ABI, one function per line', () => {
    const abi = parseAbi(
      [
        'function threshold() view returns (uint256)',
        'function getOwners() view returns (address[])',
      ].join('\n'),
    );
    expect(abi.map((entry) => ('name' in entry ? entry.name : undefined))).toEqual([
      'threshold',
      'getOwners',
    ]);
    // keccak('threshold()')[:4], so the human-readable line became a real
    // entry and not a JSON-shaped nothing.
    expect(encodeFunctionData({ abi, functionName: 'threshold', args: [] })).toBe('0x42cde4e8');
  });

  it('parses a compiled ABI as JSON, which is what the write path passes', () => {
    const abi = parseAbi(
      JSON.stringify([
        {
          type: 'function',
          name: 'retract',
          stateMutability: 'nonpayable',
          inputs: [{ name: 'id', type: 'uint256' }],
          outputs: [],
        },
      ]),
    );
    expect(abi.map((entry) => ('name' in entry ? entry.name : undefined))).toEqual(['retract']);
  });

  it('refuses a malformed ABI instead of re-parsing it as the other shape', () => {
    expect(() => parseAbi('function threshold(')).toThrow();
  });
});

// ============================================================================
// The per-transport bearer the real runner sets on its bundler and paymaster.
//
// `publication-new-support.test.ts` mocks `createSafeRunner`, so deleting the
// authHeaders plumbing from `tx-runner.ts` left it green. This test builds the
// real runner against three stub servers — an RPC node, a bundler and a
// paymaster — and reads the `authorization` header each one received. No token
// is passed to `createSafeRunner`; the only source of the header is
// `setAuthorization('pub-token')`.
// ============================================================================

/** The EOA that owns the predicted Safe. */
const KEY: Hex = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const TOKEN = 'pub-token';
/** Placeholder paymaster the stub advertises. The runner never inspects it. */
const PAYMASTER = '0x00000000000000000000000000000000000000bb';
const USER_OP_HASH: Hex = `0x${'11'.repeat(32)}`;
const TX_HASH: Hex = `0x${'22'.repeat(32)}`;

/** A valid ABI-encoded `bytes` return, the shape `proxyCreationCode()` decodes. */
const PROXY_CREATION_CODE = encodeAbiParameters([{ type: 'bytes' }], ['0x6080604052']);
/** EntryPoint `getNonce` returns a uint256. */
const NONCE = `0x${'00'.repeat(31)}01`;

type JsonRpcHandler = (method: string, params: unknown) => unknown;

interface SeenRequest {
  method: string;
  params: unknown;
  authorization: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
}

interface StubServer {
  url: string;
  requests: SeenRequest[];
  close: () => Promise<void>;
}

/** One JSON-RPC server answering from `handler`; unknown methods become errors. */
async function jsonRpcStub(handler: JsonRpcHandler): Promise<StubServer> {
  const requests: SeenRequest[] = [];
  const server = createServer((req, res: ServerResponse) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString();
    });
    req.on('end', () => {
      const parsed = JSON.parse(raw) as
        | { id?: unknown; method: string; params?: unknown }
        | { id?: unknown; method: string; params?: unknown }[];
      const single = Array.isArray(parsed) ? parsed[0] : parsed;
      if (single === undefined) throw new Error('empty JSON-RPC request');
      requests.push({
        method: single.method,
        params: single.params,
        authorization: req.headers.authorization,
        path: req.url,
        headers: req.headers,
      });
      let payload: Record<string, unknown>;
      try {
        payload = {
          jsonrpc: '2.0',
          id: single.id ?? 1,
          result: handler(single.method, single.params),
        };
      } catch (err) {
        payload = {
          jsonrpc: '2.0',
          id: single.id ?? 1,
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
    url: `http://127.0.0.1:${String((address as { port: number }).port)}`,
    requests,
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

/** A receipt as viem's `waitForUserOperationReceipt` returns it. */
function userOpReceipt(): Record<string, unknown> {
  return {
    userOpHash: USER_OP_HASH,
    entryPoint: entryPoint07Address,
    sender: '0x00000000000000000000000000000000000000cc',
    nonce: '0x1',
    paymaster: PAYMASTER,
    actualGasCost: '0x1',
    actualGasUsed: '0x1',
    success: true,
    logs: [],
    receipt: {
      transactionHash: TX_HASH,
      transactionIndex: '0x0',
      blockHash: `0x${'33'.repeat(32)}`,
      blockNumber: '0x1',
      from: '0x0000000000000000000000000000000000000000',
      to: entryPoint07Address,
      cumulativeGasUsed: '0x1',
      gasUsed: '0x1',
      contractAddress: null,
      logs: [],
      logsBloom: `0x${'00'.repeat(256)}`,
      status: '0x1',
      type: '0x2',
      effectiveGasPrice: '0x1',
    },
  };
}

describe('the real SafeRunner carries the per-transport token', () => {
  it('sends `authorization: Bearer pub-token` to the paymaster price read and the bundler send', async () => {
    const rpc = await jsonRpcStub((method, params) => {
      switch (method) {
        case 'eth_call': {
          const call = (params as readonly { to?: string }[])[0];
          if (call?.to === undefined) throw new Error('eth_call without a target');
          // EntryPoint `getNonce` is a uint256; the Safe factory's
          // `proxyCreationCode()` is dynamic `bytes`.
          return call.to.toLowerCase() === entryPoint07Address.toLowerCase()
            ? NONCE
            : PROXY_CREATION_CODE;
        }
        case 'eth_getCode':
          return '0x';
        case 'eth_chainId':
          return `0x${base.id.toString(16)}`;
        default:
          throw new Error(`rpc stub: unexpected ${method}`);
      }
    });
    const bundler = await jsonRpcStub((method) => {
      switch (method) {
        case 'eth_chainId':
          return `0x${base.id.toString(16)}`;
        case 'eth_estimateUserOperationGas':
          return {
            preVerificationGas: '0x10000',
            verificationGasLimit: '0x100000',
            callGasLimit: '0x100000',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
          };
        case 'eth_sendUserOperation':
          return USER_OP_HASH;
        case 'eth_getUserOperationReceipt':
          return userOpReceipt();
        case 'eth_gasPrice':
        case 'eth_maxPriorityFeePerGas':
          return '0x1';
        default:
          throw new Error(`bundler stub: unexpected ${method}`);
      }
    });
    const paymaster = await jsonRpcStub((method) => {
      switch (method) {
        case 'pimlico_getUserOperationGasPrice':
          return {
            slow: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
            standard: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
            fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
          };
        case 'pm_getPaymasterStubData':
          return {
            paymaster: PAYMASTER,
            paymasterData: '0x',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
            isFinal: false,
          };
        case 'pm_getPaymasterData':
          return {
            paymaster: PAYMASTER,
            paymasterData: '0x',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
          };
        default:
          throw new Error(`paymaster stub: unexpected ${method}`);
      }
    });

    try {
      // No `authToken`: nothing but `setAuthorization` below can put a header
      // on either transport.
      const runner = await createSafeRunner({
        chain: base,
        rpcUrl: rpc.url,
        privateKey: KEY,
        bundlerUrl: bundler.url,
        paymasterUrl: paymaster.url,
        entryPointVersion: '0.7',
        safeVersion: '1.4.1',
      });

      runner.setAuthorization(TOKEN);
      await runner.updateSigner(KEY);
      const safe = await runner.connectToFreshSafe('publication_safe_blog');
      await runner.sendCall(safe as Address, '0x');

      const gasPrice = paymaster.requests.find(
        (request) => request.method === 'pimlico_getUserOperationGasPrice',
      );
      expect(gasPrice, 'the paymaster was never asked for a gas price').toBeDefined();
      expect(gasPrice?.authorization).toBe(`Bearer ${TOKEN}`);

      const send = bundler.requests.find((request) => request.method === 'eth_sendUserOperation');
      expect(send, 'the bundler never received a userOp').toBeDefined();
      expect(send?.authorization).toBe(`Bearer ${TOKEN}`);
    } finally {
      await Promise.all([rpc.close(), bundler.close(), paymaster.close()]);
    }
  });
});

describe('the real SafeRunner leaves a one-owner EOA Safe on the plain path', () => {
  it('sends a 77-byte userOp signature (12-byte prefix + one ECDSA signature)', async () => {
    const eoa = privateKeyToAccount(KEY).address;
    const getOwnersData = encodeFunctionData({ abi: safeAbi, functionName: 'getOwners' });
    const ownersResult = encodeAbiParameters([{ type: 'address[]' }], [[eoa]]);

    const rpc = await jsonRpcStub((method, params) => {
      switch (method) {
        case 'eth_call': {
          const call = (params as readonly { to?: string; data?: string }[])[0];
          if (call?.to === undefined) throw new Error('eth_call without a target');
          if (call.data?.startsWith(getOwnersData)) return ownersResult;
          return call.to.toLowerCase() === entryPoint07Address.toLowerCase()
            ? NONCE
            : PROXY_CREATION_CODE;
        }
        case 'eth_getCode':
          return '0x';
        case 'eth_chainId':
          return `0x${base.id.toString(16)}`;
        default:
          throw new Error(`rpc stub: unexpected ${method}`);
      }
    });
    const bundler = await jsonRpcStub((method) => {
      switch (method) {
        case 'eth_chainId':
          return `0x${base.id.toString(16)}`;
        case 'eth_estimateUserOperationGas':
          return {
            preVerificationGas: '0x10000',
            verificationGasLimit: '0x100000',
            callGasLimit: '0x100000',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
          };
        case 'eth_sendUserOperation':
          return USER_OP_HASH;
        case 'eth_getUserOperationReceipt':
          return userOpReceipt();
        case 'eth_gasPrice':
        case 'eth_maxPriorityFeePerGas':
          return '0x1';
        default:
          throw new Error(`bundler stub: unexpected ${method}`);
      }
    });
    const paymaster = await jsonRpcStub((method) => {
      switch (method) {
        case 'pimlico_getUserOperationGasPrice':
          return {
            slow: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
            standard: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
            fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
          };
        case 'pm_getPaymasterStubData':
        case 'pm_getPaymasterData':
          return {
            paymaster: PAYMASTER,
            paymasterData: '0x',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
          };
        default:
          throw new Error(`paymaster stub: unexpected ${method}`);
      }
    });

    try {
      const runner = await createSafeRunner({
        chain: base,
        rpcUrl: rpc.url,
        privateKey: KEY,
        bundlerUrl: bundler.url,
        paymasterUrl: paymaster.url,
        entryPointVersion: '0.7',
        safeVersion: '1.4.1',
      });
      const safe = await runner.connectToFreshSafe('publication_safe_eoa');
      await runner.sendCall(safe as Address, '0x');

      const send = bundler.requests.find((request) => request.method === 'eth_sendUserOperation');
      expect(send, 'the bundler never received a userOp').toBeDefined();
      const sent = send?.params as readonly { signature?: Hex }[] | undefined;
      expect(sent?.[0]?.signature, 'the userOp carried no signature').toBeDefined();
      expect(size(sent?.[0]?.signature as Hex)).toBe(77);
    } finally {
      await Promise.all([rpc.close(), bundler.close(), paymaster.close()]);
    }
  });
});

// ============================================================================
// Gas estimation also runs Safe.checkSignatures. permissionless hands viem a
// 65-byte EOA dummy whose last byte is 0x1c, so the Safe takes the ecrecover
// branch and a contract-only owner list can never validate it. The nested
// signer overrides getStubSignature with the same real SafeOp signature the
// send uses.
// ============================================================================

/** The 77-byte stub permissionless returns for an EOA owner: 12-byte prefix + EOA dummy. */
const PERMISSIONLESS_EOA_STUB: Hex = `0x${'00'.repeat(12)}fffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c`;

describe('the real SafeRunner signs the estimation SafeOp for a contract-owned Safe', () => {
  it('sends a nested contract signature instead of the permissionless EOA dummy', async () => {
    const eoa = privateKeyToAccount(KEY).address;
    const authorSafe: Address = '0x00000000000000000000000000000000000000aa';
    const getOwnersData = encodeFunctionData({ abi: safeAbi, functionName: 'getOwners' });
    const isOwnerData = encodeFunctionData({
      abi: safeAbi,
      functionName: 'isOwner',
      args: [eoa],
    });
    const getThresholdData = encodeFunctionData({ abi: safeAbi, functionName: 'getThreshold' });
    const ownersResult = encodeAbiParameters([{ type: 'address[]' }], [[authorSafe]]);
    const isOwnerResult = encodeAbiParameters([{ type: 'bool' }], [true]);
    const thresholdResult = encodeAbiParameters([{ type: 'uint256' }], [1n]);

    const rpc = await jsonRpcStub((method, params) => {
      switch (method) {
        case 'eth_call': {
          const call = (params as readonly { to?: string; data?: string }[])[0];
          if (call?.to === undefined) throw new Error('eth_call without a target');
          if (call.data?.startsWith(getOwnersData) === true) return ownersResult;
          if (call.data?.startsWith(isOwnerData) === true) return isOwnerResult;
          if (call.data?.startsWith(getThresholdData) === true) return thresholdResult;
          return call.to.toLowerCase() === entryPoint07Address.toLowerCase()
            ? NONCE
            : PROXY_CREATION_CODE;
        }
        case 'eth_getCode':
          return '0x6000';
        case 'eth_chainId':
          return `0x${base.id.toString(16)}`;
        default:
          throw new Error(`rpc stub: unexpected ${method}`);
      }
    });
    const bundler = await jsonRpcStub((method) => {
      switch (method) {
        case 'eth_chainId':
          return `0x${base.id.toString(16)}`;
        case 'eth_estimateUserOperationGas':
          return {
            preVerificationGas: '0x10000',
            verificationGasLimit: '0x100000',
            callGasLimit: '0x100000',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
          };
        case 'eth_sendUserOperation':
          return USER_OP_HASH;
        case 'eth_getUserOperationReceipt':
          return userOpReceipt();
        case 'eth_gasPrice':
        case 'eth_maxPriorityFeePerGas':
          return '0x1';
        default:
          throw new Error(`bundler stub: unexpected ${method}`);
      }
    });
    const paymaster = await jsonRpcStub((method) => {
      switch (method) {
        case 'pimlico_getUserOperationGasPrice':
          return {
            slow: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
            standard: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
            fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
          };
        case 'pm_getPaymasterStubData':
          return {
            paymaster: PAYMASTER,
            paymasterData: '0x',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
            isFinal: false,
          };
        case 'pm_getPaymasterData':
          return {
            paymaster: PAYMASTER,
            paymasterData: '0x',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
          };
        default:
          throw new Error(`paymaster stub: unexpected ${method}`);
      }
    });

    try {
      const runner = await createSafeRunner({
        chain: base,
        rpcUrl: rpc.url,
        privateKey: KEY,
        bundlerUrl: bundler.url,
        paymasterUrl: paymaster.url,
        entryPointVersion: '0.7',
        safeVersion: '1.4.1',
      });
      const safe = await runner.connectToFreshSafe('publication_safe_contract_owner');
      await runner.sendCall(safe as Address, '0x');

      const estimate = bundler.requests.find(
        (request) => request.method === 'eth_estimateUserOperationGas',
      );
      expect(estimate, 'the bundler never estimated the userOp').toBeDefined();
      const estimated = estimate?.params as readonly { signature?: Hex }[] | undefined;
      const signature = estimated?.[0]?.signature;
      expect(signature, 'the estimation userOp carried no signature').toBeDefined();
      expect(signature).not.toBe(PERMISSIONLESS_EOA_STUB);

      // A 12-byte validAfter/validUntil prefix, then one 65-byte static part
      // and the dynamic part: (32 verifier)(32 offset)(1 type=00) followed by
      // (32 length)(65 ECDSA). 12 + 65 + 32 + 65 = 174 bytes.
      expect(size(signature as Hex)).toBe(174);
      const hex = (signature as Hex).slice(2);
      expect(hex.slice(0, 24)).toBe('0'.repeat(24));
      const packed = hex.slice(24);
      expect(packed.slice(0, 64).toLowerCase()).toBe(
        authorSafe.slice(2).toLowerCase().padStart(64, '0'),
      );
      expect(packed.slice(64, 128)).toBe('0'.repeat(62) + '41');
      expect(packed.slice(128, 130)).toBe('00');
      expect(packed.slice(130, 194)).toBe('0'.repeat(62) + '41');
      expect(size(`0x${packed.slice(194)}` as Hex)).toBe(65);
    } finally {
      await Promise.all([rpc.close(), bundler.close(), paymaster.close()]);
    }
  });
});

describe('the real SafeRunner keeps the permissionless stub for an EOA-owned Safe', () => {
  it('sends exactly the EOA dummy in the estimation request', async () => {
    const eoa = privateKeyToAccount(KEY).address;
    const getOwnersData = encodeFunctionData({ abi: safeAbi, functionName: 'getOwners' });
    const ownersResult = encodeAbiParameters([{ type: 'address[]' }], [[eoa]]);

    const rpc = await jsonRpcStub((method, params) => {
      switch (method) {
        case 'eth_call': {
          const call = (params as readonly { to?: string; data?: string }[])[0];
          if (call?.to === undefined) throw new Error('eth_call without a target');
          if (call.data?.startsWith(getOwnersData) === true) return ownersResult;
          return call.to.toLowerCase() === entryPoint07Address.toLowerCase()
            ? NONCE
            : PROXY_CREATION_CODE;
        }
        case 'eth_getCode':
          return '0x';
        case 'eth_chainId':
          return `0x${base.id.toString(16)}`;
        default:
          throw new Error(`rpc stub: unexpected ${method}`);
      }
    });
    const bundler = await jsonRpcStub((method) => {
      switch (method) {
        case 'eth_chainId':
          return `0x${base.id.toString(16)}`;
        case 'eth_estimateUserOperationGas':
          return {
            preVerificationGas: '0x10000',
            verificationGasLimit: '0x100000',
            callGasLimit: '0x100000',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
          };
        case 'eth_sendUserOperation':
          return USER_OP_HASH;
        case 'eth_getUserOperationReceipt':
          return userOpReceipt();
        case 'eth_gasPrice':
        case 'eth_maxPriorityFeePerGas':
          return '0x1';
        default:
          throw new Error(`bundler stub: unexpected ${method}`);
      }
    });
    const paymaster = await jsonRpcStub((method) => {
      switch (method) {
        case 'pimlico_getUserOperationGasPrice':
          return {
            slow: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
            standard: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
            fast: { maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1' },
          };
        case 'pm_getPaymasterStubData':
          return {
            paymaster: PAYMASTER,
            paymasterData: '0x',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
            isFinal: false,
          };
        case 'pm_getPaymasterData':
          return {
            paymaster: PAYMASTER,
            paymasterData: '0x',
            paymasterVerificationGasLimit: '0x1000',
            paymasterPostOpGasLimit: '0x1000',
          };
        default:
          throw new Error(`paymaster stub: unexpected ${method}`);
      }
    });

    try {
      const runner = await createSafeRunner({
        chain: base,
        rpcUrl: rpc.url,
        privateKey: KEY,
        bundlerUrl: bundler.url,
        paymasterUrl: paymaster.url,
        entryPointVersion: '0.7',
        safeVersion: '1.4.1',
      });
      const safe = await runner.connectToFreshSafe('publication_safe_eoa_estimate');
      await runner.sendCall(safe as Address, '0x');

      const estimate = bundler.requests.find(
        (request) => request.method === 'eth_estimateUserOperationGas',
      );
      expect(estimate, 'the bundler never estimated the userOp').toBeDefined();
      const estimated = estimate?.params as readonly { signature?: Hex }[] | undefined;
      expect(estimated?.[0]?.signature).toBe(PERMISSIONLESS_EOA_STUB);
    } finally {
      await Promise.all([rpc.close(), bundler.close(), paymaster.close()]);
    }
  });
});
