/**
 * render/main.ts — the init homepage job.
 *
 * A job whose identity is `init` (or absent defensively) has no manuscript
 * behind it: render admits it through canPublish first, falling back to the
 * publication-recorded author of renderedContentIds[0] only when canPublish
 * refuses (start-gate.test.ts covers that path). It skips fetchById,
 * fetchCollections and the on-chain revoke check, renders the home template
 * with empty template data, signs the colophon as `init`, and uploads it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as ethers from 'ethers5';

(globalThis as { ethers?: unknown }).ethers = ethers;

vi.mock('../libs/evm', () => ({
  evmChainId: vi.fn(async () => 8453),
  enableReadCache: vi.fn(),
  evmRead: vi.fn(),
  evmWrite: vi.fn(),
  toHexString: vi.fn(),
}));
vi.mock('../libs/ipfs.factory', () => ({
  uploadFile: vi.fn(),
  catFile: vi.fn(),
  decodeArchiveCid: vi.fn(() => ''),
}));
vi.mock('../libs/decrypt', () => ({ decryptRaw: vi.fn() }));
vi.mock('../libs/module.factory', () => ({
  fetchById: vi.fn(),
  latestObjectId: vi.fn(),
  verifyDecryptedBody: vi.fn(),
}));
vi.mock('../libs/protocol.factory', () => ({ getManifest: vi.fn() }));
vi.mock('../libs/ens.factory', () => ({ getDomainOwnerAndModules: vi.fn() }));
vi.mock('../libs/gates', () => ({
  authDigest: vi.fn(() => '0x' + 'dd'.repeat(32)),
  bindVerifyProof: vi.fn(() => async () => true),
  extractSignerAddress: vi.fn(),
  canPublish: vi.fn(),
  canPublicationAuthor: vi.fn(),
  canPreview: vi.fn(),
  isOffered: vi.fn(),
  hasPublicationRecord: vi.fn(async () => false),
  isOutOfForce: vi.fn(),
  canAuthorVerdict: vi.fn(),
  isCallerAuthor: vi.fn(),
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
    shouldWriteBackCache: vi.fn(() => false),
  };
});
vi.mock('./metadata', () => ({ addAndSignMetadata: vi.fn() }));
vi.mock('../renderer/html.ctrlr', () => ({ renderHTML: vi.fn() }));

import { main } from './main';
import { evmRead } from '../libs/evm';
import { fetchById } from '../libs/module.factory';
import { getManifest } from '../libs/protocol.factory';
import { getDomainOwnerAndModules } from '../libs/ens.factory';
import {
  canPublish,
  canPublicationAuthor,
  canPreview,
  isOffered,
  isOutOfForce,
  isCallerAuthor,
} from '../libs/gates';
import { getConfig } from './config.ctrl';
import { initTemplateData, fetchCollections } from './data.ctrlr';
import { addAndSignMetadata } from './metadata';
import { renderHTML } from '../renderer/html.ctrlr';
import { uploadFile } from '../libs/ipfs.factory';
import type { SingleInput } from '@s2s/soul2soul-shared/lit-actions';

const PUBLICATION = 'test.soul2soul.eth';
const PUB_MODULE = '0x' + '33'.repeat(20);
const HOME_TEMPLATE = {
  reference: 'home',
  file: 'home.hbs',
  path: '/',
  collections: [{ slug: 'posts' }, { slug: 'featured' }],
};

const input = (overrides: Partial<SingleInput> = {}): SingleInput => ({
  job: {
    id: 'init',
    templateConfig: HOME_TEMPLATE,
    html: '',
    path: '/',
  },
  signature: '0x' + 'ab'.repeat(65),
  authorSafeAddress: '0x' + 'aa'.repeat(20),
  publication: PUBLICATION,
  preview: true,
  endpoints: {
    ipfsGateway: 'https://ipfs.example',
    rpcs: { L1: ['https://rpc.l1'], L2: ['https://rpc.l2'] },
  },
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getManifest).mockResolvedValue({
    gateway: 'https://ipfs.example',
    pkp: '0x' + '55'.repeat(20),
    moduleFactory: '0x' + '77'.repeat(20),
  } as never);
  vi.mocked(getDomainOwnerAndModules).mockResolvedValue({
    multisig: '0x' + '11'.repeat(20),
    configModule: '0x' + '22'.repeat(20),
    publicationModule: PUB_MODULE,
  } as never);
  vi.mocked(getConfig).mockResolvedValue({
    mapping: { templateConfig: [HOME_TEMPLATE], ripples: [] },
    localePaths: {},
  } as never);
  vi.mocked(canPublish).mockResolvedValue(true);
  vi.mocked(renderHTML).mockResolvedValue('<html><body>home</body></html>');
  vi.mocked(addAndSignMetadata).mockResolvedValue('<html><body>signed</body></html>');
  vi.mocked(uploadFile).mockResolvedValue('QmInitHtml');
});

describe('render — init homepage job', () => {
  it('uses empty template data, skips content reads/collections/revoke, renders, signs as init and uploads', async () => {
    const result = await main(input());

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.data.job.id).toBe('init');
    expect(result.data.job.path).toBe('/');
    expect(result.data.job.html).toBe('QmInitHtml');

    expect(canPublish).toHaveBeenCalledTimes(1);
    expect(canPublicationAuthor).not.toHaveBeenCalled();
    expect(isOffered).not.toHaveBeenCalled();
    expect(canPreview).not.toHaveBeenCalled();
    expect(isCallerAuthor).not.toHaveBeenCalled();
    expect(isOutOfForce).not.toHaveBeenCalled();

    expect(fetchById).not.toHaveBeenCalled();
    expect(fetchCollections).not.toHaveBeenCalled();
    expect(initTemplateData).not.toHaveBeenCalled();
    expect(evmRead).not.toHaveBeenCalled();

    expect(renderHTML).toHaveBeenCalledTimes(1);
    const templateData = vi.mocked(renderHTML).mock.calls[0][2];
    expect(templateData.path).toBe('/');
    expect(templateData.id).toBe('');
    expect(templateData.author).toBe('');
    expect(templateData.title).toBe('');
    expect(templateData.content).toBe('');
    expect(templateData.tags).toEqual([]);
    expect(templateData.attributes).toEqual({});
    expect(templateData.custom).toEqual({});
    expect(templateData.collections).toEqual({ posts: [], featured: [] });

    expect(addAndSignMetadata).toHaveBeenCalledTimes(1);
    const [identifier, html, , metadata, options] = vi.mocked(addAndSignMetadata).mock.calls[0];
    expect(identifier).toBe('init');
    expect(html).toBe('<html><body>home</body></html>');
    expect(metadata?.contentGenesis).toBe('init');
    expect(metadata?.author).toBeUndefined();
    expect(options).toEqual({ unsigned: undefined });

    expect(uploadFile).toHaveBeenCalledWith('https://ipfs.example', '<html><body>signed</body></html>');
  });

  it('publishes the init homepage with preview:false and omits the author node', async () => {
    const result = await main(input({ preview: false }));

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.data.job.id).toBe('init');
    expect(result.data.job.html).toBe('QmInitHtml');
    expect(canPublish).toHaveBeenCalledTimes(1);
    expect(fetchById).not.toHaveBeenCalled();
    expect(fetchCollections).not.toHaveBeenCalled();

    const [identifier, , , metadata, options] = vi.mocked(addAndSignMetadata).mock.calls[0];
    expect(identifier).toBe('init');
    expect(metadata?.author).toBeUndefined();
    expect(metadata?.publisher).toEqual({
      address: '0x' + '11'.repeat(20),
      url: PUBLICATION,
    });
    expect(options).toEqual({ unsigned: undefined });
    expect(uploadFile).toHaveBeenCalledWith(
      'https://ipfs.example',
      '<html><body>signed</body></html>',
    );
  });

  it('normalizes a nullish job id to init', async () => {
    const req = input();
    req.job = { ...req.job, id: undefined as never, sourceId: undefined };

    const result = await main(req);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected success');
    expect(result.data.job.id).toBe('init');
    expect(result.data.job.path).toBe('/');
    expect(addAndSignMetadata).toHaveBeenCalledWith(
      'init',
      expect.any(String),
      expect.anything(),
      expect.objectContaining({ contentGenesis: 'init' }),
      expect.anything(),
    );
  });

  it('fails fatally when the home template renders empty and signs/uploads nothing', async () => {
    vi.mocked(renderHTML).mockResolvedValue('   ');

    const result = await main(input());

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toContain('template render failed');
    expect(addAndSignMetadata).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
  });
});
