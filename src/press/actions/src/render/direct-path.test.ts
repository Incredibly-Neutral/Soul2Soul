/**
 * render/main.ts — direct read path: content identity + integrity.
 *
 * Contract under test:
 *   - a plaintext job body whose bytes are not the author-signed
 *     `public.plaintextHash` FAILS the job: ok:false, nothing rendered, signed
 *     or published (no fallback to the unverified body);
 *   - a verified plaintext body renders, and the metadata handed to
 *     addAndSignMetadata carries the REAL deal cid, the genesis, plaintextHash,
 *     mediaType, specVersion, the author address/proof and the author Safe — never
 *     `ipfs://0x…`;
 *   - a decrypted collection item whose plaintext does not match its signed
 *     hash is dropped NON-fatally (kind "data", fatal:false) like a decrypt
 *     failure, and the page still renders.
 *
 * Only the chain/IPFS edge is mocked: module.factory (and therefore the real
 * fetchById → fetchItemById → toBody path) runs for real.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as ethers from 'ethers5'; // protocol's v5 alias — render main needs ethers.utils (v5 semantics)

(globalThis as unknown as { ethers: unknown }).ethers = ethers;

vi.mock('../libs/evm', () => ({
  evmChainId: vi.fn(async () => 8453),
  enableReadCache: vi.fn(),
  evmRead: vi.fn(),
  evmWrite: vi.fn(),
  toHexString: vi.fn(),
}));
vi.mock('../libs/ipfs.factory', () => ({
  catFile: vi.fn(),
  uploadFile: vi.fn(),
  decodeArchiveCid: vi.fn(() => ''),
}));
vi.mock('../libs/decrypt', () => ({ decryptRaw: vi.fn() }));
vi.mock('../libs/protocol.factory', () => ({ getManifest: vi.fn() }));
vi.mock('../libs/ens.factory', () => ({ getDomainOwnerAndModules: vi.fn() }));
vi.mock('../libs/gates', () => ({
  authDigest: vi.fn(() => '0x' + 'dd'.repeat(32)),
  bindVerifyProof: vi.fn(() => async () => true),
  extractSignerAddress: vi.fn(),
  canPublish: vi.fn(),
  canPreview: vi.fn(),
  dealInForce: vi.fn(async () => true),
  isOutOfForce: vi.fn(),
  canAuthorVerdict: vi.fn(),
}));
vi.mock('../libs/helpers', () => ({
  requireFields: vi.fn(),
  setRpcAuth: vi.fn(),
  fetchWithTimeout: vi.fn(),
  addressToUserId: vi.fn(),
}));
vi.mock('./config.ctrl', () => ({ getConfig: vi.fn() }));
vi.mock('./data.ctrlr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./data.ctrlr')>();
  return {
    ...actual,
    initTemplateData: vi.fn(),
    fetchCollections: vi.fn(),
    mergeDecrypted: vi.fn(),
    pathsForCollections: vi.fn(),
    shouldWriteBackCache: vi.fn(),
  };
});
vi.mock('./metadata', () => ({ addAndSignMetadata: vi.fn() }));
vi.mock('../renderer/html.ctrlr', () => ({ renderHTML: vi.fn() }));

import { main } from './main';
import { evmRead } from '../libs/evm';
import { catFile, uploadFile } from '../libs/ipfs.factory';
import { decryptRaw } from '../libs/decrypt';
import { getManifest } from '../libs/protocol.factory';
import { getDomainOwnerAndModules } from '../libs/ens.factory';
import { extractSignerAddress, canPreview, canPublish } from '../libs/gates';
import { getConfig } from './config.ctrl';
import {
  initTemplateData,
  fetchCollections,
  mergeDecrypted,
  pathsForCollections,
  shouldWriteBackCache,
} from './data.ctrlr';
import { addAndSignMetadata } from './metadata';
import { renderHTML } from '../renderer/html.ctrlr';
import type { SingleInput, S2STemplateConfig } from '@s2s/soul2soul-shared/lit-actions';
// The render action runs with the ambient ethers v5 global, so the integrity
// verdict CAN compute the EIP-712 digest and recover a signer here. The stored
// item must therefore be MINTED (JCS body → keccak → digest → signature): a
// hand-shaped objectId/proof is, correctly, a forgery the read path refuses.
import {
  buildSigningView,
  buildSigningViewV2,
} from '../../../../shared/dist/manuscript/identity/signing-view';
import { S2S_DOMAIN, S2S_TYPES, S2S_TYPES_V2 } from '../../../../shared/dist/manuscript/types';

// ── Fixtures ─────────────────────────────────────────────────────────────

const GENESIS = '0x' + '9a'.repeat(32);
const DEAL_CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
const ENCRYPTED_CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
const PUBLICATION = 'test.soul2soul.eth';
const AUTHOR_WALLET = new ethers.Wallet('0x' + '11'.repeat(32));
const AUTHOR = AUTHOR_WALLET.address;
const AUTHOR_SIGNER = AUTHOR_WALLET.address;
const SIGNER = '0xSigner';
const AUTHOR_SAFE = '0xAuthorSafe';
const SIGNATURE = '0x' + 'ab'.repeat(65);
const SIGNED_CREATED_AT = 1700000000;
// A v2 item signs two different instants: genesis, then this version.
const SIGNED_CREATION_DATE = 1600000000;
const SIGNED_MODIFIED_DATE = 1700000100;

const PLAINTEXT = JSON.stringify({ content: 'Hello', custom: {}, slug: 'hello', title: 'Hello' });
const PLAINTEXT_HASH = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(PLAINTEXT));

const templateConfig = (collections: S2STemplateConfig['collections'] = []): S2STemplateConfig => ({
  reference: 'post',
  file: 'post.hbs',
  path: '/{slug}',
  collections,
});

const input = (collections: S2STemplateConfig['collections'] = []): SingleInput => ({
  job: { id: GENESIS, templateConfig: templateConfig(collections), html: '', path: '/hello' },
  signature: SIGNATURE,
  authorSafeAddress: AUTHOR_SAFE,
  publication: PUBLICATION,
  preview: true,
  endpoints: {
    ipfsGateway: 'https://ipfs.example',
    rpcs: { L1: ['https://rpc.l1'], L2: ['https://rpc.l2'] },
  },
});

/**
 * The canonical content item stored at the deal cid — minted the way the real
 * mint produces it (public → EIP-712 digest = objectId → author signature).
 * `body` can be swapped to simulate a forged body: `plaintextHash` and the
 * signature stay the author's, so only the body is wrong (a hash-mismatch).
 */
const contentItem = (body = PLAINTEXT) => {
  const pub = {
    specVersion: '1',
    author: AUTHOR,
    postType: 'post',
    mediaType: 'text/markdown',
    parent: '',
    position: '0',
    publication: PUBLICATION,
    locale: 'en',
    createdAt: SIGNED_CREATED_AT,
    tags: [] as string[],
    plaintextHash: PLAINTEXT_HASH,
  };
  const digest = ethers.utils._TypedDataEncoder.hash(
    S2S_DOMAIN as never,
    S2S_TYPES as never,
    buildSigningView(pub as never),
  );
  return {
    public: pub,
    objectId: digest,
    proof: {
      type: 'eip712' as const,
      signer: AUTHOR_SIGNER,
      // ethers v5: joinSignature(signDigest(...)) — v5's Signature has no `.serialized`
      signature: ethers.utils.joinSignature(AUTHOR_WALLET._signingKey().signDigest(digest)),
    },
    encryption: false,
    body,
  };
};

/**
 * The v2 counterpart of {@link contentItem}: same mint, but over S2SContentV2
 * (creationDate + modifiedDate instead of createdAt). The two dates differ on
 * purpose, so a wiring mistake that feeds one field from the other is visible.
 */
const contentItemV2 = (body = PLAINTEXT) => {
  const pub = {
    specVersion: '2',
    author: AUTHOR,
    postType: 'post',
    mediaType: 'text/markdown',
    parent: '',
    position: '0',
    publication: PUBLICATION,
    locale: 'en',
    creationDate: SIGNED_CREATION_DATE,
    modifiedDate: SIGNED_MODIFIED_DATE,
    tags: [] as string[],
    plaintextHash: PLAINTEXT_HASH,
  };
  const digest = ethers.utils._TypedDataEncoder.hash(
    S2S_DOMAIN as never,
    S2S_TYPES_V2 as never,
    buildSigningViewV2(pub as never),
  );
  return {
    public: pub,
    objectId: digest,
    proof: {
      type: 'eip712' as const,
      signer: AUTHOR_SIGNER,
      signature: ethers.utils.joinSignature(AUTHOR_WALLET._signingKey().signDigest(digest)),
    },
    encryption: false,
    body,
  };
};

function setupHappyDeps() {
  vi.mocked(extractSignerAddress).mockReturnValue(SIGNER);
  vi.mocked(canPreview).mockResolvedValue(true);
  vi.mocked(canPublish).mockResolvedValue(true);
  vi.mocked(getManifest).mockResolvedValue({
    version: '1.0.0',
    gateway: 'https://ipfs.example',
    ensRegistry: '0xensRegistry',
    ensRecords: '0xens',
    publicationFactory: '0x' + '88'.repeat(20), // the getRecords copy; render reads moduleFactory
    moduleFactory: '0x' + '77'.repeat(20),
    recordsFactory: '0xrecords',
    pkp: '0xpkp',
    litActions: { prep: 'cid-prep', render: 'cid-render', update: 'cid-update' },
  });
  vi.mocked(getDomainOwnerAndModules).mockResolvedValue({
    multisig: '0xms',
    configModule: '0xcfg',
    publicationModule: '0xpub',
  });
  vi.mocked(getConfig).mockResolvedValue({
    mapping: { templateConfig: [], ripples: [] },
    localePaths: {},
  });
  vi.mocked(initTemplateData).mockResolvedValue({
    id: GENESIS,
    path: '/hello',
    revoked: false,
    title: 'Hello',
    slug: 'hello',
    content: 'Hello',
  });
  vi.mocked(fetchCollections).mockResolvedValue({ collections: {}, drift: null, skips: [] });
  vi.mocked(renderHTML).mockResolvedValue('<html><body>rendered</body></html>');
  vi.mocked(addAndSignMetadata).mockResolvedValue('<html><body>signed</body></html>');
  vi.mocked(uploadFile).mockResolvedValue('QmRenderedHtml');
  vi.mocked(shouldWriteBackCache).mockReturnValue(false);
  vi.mocked(pathsForCollections).mockReturnValue('/coll');
  vi.mocked(mergeDecrypted).mockImplementation(((
    body: Record<string, unknown>,
    decrypted: Record<string, unknown>,
  ) => ({
    ...body,
    ...decrypted,
    encryption: false,
  })) as unknown as typeof mergeDecrypted);

  // Chain: getLatest returns the deal; the ENS archive pointer is empty.
  vi.mocked(evmRead).mockImplementation(((
    _chain: string,
    _address: string,
    _abi: unknown,
    fn: string,
  ): Promise<unknown> => {
    if (fn === 'getLatest') {
      return Promise.resolve({
        genesis: GENESIS,
        author: AUTHOR_WALLET.address,
        cid: DEAL_CID,
        timestamp: SIGNED_CREATED_AT,
      });
    }
    if (fn === 'getText') return Promise.resolve('');
    return Promise.reject(new Error(`unexpected evmRead: ${fn}`));
  }) as never);

  // IPFS: the deal cid resolves to the canonical content item.
  vi.mocked(catFile).mockResolvedValue(JSON.stringify(contentItem()));
}

beforeEach(() => {
  vi.clearAllMocks();
  setupHappyDeps();
});

// ── Tests ────────────────────────────────────────────────────────────────

describe('render action — plaintext integrity (direct read path)', () => {
  it('fails the job and renders/publishes NOTHING when the body does not match plaintextHash', async () => {
    vi.mocked(catFile).mockResolvedValue(
      JSON.stringify(contentItem(JSON.stringify({ content: 'EXPLOIT', slug: 'hello' }))),
    );

    const result = await main(input());
    const failure = result as { ok: boolean; error?: string };

    expect(failure.ok).toBe(false);
    expect(failure.error).toContain('hash-mismatch');
    expect(failure.error).toContain(DEAL_CID);
    // Never fall back to rendering the unverified body.
    expect(vi.mocked(renderHTML)).not.toHaveBeenCalled();
    expect(vi.mocked(addAndSignMetadata)).not.toHaveBeenCalled();
    expect(vi.mocked(uploadFile)).not.toHaveBeenCalled();
  });

  it('renders a verified plaintext body and hands the REAL identity to addAndSignMetadata', async () => {
    const result = await main(input());

    expect(result.ok).toBe(true);
    expect(vi.mocked(catFile)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(uploadFile)).toHaveBeenCalledTimes(1);

    expect(vi.mocked(addAndSignMetadata)).toHaveBeenCalledTimes(1);
    const [id, , , metadata] = vi.mocked(addAndSignMetadata).mock.calls[0];

    expect(id).toBe(GENESIS);
    expect(metadata?.contentGenesis).toBe(GENESIS);
    // the real deal cid — never the bytes32 genesis, never `ipfs://0x…`
    expect(metadata?.contentCid).toBe(DEAL_CID);
    expect(metadata?.contentCid).not.toBe(GENESIS);
    expect(metadata?.plaintextHash).toBe(PLAINTEXT_HASH);
    expect(metadata?.mediaType).toBe('text/markdown');
    expect(metadata?.specVersion).toBe('1');
    expect(metadata?.author?.address).toBe(AUTHOR);
    expect(metadata?.author?.createdAt).toBe(String(SIGNED_CREATED_AT));
    // v1 carries one signed date, so both page dates are it.
    expect(metadata?.creationDate).toBe(String(SIGNED_CREATED_AT));
    expect(metadata?.modifiedDate).toBe(String(SIGNED_CREATED_AT));
    // proof is projected from the item's SIBLING objectId (a real item carries
    // {type, signer, signature}; the digest is not inside proof).
    const item = contentItem();
    expect(metadata?.author?.proof).toEqual({ ...item.proof, objectId: item.objectId });
    expect(metadata?.objectId).toBe(item.objectId);
    // The page names the publication: the Safe that owns the ENS name, not
    // the render signer and not the author's Safe.
    expect(metadata?.publisher?.address).toBe('0xms');
    expect(metadata?.publisher?.url).toBe(PUBLICATION);
    expect(metadata?.publisher).not.toHaveProperty('safe');
    expect(metadata?.licenseContract).toBe('0xpub');

    const data = (result as { data?: { job?: { html?: string } } }).data;
    expect(data?.job?.html).toBe('QmRenderedHtml');
  });

  it('keeps the prep-assigned member path when a member job is revoked', async () => {
    // A revoked bundle cannot decrypt, so templateData is built from the bundle
    // and carries the FOLDER path. The member job already carries the member
    // path assigned by prep, and that is the path its removal must target.
    vi.mocked(initTemplateData).mockResolvedValue({
      id: GENESIS,
      path: '/chapters',
      revoked: true,
    } as never);

    const memberInput = input();
    memberInput.job = {
      ...memberInput.job,
      id: `${GENESIS}:one`,
      path: '/chapters/one',
      sourceId: GENESIS,
      collectionKey: 'one',
    };

    const result = await main(memberInput);

    expect(result.ok).toBe(true);
    const data = (result as { data?: { job?: { path?: string; revoked?: boolean } } }).data;
    expect(data?.job?.revoked).toBe(true);
    expect(data?.job?.path).toBe('/chapters/one');
  });
});

describe('render action — v2 envelope dates', () => {
  it('hands the page dateCreated from creationDate and dateModified from modifiedDate', async () => {
    vi.mocked(catFile).mockResolvedValue(JSON.stringify(contentItemV2()));

    const result = await main(input());
    expect(result.ok).toBe(true);
    expect(vi.mocked(addAndSignMetadata)).toHaveBeenCalledTimes(1);
    const [, , , metadata] = vi.mocked(addAndSignMetadata).mock.calls[0];

    expect(metadata?.specVersion).toBe('2');
    // Each page date comes from its OWN field: the two values differ, so
    // swapping the wiring in main.ts fails here.
    expect(metadata?.creationDate).toBe(String(SIGNED_CREATION_DATE));
    expect(metadata?.modifiedDate).toBe(String(SIGNED_MODIFIED_DATE));
    // The author node keeps the genesis signing time.
    expect(metadata?.author?.createdAt).toBe(String(SIGNED_CREATION_DATE));
  });
});

describe('render action — template output', () => {
  it('fails the job with a fatal "template" entry when renderHTML returns an empty page', async () => {
    vi.mocked(renderHTML).mockResolvedValue('   ');

    const result = await main(input());
    const failure = result as { ok: boolean; error?: string; trace: any[] };

    expect(failure.ok).toBe(false);
    expect(failure.error).toContain('template render failed');
    expect(failure.error).toContain('empty page');
    const availabilityTrace = failure.trace.find((t: any) => t?.availability) as
      | { availability: Record<string, unknown>[] }
      | undefined;
    expect(availabilityTrace).toBeDefined();
    const entry = availabilityTrace!.availability[0];
    expect(entry.kind).toBe('template');
    expect(entry.fatal).toBe(true);
    // Nothing is signed or published from an empty page.
    expect(vi.mocked(addAndSignMetadata)).not.toHaveBeenCalled();
    expect(vi.mocked(uploadFile)).not.toHaveBeenCalled();
  });
});

describe('render action — decrypted integrity (encrypted collection items)', () => {
  const encryptedItem = {
    id: '0x' + '33'.repeat(32),
    cid: ENCRYPTED_CID,
    encryption: true,
    plaintextHash: PLAINTEXT_HASH,
    content: 'ciphertext-blob',
    author: AUTHOR,
    locale: 'en',
    postType: 'post',
    creationDate: '2026-01-01',
    publication: PUBLICATION,
    tags: [],
  };
  const collections = [{ slug: 'posts' }];

  beforeEach(() => {
    vi.mocked(fetchCollections).mockResolvedValue({
      collections: { posts: [encryptedItem] as never },
      drift: null,
      skips: [],
    });
  });

  it('skips a corrupted decrypted plaintext NON-fatally and never renders it', async () => {
    const forged = JSON.stringify({ ...JSON.parse(PLAINTEXT), content: 'EXPLOIT' });
    vi.mocked(decryptRaw).mockResolvedValue({
      raw: forged,
      parsed: JSON.parse(forged) as never,
      rawFromDecryptor: true,
    });

    const result = await main(input(collections));

    expect(result.ok).toBe(true);
    const data = (result as { data?: { availability?: Record<string, unknown>[] } }).data;
    const entry = (data?.availability ?? []).find((a) => a.kind === 'data');
    if (!entry) throw new Error('expected a data availability entry');
    expect(entry.fatal).toBe(false);
    expect(entry.genesis).toBe(encryptedItem.id);
    expect(entry.cid).toBe(ENCRYPTED_CID);
    expect(String(entry.reason)).toContain('Plaintext hash mismatch');

    // dropped: the corrupted plaintext never reaches the template data
    const templateData = vi.mocked(renderHTML).mock.calls[0][2] as {
      collections: Record<string, unknown[]>;
    };
    expect(templateData.collections.posts).toEqual([]);
    expect(vi.mocked(mergeDecrypted)).not.toHaveBeenCalled();
    expect(vi.mocked(uploadFile)).toHaveBeenCalledTimes(1);
  });

  it('keeps a decrypted plaintext that matches the signed hash', async () => {
    vi.mocked(decryptRaw).mockResolvedValue({
      raw: PLAINTEXT,
      parsed: JSON.parse(PLAINTEXT) as never,
      rawFromDecryptor: true,
    });

    const result = await main(input(collections));

    expect(result.ok).toBe(true);
    const data = (result as { data?: { availability?: unknown[] } }).data;
    expect(data?.availability).toBeUndefined();

    const templateData = vi.mocked(renderHTML).mock.calls[0][2] as {
      collections: Record<string, unknown[]>;
    };
    expect(templateData.collections.posts).toHaveLength(1);
    expect(vi.mocked(mergeDecrypted)).toHaveBeenCalledTimes(1);
  });

  it('rejects differently formatted but equivalent plaintext (hashes bytes, not the object)', async () => {
    // Same object, pretty-printed: NOT the bytes the author signed.
    const pretty = JSON.stringify(JSON.parse(PLAINTEXT), null, 2);
    vi.mocked(decryptRaw).mockResolvedValue({
      raw: pretty,
      parsed: JSON.parse(pretty) as never,
      rawFromDecryptor: true,
    });

    const result = await main(input(collections));

    expect(result.ok).toBe(true);
    const templateData = vi.mocked(renderHTML).mock.calls[0][2] as {
      collections: Record<string, unknown[]>;
    };
    expect(templateData.collections.posts).toEqual([]);
    expect(vi.mocked(mergeDecrypted)).not.toHaveBeenCalled();
  });

  it('accepts JCS-ordered plaintext with integer-like keys (JSON.stringify would reorder them)', async () => {
    const jcsBody = '{"content":"x","custom":{"10":"a","2":"b"}}';
    // the trap this test guards against: re-serialising reorders the keys
    expect(JSON.stringify(JSON.parse(jcsBody))).not.toBe(jcsBody);
    const jcsHash = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(jcsBody));
    vi.mocked(fetchCollections).mockResolvedValue({
      collections: {
        posts: [{ ...encryptedItem, plaintextHash: jcsHash }] as never,
      },
      drift: null,
      skips: [],
    });
    vi.mocked(decryptRaw).mockResolvedValue({
      raw: jcsBody,
      parsed: JSON.parse(jcsBody) as never,
      rawFromDecryptor: true,
    });

    const result = await main(input(collections));

    expect(result.ok).toBe(true);
    const data = (result as { data?: { availability?: unknown[] } }).data;
    expect(data?.availability).toBeUndefined();
    const templateData = vi.mocked(renderHTML).mock.calls[0][2] as {
      collections: Record<string, unknown[]>;
    };
    expect(templateData.collections.posts).toHaveLength(1);
  });

  it('gives a decrypted collection item the path its postType resolves to', async () => {
    vi.mocked(decryptRaw).mockResolvedValue({
      raw: PLAINTEXT,
      parsed: JSON.parse(PLAINTEXT) as never,
      rawFromDecryptor: true,
    });

    const result = await main(input(collections));

    expect(result.ok).toBe(true);
    const templateData = vi.mocked(renderHTML).mock.calls[0][2] as {
      collections: Record<string, Record<string, unknown>[]>;
    };
    // mergeDecrypted hands back no path of its own; the render sets it from the
    // merged item, exactly as the plaintext branch does.
    expect(templateData.collections.posts[0].path).toBe('/coll');
    expect(vi.mocked(pathsForCollections)).toHaveBeenCalledTimes(1);
  });

  it('decrypts a genesis listed in two collections only once', async () => {
    vi.mocked(fetchCollections).mockResolvedValue({
      collections: {
        posts: [encryptedItem] as never,
        drafts: [encryptedItem] as never,
      },
      drift: null,
      skips: [],
    });
    vi.mocked(decryptRaw).mockResolvedValue({
      raw: PLAINTEXT,
      parsed: JSON.parse(PLAINTEXT) as never,
      rawFromDecryptor: true,
    });

    const result = await main(input([{ slug: 'posts' }, { slug: 'drafts' }]));

    expect(result.ok).toBe(true);
    expect(vi.mocked(decryptRaw)).toHaveBeenCalledTimes(1);
    const templateData = vi.mocked(renderHTML).mock.calls[0][2] as {
      collections: Record<string, unknown[]>;
    };
    expect(templateData.collections.posts).toHaveLength(1);
    expect(templateData.collections.drafts).toHaveLength(1);
  });

  it('decrypts the same genesis at two different cids separately', async () => {
    const otherCid = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zz';
    const otherVersion = { ...encryptedItem, cid: otherCid };
    vi.mocked(fetchCollections).mockResolvedValue({
      collections: {
        posts: [encryptedItem] as never,
        drafts: [otherVersion] as never,
      },
      drift: null,
      skips: [],
    });
    vi.mocked(decryptRaw).mockResolvedValue({
      raw: PLAINTEXT,
      parsed: JSON.parse(PLAINTEXT) as never,
      rawFromDecryptor: true,
    });

    const result = await main(input([{ slug: 'posts' }, { slug: 'drafts' }]));

    expect(result.ok).toBe(true);
    // Same id, different cid: two bodies, so two decrypts and two integrity
    // checks. The cid is part of the cache key.
    expect(vi.mocked(decryptRaw)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(decryptRaw).mock.calls[0][1].cid).toBe(ENCRYPTED_CID);
    expect(vi.mocked(decryptRaw).mock.calls[1][1].cid).toBe(otherCid);
    const templateData = vi.mocked(renderHTML).mock.calls[0][2] as {
      collections: Record<string, { cid?: string }[]>;
    };
    expect(templateData.collections.posts[0].cid).toBe(ENCRYPTED_CID);
    expect(templateData.collections.drafts[0].cid).toBe(otherCid);
  });

  it('surfaces a collection skip (forged body upstream) as a non-fatal data entry', async () => {
    vi.mocked(fetchCollections).mockResolvedValue({
      collections: { posts: [] },
      drift: null,
      skips: [
        {
          genesis: encryptedItem.id,
          cid: ENCRYPTED_CID,
          reason: `plaintext hash mismatch for ${encryptedItem.id} (cid ${ENCRYPTED_CID}): the stored body does not match public.plaintextHash`,
          cause: 'integrity',
        },
      ] as never,
    });

    const result = await main(input(collections));

    expect(result.ok).toBe(true);
    const data = (result as { data?: { availability?: Record<string, unknown>[] } }).data;
    const entry = (data?.availability ?? []).find((a) => a.kind === 'data');
    if (!entry) throw new Error('expected a data availability entry');
    expect(entry.fatal).toBe(false);
    expect(entry.cid).toBe(ENCRYPTED_CID);
    expect(String(entry.reason)).toContain('plaintext hash mismatch');
    expect(vi.mocked(uploadFile)).toHaveBeenCalledTimes(1);
  });
});
