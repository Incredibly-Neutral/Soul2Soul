/**
 * render/main.ts — slug-change removal detection.
 *
 * The render detects a moved page for the rendered content job itself: it reads
 * the previous version, decrypts it under the same gate when encrypted,
 * verifies the old plaintext, and returns the old path as a remove entry. Prep
 * cannot do this for an encrypted old version because it has neither the PKP
 * nor the decryption gate.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as ethers from 'ethers5';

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
  canPublicationAuthor: vi.fn(),
  canPreview: vi.fn(),
  isOffered: vi.fn(async () => true),
  hasPublicationRecord: vi.fn(async () => false),
  isOutOfForce: vi.fn(),
  canAuthorVerdict: vi.fn(),
  isCallerAuthor: vi.fn(async () => true),
}));
vi.mock('../libs/helpers', () => ({
  requireFields: vi.fn(),
  setRpcAuth: vi.fn(),
  fetchWithTimeout: vi.fn(),
  addressToUserId: vi.fn(),
}));
vi.mock('./config.ctrl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./config.ctrl')>();
  return { ...actual, getConfig: vi.fn() };
});
vi.mock('./data.ctrlr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./data.ctrlr')>();
  return {
    ...actual,
    fetchCollections: vi.fn(),
    shouldWriteBackCache: vi.fn(() => false),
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
import { fetchCollections } from './data.ctrlr';
import { addAndSignMetadata } from './metadata';
import { renderHTML } from '../renderer/html.ctrlr';
import type { SingleInput } from '@s2s/soul2soul-shared/lit-actions';
import { COLLECTION_MEDIA_TYPE } from '@s2s/soul2soul-shared/lit-actions';
import { buildSigningView } from '../../../../shared/dist/manuscript/identity/signing-view';
import { S2S_DOMAIN, S2S_TYPES } from '../../../../shared/dist/manuscript/types';

const GENESIS = '0x' + '9a'.repeat(32);
const RIPPLE_ID = '0x' + 'bb'.repeat(32);
const CURRENT_CID = 'bafy-current';
const OLD_CID = 'bafy-old';
const PUBLICATION = 'test.soul2soul.eth';
const AUTHOR_WALLET = new ethers.Wallet('0x' + '11'.repeat(32));
const AUTHOR = AUTHOR_WALLET.address;
const SIGNER = '0xSigner';
const AUTHOR_SAFE = '0xAuthorSafe';

const currentPlaintext = JSON.stringify({ content: 'New', slug: 'new-slug', title: 'New' });
const oldPlaintext = JSON.stringify({ content: 'Old', slug: 'old-slug', title: 'Old' });
const hashOf = (raw: string) => ethers.utils.keccak256(ethers.utils.toUtf8Bytes(raw));

const mintItem = (
  body: string,
  opts: { encryption?: boolean; hash?: string; mediaType?: string } = {},
) => {
  const pub = {
    specVersion: '1',
    author: AUTHOR,
    postType: 'post',
    mediaType: opts.mediaType ?? 'text/markdown',
    parent: '',
    position: '0',
    publication: PUBLICATION,
    locale: 'en',
    createdAt: 1700000000,
    tags: [] as string[],
    plaintextHash: opts.hash ?? hashOf(body),
  };
  const digest = ethers.utils._TypedDataEncoder.hash(
    S2S_DOMAIN as never,
    S2S_TYPES as never,
    buildSigningView(pub as never),
  );
  return {
    public: pub,
    objectId: digest,
    encryption: opts.encryption === true,
    body: opts.encryption ? JSON.stringify('ciphertext-blob') : body,
  };
};

const input = (): SingleInput => ({
  job: {
    id: GENESIS,
    templateConfig: { reference: 'post', file: 'post.hbs', path: '/{slug}', collections: [] },
    html: '',
    path: '/new-slug',
  },
  signature: '0x' + 'ab'.repeat(65),
  authorSafeAddress: AUTHOR_SAFE,
  publication: PUBLICATION,
  preview: true,
  renderedContentIds: [GENESIS],
  endpoints: {
    ipfsGateway: 'https://ipfs.example',
    rpcs: { L1: ['https://rpc.l1'], L2: ['https://rpc.l2'] },
  },
});

let versionCounts: number[] = [2, 2, 2];
let versionCountCalls = 0;
let canRead = true;
let oldItem: Record<string, unknown> = mintItem(oldPlaintext);

function setupHappyDeps() {
  versionCounts = [2, 2, 2];
  versionCountCalls = 0;
  canRead = true;
  oldItem = mintItem(oldPlaintext);

  vi.mocked(extractSignerAddress).mockReturnValue(SIGNER);
  vi.mocked(canPreview).mockResolvedValue(true);
  vi.mocked(canPublish).mockResolvedValue(true);
  vi.mocked(getManifest).mockResolvedValue({
    gateway: 'https://ipfs.example',
    pkp: '0xpkp',
    moduleFactory: '0x' + '77'.repeat(20),
  } as never);
  vi.mocked(getDomainOwnerAndModules).mockResolvedValue({
    multisig: '0xms',
    configModule: '0xcfg',
    publicationModule: '0xpub',
  });
  vi.mocked(getConfig).mockResolvedValue({
    mapping: {
      templateConfig: [{ reference: 'post', file: 'post.hbs', path: '/{slug}' }],
      ripples: [],
    },
    localePaths: {},
  });
  vi.mocked(fetchCollections).mockResolvedValue({ collections: {}, drift: null, skips: [] });
  vi.mocked(renderHTML).mockResolvedValue('<html><body>rendered</body></html>');
  vi.mocked(addAndSignMetadata).mockResolvedValue('<html><body>signed</body></html>');
  vi.mocked(uploadFile).mockResolvedValue('QmRenderedHtml');

  vi.mocked(evmRead).mockImplementation(((
    _chain: string,
    _address: string,
    _abi: unknown,
    fn: string,
    args?: unknown[],
  ): Promise<unknown> => {
    if (fn === 'getLatest') {
      return Promise.resolve({
        genesis: String((args ?? [])[0] ?? GENESIS),
        author: AUTHOR,
        cid: CURRENT_CID,
        timestamp: 1700000000,
      });
    }
    if (fn === 'getVersionCount') {
      const count = versionCounts[Math.min(versionCountCalls, versionCounts.length - 1)];
      versionCountCalls += 1;
      return Promise.resolve(count);
    }
    if (fn === 'getVersion') {
      return Promise.resolve({ cid: OLD_CID, timestamp: 1600000000, tombstone: false });
    }
    if (fn === 'getLatestObjectId') return Promise.resolve('0x' + '00'.repeat(32));
    if (fn === 'getText') return Promise.resolve('');
    if (fn === 'safe') return Promise.resolve('0xsafe');
    if (fn === 'canRead') return Promise.resolve(canRead);
    return Promise.reject(new Error(`unexpected evmRead: ${fn}`));
  }) as never);

  vi.mocked(catFile).mockImplementation(((gateway: string, cid: string) => {
    if (cid === CURRENT_CID) return Promise.resolve(JSON.stringify(mintItem(currentPlaintext)));
    if (cid === OLD_CID) return Promise.resolve(JSON.stringify(oldItem));
    return Promise.reject(new Error(`unexpected cat: ${cid}`));
  }) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  setupHappyDeps();
});

describe('render — slug-change removal detection', () => {
  it('decrypts an encrypted previous version and removes its page when the slug changed', async () => {
    oldItem = mintItem(oldPlaintext, { encryption: true });
    vi.mocked(decryptRaw).mockResolvedValue({
      raw: oldPlaintext,
      parsed: JSON.parse(oldPlaintext) as never,
      rawFromDecryptor: true,
    });

    const result = await main(input());

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toEqual([{ path: '/old-slug', replacedBy: GENESIS }]);
    expect(vi.mocked(decryptRaw)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(decryptRaw)).toHaveBeenCalledWith(
      '0xpkp',
      expect.objectContaining({ id: GENESIS, encryption: true }),
      AUTHOR_SAFE,
      '0xpub',
      expect.anything(),
      ['https://rpc.l2'],
      { preview: true },
    );
  });

  it('removes the old page when a plaintext previous version had a different slug', async () => {
    const result = await main(input());

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toEqual([{ path: '/old-slug', replacedBy: GENESIS }]);
    expect(vi.mocked(decryptRaw)).not.toHaveBeenCalled();
  });

  it('emits no removal when the slug is unchanged', async () => {
    oldItem = mintItem(JSON.stringify({ content: 'Old', slug: 'new-slug', title: 'Old' }));

    const result = await main(input());

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toBeUndefined();
  });

  it('emits no removal when there is no previous version', async () => {
    versionCounts = [1];

    const result = await main(input());

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toBeUndefined();
    expect(vi.mocked(evmRead).mock.calls.some((c) => c[3] === 'getVersion')).toBe(false);
  });

  it('emits no removal for a revoked render', async () => {
    canRead = false;

    const result = await main(input());

    if (!result.ok) throw new Error(result.error);
    expect(result.data.job.revoked).toBe(true);
    expect(result.data.remove).toBeUndefined();
    expect(vi.mocked(evmRead).mock.calls.some((c) => c[3] === 'getVersion')).toBe(false);
  });

  it('skips removal when the decrypted old plaintext does not match its hash', async () => {
    oldItem = mintItem(oldPlaintext, {
      encryption: true,
      hash: hashOf(JSON.stringify({ content: 'Tampered', slug: 'old-slug', title: 'Old' })),
    });
    vi.mocked(decryptRaw).mockResolvedValue({
      raw: oldPlaintext,
      parsed: JSON.parse(oldPlaintext) as never,
      rawFromDecryptor: true,
    });

    const result = await main(input());

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toBeUndefined();
  });

  it('emits no removal for a forged plaintext old version with a hash mismatch', async () => {
    oldItem = {
      ...mintItem(oldPlaintext),
      body: JSON.stringify({ content: 'Forged', slug: 'evil-slug', title: 'Forged' }),
    };

    const result = await main(input());

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toBeUndefined();
    expect(
      result.trace.some(
        (line: unknown) => typeof line === 'string' && line.includes('old version integrity'),
      ),
    ).toBe(true);
  });

  it('emits no removal for a forged plaintext old version with an author mismatch', async () => {
    const otherAuthor = new ethers.Wallet('0x' + '22'.repeat(32)).address;
    const item = mintItem(oldPlaintext);
    oldItem = {
      ...item,
      public: { ...(item.public as Record<string, unknown>), author: otherAuthor },
    };

    const result = await main(input());

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toBeUndefined();
    expect(
      result.trace.some(
        (line: unknown) => typeof line === 'string' && line.includes('author-mismatch'),
      ),
    ).toBe(true);
  });

  it('emits no removal when decryption of the old encrypted version is denied', async () => {
    oldItem = mintItem(oldPlaintext, { encryption: true });
    vi.mocked(decryptRaw).mockResolvedValue(undefined);

    const result = await main(input());

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toBeUndefined();
    expect(vi.mocked(decryptRaw)).toHaveBeenCalledTimes(1);
    expect(
      result.trace.some(
        (line: unknown) => typeof line === 'string' && line.includes('old version did not decrypt'),
      ),
    ).toBe(true);
  });

  it('emits no duplicate removal from a ripple destination job', async () => {
    const rippleInput = input();
    rippleInput.job = { ...rippleInput.job, id: RIPPLE_ID };
    rippleInput.renderedContentIds = [GENESIS];

    const result = await main(rippleInput);

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toBeUndefined();
    expect(vi.mocked(evmRead).mock.calls.some((c) => c[3] === 'getVersion')).toBe(false);
  });

  it('emits no duplicate removal from a collection member job', async () => {
    const collectionPlaintext = JSON.stringify({
      content: '',
      slug: 'folder',
      title: 'Folder',
      collection: {
        slug: 'folder',
        items: [{ key: 'one', slug: 'member-one', title: 'One', content: 'Member' }],
      },
    });
    const collectionItem = mintItem(collectionPlaintext, {
      mediaType: COLLECTION_MEDIA_TYPE,
    });
    vi.mocked(catFile).mockImplementation(((gateway: string, cid: string) => {
      if (cid === CURRENT_CID) return Promise.resolve(JSON.stringify(collectionItem));
      if (cid === OLD_CID) return Promise.resolve(JSON.stringify(oldItem));
      return Promise.reject(new Error(`unexpected cat: ${cid}`));
    }) as never);

    const memberInput = input();
    memberInput.job = {
      ...memberInput.job,
      id: `${GENESIS}:one`,
      sourceId: GENESIS,
      collectionKey: 'one',
    };
    memberInput.renderedContentIds = [GENESIS, `${GENESIS}:one`];

    const result = await main(memberInput);

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toBeUndefined();
    expect(vi.mocked(evmRead).mock.calls.some((c) => c[3] === 'getVersion')).toBe(false);
  });
});
