// ============================================================================
// The author proof is the Safe's: bytes that pass ERC-1271, not an EOA recovery.
// ============================================================================

import { describe, expect, it } from 'vitest';
import { hashMessage, type Hex } from 'viem';

import { verifySafeSignature } from '@s2s/soul2soul-shared';

import { SAFE_AUTH_MESSAGE } from '../src/adapters/safe-author-signer';
import {
  SAFE_TEST_OWNER,
  fakeSafeAuthorSigner,
  safeVerifierRead,
  verifySafeTestSignature,
} from './helpers/safe-author';

const SAFE = ('0x' + 'ab'.repeat(20)) as `0x${string}`;
const DIGEST = ('0x' + '11'.repeat(32)) as `0x${string}`;
const STRANGER = ('0x' + 'cd'.repeat(20)) as `0x${string}`;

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
});
