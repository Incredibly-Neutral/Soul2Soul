/**
 * ERC-1271 proofs — the normal shape of an item signed by an author Safe.
 *
 * A Safe signs for its own address, so `proof.scheme` is `erc1271` and
 * ecrecover returns an unrelated address on every item. This suite pins the
 * three answers:
 *
 *   - the pure verdict never calls that a forgery (it cannot check the wallet);
 *   - the direct read path asks the wallet, and serves the item when the wallet
 *     answers with the ERC-1271 magic value;
 *   - a wallet that REFUSES the signature, or a proof whose signer is not the
 *     author, is refused — never served.
 *
 * A failed wallet READ is a doubt, not a verdict: an RPC hiccup must not erase
 * content whose author binding and hash already hold.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { TypedDataEncoder, keccak256, recoverAddress, toUtf8Bytes } from 'ethers';

vi.mock('./evm', () => ({ evmRead: vi.fn() }));
vi.mock('./ipfs.factory', () => ({ catFile: vi.fn() }));

import {
  ContentIntegrityError,
  fetchById,
  resetIntegrityWarningLatch,
  type Entry,
} from './module.factory';
import { evmRead } from './evm';
import { catFile } from './ipfs.factory';
import { inspectItemIntegrity } from './item-integrity';
import { jcs } from '@s2s/soul2soul-shared/lit-actions';
import { buildSigningViewV2 } from '../../../../shared/dist/manuscript/identity/signing-view';
import { S2S_DOMAIN, S2S_TYPES_V2 } from '../../../../shared/dist/manuscript/types';

beforeAll(() => {
  vi.stubGlobal('ethers', {
    utils: {
      _TypedDataEncoder: { hash: TypedDataEncoder.hash },
      recoverAddress,
      keccak256,
      toUtf8Bytes,
    },
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
});

/** The author is a CONTRACT (a Safe): it signs for itself, never as an EOA. */
const SAFE = '0x44d5c2797c6608c00878Bf4d36965f9d5BFade60';
const OTHER_SAFE = '0x8a5F273b6cd51b87ABDDdEe82bcDf0Adbe88801E';
const GENESIS = '0x' + 'bb'.repeat(32);
const entry: Entry = { genesis: GENESIS, author: SAFE, cid: 'bafyitem1271', timestamp: 1234 };
const GATEWAY = 'https://ipfs.example';
const PUBLICATION = '0xPubModule';

const bodyJson = jcs({ title: 't', slug: 's', content: 'c' });
const plaintextHash = keccak256(toUtf8Bytes(bodyJson));

/** Mint a genuine Safe-signed item; the signature is an opaque 65-byte blob. */
const mkItem = (signer: string = SAFE) => {
  const pub: Record<string, unknown> = {
    specVersion: '2',
    author: SAFE,
    postType: 'post',
    mediaType: 'text/markdown',
    parent: '',
    position: '0',
    publication: 'pub',
    locale: 'en',
    base: '',
    tags: [],
    attributes: {},
    plaintextHash,
    creationDate: 1600000000,
    modifiedDate: 1700000100,
  };
  const digest = TypedDataEncoder.hash(
    S2S_DOMAIN as never,
    S2S_TYPES_V2 as never,
    buildSigningViewV2(pub as never),
  );
  return {
    public: pub,
    objectId: digest,
    proof: { type: 'eip712', signer, scheme: 'erc1271', signature: '0x' + 'ab'.repeat(65) },
    encryption: false,
    body: bodyJson,
  };
};

/** Serve the item over the direct reader, and answer isValidSignature as told. */
const serve = (item: unknown, verdict: 'accept' | 'refuse' | 'throw'): void => {
  vi.mocked(evmRead).mockImplementation((async (
    _chain: unknown,
    _module: unknown,
    _abi: unknown,
    method: string,
  ) => {
    if (method === 'getLatest') return entry;
    if (method === 'isValidSignature') {
      if (verdict === 'throw') throw new Error('RPC down');
      return verdict === 'accept' ? '0x1626ba7e' : '0xffffffff';
    }
    throw new Error(`unexpected chain read: ${method}`);
  }) as never);
  vi.mocked(catFile).mockResolvedValue(JSON.stringify(item));
};

beforeEach(() => {
  resetIntegrityWarningLatch();
  vi.mocked(evmRead).mockReset();
  vi.mocked(catFile).mockReset();
});

describe('ERC-1271 proofs', () => {
  it('is a doubt, not a forgery, for a pure verdict (the wallet is not asked offline)', () => {
    expect(inspectItemIntegrity(mkItem(), SAFE)).toMatchObject({
      level: 'unverifiable',
      code: 'signature-1271-unchecked',
    });
  });

  it('serves the item when the signing wallet accepts the digest', async () => {
    const item = mkItem();
    serve(item, 'accept');

    const flat = await fetchById(GENESIS, PUBLICATION, ['http://rpc'], GATEWAY);
    expect(flat).toMatchObject({ id: GENESIS, author: SAFE });

    // The wallet was asked about exactly the item's digest, at the item's signer.
    expect(evmRead).toHaveBeenLastCalledWith(
      'L2',
      SAFE.toLowerCase(),
      expect.anything(),
      'isValidSignature',
      [item.objectId, item.proof.signature],
      ['http://rpc'],
    );
  });

  it('refuses the item when the signing wallet rejects the signature', async () => {
    serve(mkItem(), 'refuse');

    const err = await fetchById(GENESIS, PUBLICATION, ['http://rpc'], GATEWAY).catch((e) => e);
    expect(err).toBeInstanceOf(ContentIntegrityError);
    expect(String(err.message)).toContain('signature-1271-invalid');
  });

  it('serves the item as a doubt when the wallet cannot be read', async () => {
    serve(mkItem(), 'throw');

    await expect(fetchById(GENESIS, PUBLICATION, ['http://rpc'], GATEWAY)).resolves.toMatchObject({
      id: GENESIS,
    });
  });

  it('refuses a proof whose wallet is not the author, without asking it', async () => {
    serve(mkItem(OTHER_SAFE), 'accept');

    const err = await fetchById(GENESIS, PUBLICATION, ['http://rpc'], GATEWAY).catch((e) => e);
    expect(err).toBeInstanceOf(ContentIntegrityError);
    expect(String(err.message)).toContain('proof-signer-mismatch');
    expect(evmRead).not.toHaveBeenCalledWith(
      'L2',
      OTHER_SAFE,
      expect.anything(),
      'isValidSignature',
      expect.anything(),
      expect.anything(),
    );
  });
});
