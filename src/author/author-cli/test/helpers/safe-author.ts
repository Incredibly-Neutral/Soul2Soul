// ============================================================================
// A real Safe-author signer for tests: a fixed key, a fake chain.
//
// The bytes are the ones a live CLI would produce — packed 65-byte eth_sign
// signatures over the SafeMessage hash, `v` flagged by Safe's +4 — so a test
// can prove them with `verifySafeSignature` instead of asserting non-emptiness.
// The chain reads (`getOwners`/`getThreshold`) are the only fake.
// ============================================================================

import { hashMessage, recoverAddress, type Hex, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  safeMessageHash,
  verifySafeSignature,
  type SignatureValueRead,
} from '@s2s/soul2soul-shared';

import { SafeAuthorSigner, type SafeAuthorRead } from '../../src/adapters/safe-author-signer';

/**
 * A well-known throwaway key (Hardhat account #1); never funded, never used off
 * this machine.
 */
export const SAFE_TEST_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
export const SAFE_TEST_OWNER = privateKeyToAccount(SAFE_TEST_KEY).address;

/** The Base chain id the test Safe answers on. */
export const SAFE_TEST_CHAIN_ID = 8453;

export interface FakeSafeSignerOptions {
  owners?: `0x${string}`[];
  threshold?: number;
  chainId?: number;
}

/** Wrap a `(target, abi, fn, args)` reader as the client shape the adapter takes. */
function asClient(read: SignatureValueRead): SafeAuthorRead {
  return {
    readContract: (call: { address: string; functionName: string; args?: readonly unknown[] }) =>
      read(call.address, [], call.functionName, call.args as unknown[]),
  } as unknown as SafeAuthorRead;
}

/**
 * A `SafeAuthorSigner` whose owners and threshold are supplied, and whose key
 * is `SAFE_TEST_KEY`. Default: that key is the only owner, threshold 1.
 */
export function fakeSafeAuthorSigner(
  safe: string,
  opts: FakeSafeSignerOptions = {},
): SafeAuthorSigner {
  const owners: Address[] = opts.owners ?? [SAFE_TEST_OWNER];
  const threshold = opts.threshold ?? 1;
  return new SafeAuthorSigner({
    account: privateKeyToAccount(SAFE_TEST_KEY),
    safe: safe as Address,
    chainId: opts.chainId ?? SAFE_TEST_CHAIN_ID,
    read: asClient((_target, _abi, functionName) =>
      Promise.resolve(functionName === 'getOwners' ? owners : BigInt(threshold)),
    ),
  });
}

/**
 * The `isValidSignature` side of ERC-1271, checked locally: recover each packed
 * owner signature over the SafeMessage hash and accept only owners of `safe`.
 * This is the read `verifySafeSignature` normally makes on chain.
 */
export function safeVerifierRead(args: {
  safe: string;
  owners: string[];
  chainId?: number;
}): SignatureValueRead {
  const chainId = args.chainId ?? SAFE_TEST_CHAIN_ID;
  const owners = new Set(args.owners.map((owner) => owner.toLowerCase()));
  return async (_target, _abi, functionName, callArgs) => {
    if (functionName === 'getOwners') return [...owners];
    if (functionName === 'getThreshold') return 1n;
    const [digest, signature] = callArgs as [string, string];
    const messageHash = safeMessageHash({ chainId, safe: args.safe, digest });
    const hex = signature.slice(2);
    for (let offset = 0; offset < hex.length; offset += 130) {
      const entry = hex.slice(offset, offset + 130);
      const raw = Number.parseInt(entry.slice(128), 16);
      const v = raw > 30 ? raw - 4 : raw;
      const recoverable = `0x${entry.slice(0, 128)}${v.toString(16).padStart(2, '0')}` as Hex;
      const signer = await recoverAddress({
        hash: hashMessage({ raw: messageHash as Hex }),
        signature: recoverable,
      });
      if (!owners.has(signer.toLowerCase())) return '0xffffffff';
    }
    return '0x1626ba7e';
  };
}

/** Verify one Safe signature over `digest` against `safe`'s owner list. */
export function verifySafeTestSignature(input: {
  safe: string;
  owners: string[];
  digest: string;
  signature: string;
  chainId?: number;
}): Promise<boolean> {
  const chainId = input.chainId ?? SAFE_TEST_CHAIN_ID;
  return verifySafeSignature({
    read: safeVerifierRead({ safe: input.safe, owners: input.owners, chainId }),
    chainId,
    safe: input.safe,
    digest: input.digest,
    signature: input.signature,
  });
}
