// ============================================================================
// The author proof is the Safe's: bytes that pass ERC-1271, not an EOA recovery.
// ============================================================================

import { describe, expect, it } from 'vitest';
import { hashMessage, recoverAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { safeMessageHash, verifySafeSignature } from '@s2s/soul2soul-shared';

import { SAFE_AUTH_MESSAGE, SafeAuthorSigner } from '../src/adapters/safe-author-signer';
import {
  SAFE_TEST_CHAIN_ID,
  SAFE_TEST_KEY,
  SAFE_TEST_OWNER,
  fakeSafeAuthorSigner,
  safeVerifierRead,
  verifySafeTestSignature,
} from './helpers/safe-author';

const SAFE = ('0x' + 'ab'.repeat(20)) as `0x${string}`;
const DIGEST = ('0x' + '11'.repeat(32)) as `0x${string}`;
const STRANGER = ('0x' + 'cd'.repeat(20)) as `0x${string}`;

/**
 * A publication Safe whose only owner is an author Safe, and a key that owns
 * that author Safe. The two reads answer per address, which is the only fake.
 */
function nestedSafeAuthorSigner(
  outer: `0x${string}`,
  inner: `0x${string}`,
  opts: { innerOwners?: `0x${string}`[]; outerThreshold?: number; innerThreshold?: number } = {},
): SafeAuthorSigner {
  const innerOwners = opts.innerOwners ?? [SAFE_TEST_OWNER];
  return new SafeAuthorSigner({
    account: privateKeyToAccount(SAFE_TEST_KEY),
    safe: outer,
    nestedOwner: inner,
    chainId: SAFE_TEST_CHAIN_ID,
    read: {
      readContract: (call: { address: string; functionName: string }) => {
        const nested = call.address.toLowerCase() === inner.toLowerCase();
        if (call.functionName === 'getOwners') {
          return Promise.resolve(nested ? innerOwners : [inner]);
        }
        return Promise.resolve(
          nested ? BigInt(opts.innerThreshold ?? 1) : BigInt(opts.outerThreshold ?? 1),
        );
      },
    } as never,
  });
}

describe('SafeAuthorSigner', () => {
  it('signs an object digest as the Safe, and ERC-1271 verifies it', async () => {
    const signer = fakeSafeAuthorSigner(SAFE);
    expect(signer.safe).toBe(SAFE);

    const signature = await signer.sign(DIGEST);

    await expect(
      verifySafeTestSignature({
        safe: SAFE,
        owners: [SAFE_TEST_OWNER],
        digest: DIGEST,
        signature,
      }),
    ).resolves.toBe(true);
  });

  it('signs auth over hashMessage(`lit actions auth`)', async () => {
    const signer = fakeSafeAuthorSigner(SAFE);

    const signature = await signer.signAuth();

    await expect(
      verifySafeTestSignature({
        safe: SAFE,
        owners: [SAFE_TEST_OWNER],
        digest: hashMessage(SAFE_AUTH_MESSAGE),
        signature,
      }),
    ).resolves.toBe(true);
  });

  it('is refused by ERC-1271 when another key signed', async () => {
    const signer = fakeSafeAuthorSigner(SAFE);

    const signature = await signer.sign(DIGEST);

    await expect(
      verifySafeTestSignature({
        safe: SAFE,
        owners: [STRANGER],
        digest: DIGEST,
        signature,
      }),
    ).resolves.toBe(false);
  });

  it('refuses to sign when the key is not an owner', async () => {
    const signer = fakeSafeAuthorSigner(SAFE, { owners: [STRANGER] });

    await expect(signer.assertCanSign()).rejects.toMatchObject({
      code: 'safe_not_owner',
    });
  });

  it('refuses to sign when the Safe needs more than one signature, naming the threshold', async () => {
    const signer = fakeSafeAuthorSigner(SAFE, { threshold: 2 });

    await expect(signer.assertCanSign()).rejects.toMatchObject({
      code: 'safe_threshold',
    });
    await expect(signer.assertCanSign()).rejects.toThrow(/requires 2 signatures/);
  });

  it('asks the Safe isValidSignature over the message hash, not the digest', async () => {
    const calls: unknown[] = [];
    const read = safeVerifierRead({ safe: SAFE, owners: [SAFE_TEST_OWNER] });
    const wrapped = (target: string, abi: string[], fn: string, args: unknown[]) => {
      calls.push([fn, args]);
      return read(target, abi, fn, args as never);
    };
    const signer = fakeSafeAuthorSigner(SAFE);
    const signature = await signer.signAuth();

    await verifySafeSignature({
      read: wrapped,
      chainId: 8453,
      safe: SAFE,
      digest: hashMessage(SAFE_AUTH_MESSAGE),
      signature,
    });

    expect(calls).toEqual([
      ['isValidSignature', [hashMessage(SAFE_AUTH_MESSAGE) as Hex, signature]],
    ]);
  });

  it('signs as a publication Safe nested through the author Safe that owns it', async () => {
    const publicationSafe = ('0x' + 'ef'.repeat(20)) as `0x${string}`;
    const authorSafe = ('0x' + 'cd'.repeat(20)) as `0x${string}`;
    const signer = nestedSafeAuthorSigner(publicationSafe, authorSafe);

    const signature = await signer.sign(DIGEST) as Hex;

    // The outer Safe is asked `isValidSignature(m1, blob)` and hands the blob's
    // payload to its owner. That owner rebuilds its own SafeMessage over m1,
    // which is what the key signed.
    const blob = signature.slice(2);
    expect(`0x${blob.slice(24, 64)}`).toBe(authorSafe);
    const m1 = safeMessageHash({ chainId: SAFE_TEST_CHAIN_ID, safe: publicationSafe, digest: DIGEST });
    const m2 = safeMessageHash({ chainId: SAFE_TEST_CHAIN_ID, safe: authorSafe, digest: m1 });
    const payload = `0x${blob.slice(194)}`;
    const v = Number.parseInt(payload.slice(128), 16) - 4;
    const recovered = await recoverAddress({
      hash: hashMessage({ raw: m2 as Hex }),
      signature: `0x${payload.slice(2, 128)}${v.toString(16).padStart(2, '0')}` as Hex,
    });
    expect(recovered).toBe(SAFE_TEST_OWNER);
  });

  it('refuses a nested proof when the key does not own the owner Safe', async () => {
    const publicationSafe = ('0x' + 'ef'.repeat(20)) as `0x${string}`;
    const authorSafe = ('0x' + 'df'.repeat(20)) as `0x${string}`;
    const signer = nestedSafeAuthorSigner(publicationSafe, authorSafe, {
      innerOwners: [STRANGER],
    });

    await expect(signer.assertCanSign()).rejects.toMatchObject({ code: 'safe_not_owner' });
  });

  it('refuses a nested proof when the outer Safe asks for more than one signature', async () => {
    const publicationSafe = ('0x' + 'ef'.repeat(20)) as `0x${string}`;
    const authorSafe = ('0x' + 'cd'.repeat(20)) as `0x${string}`;
    const signer = nestedSafeAuthorSigner(publicationSafe, authorSafe, { outerThreshold: 2 });

    await expect(signer.assertCanSign()).rejects.toMatchObject({ code: 'safe_threshold' });
  });
});
