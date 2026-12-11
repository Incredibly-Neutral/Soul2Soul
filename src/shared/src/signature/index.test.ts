/**
 * ERC-1271 Safe signatures.
 *
 * The hash is pinned twice: against viem's own `hashTypedData` (the primitive
 * under test is a thin call to it) and against a fixed vector captured by
 * construction, so a silent change to the domain or struct shows up as a
 * changed constant. The packed signature is checked by recovering each owner
 * over the eth_sign hash of the SafeMessage.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { utils, Wallet } from 'ethers';
import { hashTypedData } from 'viem';

import {
  IS_VALID_SIGNATURE_ABI,
  SAFE_1271_MAGIC,
  safeMessageHash,
  signSafeMessage,
  verifySafeSignature,
  type SignatureValueRead,
} from './index';
import {
  buildSignedContentItem,
  noOpEncrypt,
  type TypedDataSigner,
} from '../manuscript/identity/sign-content';
import { verifyAuthorship } from '../manuscript/identity/verify-content';
import type { S2SContentBody } from '../manuscript/types';

const CHAIN_ID = 8453;
const SAFE: `0x${string}` = '0x1111111111111111111111111111111111111111';
const DIGEST: `0x${string}` = `0x${'ab'.repeat(32)}`;

beforeAll(() => {
  (globalThis as { ethers?: unknown }).ethers = { utils };
});

/** The hash ethers/viem eth_sign produces from the SafeMessage hash. */
function ethSignHash(hash: string): string {
  return utils.hashMessage(utils.arrayify(hash));
}

/** Undo Safe's +4 so ethers can recover the owner. */
function stripSafeV(signature: string): string {
  const hex = signature.replace(/^0x/, '');
  const v = Number.parseInt(hex.slice(-2), 16);
  return `0x${hex.slice(0, -2)}${(v - 4).toString(16).padStart(2, '0')}`;
}

function ownerOf(key: string): { wallet: Wallet; sign: (hash: string) => Promise<string> } {
  const wallet = new Wallet(key);
  return {
    wallet,
    sign: (hash) => wallet.signMessage(utils.arrayify(hash)),
  };
}

describe('safeMessageHash', () => {
  it('is viem hashTypedData over the SafeMessage struct in the Safe domain', () => {
    expect(safeMessageHash({ chainId: CHAIN_ID, safe: SAFE, digest: DIGEST })).toBe(
      hashTypedData({
        domain: { chainId: CHAIN_ID, verifyingContract: SAFE },
        types: { SafeMessage: [{ name: 'message', type: 'bytes' }] },
        primaryType: 'SafeMessage',
        message: { message: DIGEST },
      }),
    );
  });

  it('matches the fixed vector captured by construction', () => {
    expect(safeMessageHash({ chainId: CHAIN_ID, safe: SAFE, digest: DIGEST })).toBe(
      '0x03ce4ecd853375c47e3707e5c1231de2c9712473a8f7b06b972f281ff955fe7a',
    );
  });
});

describe('signSafeMessage', () => {
  it('packs one owner and the signature recovers to it', async () => {
    const owner = ownerOf(`0x${'11'.repeat(32)}`);
    const hash = safeMessageHash({ chainId: CHAIN_ID, safe: SAFE, digest: DIGEST });

    const packed = await signSafeMessage({
      owners: [{ address: owner.wallet.address, sign: owner.sign }],
      chainId: CHAIN_ID,
      safe: SAFE,
      digest: DIGEST,
      threshold: 1,
    });

    expect(packed).toHaveLength(2 + 130);
    expect(Number.parseInt(packed.slice(-2), 16)).toBeGreaterThanOrEqual(31);
    expect(utils.recoverAddress(ethSignHash(hash), stripSafeV(packed))).toBe(owner.wallet.address);
  });

  it('packs owners in ascending address order, each with v + 4', async () => {
    const a = ownerOf(`0x${'22'.repeat(32)}`);
    const b = ownerOf(`0x${'33'.repeat(32)}`);
    const sorted = [a.wallet.address, b.wallet.address].sort((x, y) =>
      x.toLowerCase().localeCompare(y.toLowerCase()),
    );

    // Hand them over in the wrong order: the packing sorts.
    const packed = await signSafeMessage({
      owners: [
        { address: b.wallet.address, sign: b.sign },
        { address: a.wallet.address, sign: a.sign },
      ],
      chainId: CHAIN_ID,
      safe: SAFE,
      digest: DIGEST,
      threshold: 2,
    });

    const hash = safeMessageHash({ chainId: CHAIN_ID, safe: SAFE, digest: DIGEST });
    const chunks = packed.slice(2).match(/.{130}/g) ?? [];
    expect(chunks).toHaveLength(2);
    expect(chunks.map((chunk) => utils.recoverAddress(ethSignHash(hash), stripSafeV(chunk)))).toEqual(
      sorted,
    );
    for (const chunk of chunks) {
      expect(Number.parseInt(chunk.slice(-2), 16)).toBeGreaterThanOrEqual(31);
    }
  });

  it('throws when there are fewer owners than the threshold', async () => {
    const owner = ownerOf(`0x${'44'.repeat(32)}`);
    await expect(
      signSafeMessage({
        owners: [{ address: owner.wallet.address, sign: owner.sign }],
        chainId: CHAIN_ID,
        safe: SAFE,
        digest: DIGEST,
        threshold: 2,
      }),
    ).rejects.toThrow(/threshold/i);
  });
});

describe('verifySafeSignature', () => {
  function reader(answer: unknown): SignatureValueRead {
    return async () => answer;
  }

  it('accepts the magic value in any encoding', async () => {
    expect(
      await verifySafeSignature({
        read: reader(SAFE_1271_MAGIC),
        chainId: CHAIN_ID,
        safe: SAFE,
        digest: DIGEST,
        signature: '0x',
      }),
    ).toBe(true);
    expect(
      await verifySafeSignature({
        read: reader('0x1626BA7E'),
        chainId: CHAIN_ID,
        safe: SAFE,
        digest: DIGEST,
        signature: '0x',
      }),
    ).toBe(true);
    expect(
      await verifySafeSignature({
        read: reader(`${SAFE_1271_MAGIC}${'0'.repeat(56)}`),
        chainId: CHAIN_ID,
        safe: SAFE,
        digest: DIGEST,
        signature: '0x',
      }),
    ).toBe(true);
    expect(
      await verifySafeSignature({
        read: reader(new Uint8Array([0x16, 0x26, 0xba, 0x7e])),
        chainId: CHAIN_ID,
        safe: SAFE,
        digest: DIGEST,
        signature: '0x',
      }),
    ).toBe(true);
  });

  it('is false on a wrong magic, a thrown read or a missing answer', async () => {
    for (const answer of ['0xffffffff', '0x', undefined, null, 0]) {
      expect(
        await verifySafeSignature({
          read: reader(answer),
          chainId: CHAIN_ID,
          safe: SAFE,
          digest: DIGEST,
          signature: '0x',
        }),
      ).toBe(false);
    }
    expect(
      await verifySafeSignature({
        read: async () => {
          throw new Error('RPC down');
        },
        chainId: CHAIN_ID,
        safe: SAFE,
        digest: DIGEST,
        signature: '0x',
      }),
    ).toBe(false);
  });

  it('reads isValidSignature on the Safe with the digest and signature', async () => {
    const calls: unknown[][] = [];
    const read: SignatureValueRead = async (target, abi, fn, args) => {
      calls.push([target, abi, fn, args]);
      return SAFE_1271_MAGIC;
    };
    await verifySafeSignature({
      read,
      chainId: CHAIN_ID,
      safe: SAFE,
      digest: DIGEST,
      signature: '0xsig',
    });
    expect(calls).toEqual([
      [SAFE, IS_VALID_SIGNATURE_ABI, 'isValidSignature', [DIGEST, '0xsig']],
    ]);
  });
});

const BODY: S2SContentBody = { title: 'Hello', slug: 'hello', content: '# Hello' };

function signerOf(wallet: Wallet): TypedDataSigner {
  return {
    getAddress: () => wallet.address,
    signTypedData: (domain, types, value) =>
      wallet._signTypedData(domain as never, types as never, value),
  };
}

describe('verifyAuthorship with a Safe proof', () => {
  const owner = ownerOf(`0x${'55'.repeat(32)}`);

  async function safeItem() {
    return buildSignedContentItem(
      {
        specVersion: '2',
        postType: 'post',
        mediaType: 'text/markdown',
        parent: '',
        position: '',
        publication: 'example.eth',
        locale: 'en',
        creationDate: 1700000000,
        modifiedDate: 1700000100,
        tags: ['a', 'b'],
        attributes: { x: 1 },
      },
      BODY,
      signerOf(owner.wallet),
      noOpEncrypt,
      SAFE,
      {
        safe: SAFE,
        sign: (digest) =>
          signSafeMessage({
            owners: [{ address: owner.wallet.address, sign: owner.sign }],
            chainId: CHAIN_ID,
            safe: SAFE,
            digest,
            threshold: 1,
          }),
      },
    );
  }

  it('records the Safe as signer with scheme erc1271', async () => {
    const item = await safeItem();
    expect(item.proof.scheme).toBe('erc1271');
    expect(item.proof.signer).toBe(SAFE);
  });

  it('verifies through the injected 1271 verifier', async () => {
    const item = await safeItem();
    const seen: { safe: string; digest: string; signature: string }[] = [];
    const ok = await verifyAuthorship(item, async () => 'unused', async (args) => {
      seen.push(args);
      return true;
    });
    expect(ok).toBe(true);
    expect(seen[0]?.safe).toBe(SAFE);
    expect(seen[0]?.digest).toBe(item.objectId);
    expect(seen[0]?.signature).toBe(item.proof.signature);
  });

  it('is false without a verifier and false when the verifier says no', async () => {
    const item = await safeItem();
    expect(await verifyAuthorship(item, async () => 'unused')).toBe(false);
    expect(
      await verifyAuthorship(item, async () => 'unused', async () => false),
    ).toBe(false);
  });

  it('leaves the EOA path unchanged and scheme absent', async () => {
    const wallet = new Wallet(`0x${'66'.repeat(32)}`);
    const item = await buildSignedContentItem(
      {
        specVersion: '2',
        postType: 'post',
        mediaType: 'text/markdown',
        parent: '',
        position: '',
        publication: 'example.eth',
        locale: 'en',
        creationDate: 1700000000,
        modifiedDate: 1700000100,
        tags: ['a', 'b'],
        attributes: { x: 1 },
      },
      BODY,
      signerOf(wallet),
      noOpEncrypt,
      wallet.address,
    );
    expect(item.proof.scheme).toBeUndefined();
    expect(await verifyAuthorship(item, async () => 'unused')).toBe(true);
  });
});
