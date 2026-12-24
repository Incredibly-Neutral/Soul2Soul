/**
 * render/main.ts — the start gate (GATES-4).
 *
 * One caller check runs after the publication's modules resolve and before any
 * body is fetched or decrypted. A publish asks `canPublish`, and when that is
 * false admits the publication's recorded author through
 * `canPublicationAuthor`; no `isOutOfForce` or drafts-log read is needed. An init
 * homepage job asks `canPublish` first and falls back to the publication-recorded
 * author of `renderedContentIds[0]`, so a bare init request stays refused. A
 * preview asks isOffered first: an offered genesis needs `canPreview`; one the
 * publication recorded but no longer offers is refused; one it never recorded
 * is a draft and goes to `isCallerAuthor`. A refusal is ok:false and reaches
 * nothing downstream — no fetchById, no decrypt, no render.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as ethers from 'ethers5'; // the action runs against ethers v5 semantics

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
  getLatestEntry: vi.fn(),
  latestObjectId: vi.fn(),
  readItemByEntry: vi.fn(),
  getVersion: vi.fn(),
  toBody: vi.fn(),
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
vi.mock('./config.ctrl', () => ({ getConfig: vi.fn(), getTaskConfig: vi.fn() }));
vi.mock('./data.ctrlr', () => ({
  initTemplateData: vi.fn(),
  fetchCollections: vi.fn(),
  mergeDecrypted: vi.fn(),
  pathsForCollections: vi.fn(),
  shouldWriteBackCache: vi.fn(),
}));
vi.mock('./metadata', () => ({ addAndSignMetadata: vi.fn() }));
vi.mock('../renderer/html.ctrlr', () => ({ renderHTML: vi.fn() }));

import { main } from './main';
import { getDomainOwnerAndModules } from '../libs/ens.factory';
import { getManifest } from '../libs/protocol.factory';
import { fetchById } from '../libs/module.factory';
import { decryptRaw } from '../libs/decrypt';
import {
  extractSignerAddress,
  canPublish,
  canPublicationAuthor,
  canPreview,
  isOffered,
  hasPublicationRecord,
  isOutOfForce,
  canAuthorVerdict,
  isCallerAuthor,
} from '../libs/gates';
import { getConfig } from './config.ctrl';
import { initTemplateData, fetchCollections } from './data.ctrlr';
import { renderHTML } from '../renderer/html.ctrlr';
import type { SingleInput } from '@s2s/soul2soul-shared/lit-actions';

const GENESIS = '0x' + '9a'.repeat(32);
const PUBLICATION_MODULE = '0x' + '33'.repeat(20);
const AUTHOR_SAFE = '0x' + 'aa'.repeat(20);
const SIGNER = '0x' + 'cc'.repeat(20);
const DIGEST = '0x' + 'dd'.repeat(32);
const REFUSAL = 'render refused: signer may neither publish nor preview this content';
const MANUSCRIPT = '0x' + '8b'.repeat(32);

const input = (preview: boolean, overrides: Partial<SingleInput> = {}): SingleInput => ({
  job: {
    id: GENESIS,
    templateConfig: { reference: 'post', file: 'post.hbs', path: '/{slug}' },
    html: '',
    path: '/hello',
  },
  signature: '0x' + 'ab'.repeat(65),
  authorSafeAddress: AUTHOR_SAFE,
  publication: 'test.soul2soul.eth',
  preview,
  endpoints: {
    ipfsGateway: 'https://ipfs.example',
    rpcs: { L1: ['https://rpc.l1'], L2: ['https://rpc.l2'] },
  },
  ...overrides,
});

const result = (preview: boolean) =>
  main(input(preview)) as Promise<{ ok: boolean; error?: string; trace: unknown[] }>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(extractSignerAddress).mockReturnValue(SIGNER);
  vi.mocked(getManifest).mockResolvedValue({
    pkp: '0x' + '44'.repeat(20),
    ensRecords: '0x' + '55'.repeat(20),
    moduleFactory: '0x' + '77'.repeat(20),
  } as any);
  vi.mocked(getDomainOwnerAndModules).mockResolvedValue({
    multisig: '0x' + '11'.repeat(20),
    configModule: '0x' + '22'.repeat(20),
    publicationModule: PUBLICATION_MODULE,
  } as any);
  // Reaching the gate is the point of these tests; nothing downstream needs to
  // succeed, only to be reached or not.
  vi.mocked(fetchById).mockResolvedValue(undefined as any);
  vi.mocked(getConfig).mockResolvedValue({ localePaths: {} } as any);
  vi.mocked(renderHTML).mockResolvedValue('<html>rendered</html>');
});

describe('render start gate — publish', () => {
  it('admits a caller canPublish allows and reaches fetchById', async () => {
    vi.mocked(canPublish).mockResolvedValue(true);
    vi.mocked(canPreview).mockResolvedValue(false);

    await result(false);

    expect(vi.mocked(canPublish)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(canPublish)).toHaveBeenCalledWith(
      AUTHOR_SAFE,
      PUBLICATION_MODULE,
      expect.objectContaining({ signer: AUTHOR_SAFE, scheme: 'eoa', chainId: 8453 }),
      DIGEST,
      expect.any(Function),
      ['https://rpc.l2'],
    );
    expect(vi.mocked(canPreview)).not.toHaveBeenCalled();
    expect(vi.mocked(canPublicationAuthor)).not.toHaveBeenCalled();
    expect(vi.mocked(isOutOfForce)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(decryptRaw)).not.toHaveBeenCalled();
  });

  it('refuses before fetchById when canPublish is false and the publication does not record the caller as author', async () => {
    vi.mocked(canPublish).mockResolvedValue(false);
    vi.mocked(canPublicationAuthor).mockResolvedValue(false);

    const out = await result(false);

    expect(out.ok).toBe(false);
    expect(out.error).toBe(REFUSAL);
    expect(vi.mocked(canPublicationAuthor)).toHaveBeenCalledWith(
      GENESIS,
      PUBLICATION_MODULE,
      expect.objectContaining({ signer: AUTHOR_SAFE, scheme: 'eoa', chainId: 8453 }),
      DIGEST,
      expect.any(Function),
      ['https://rpc.l2'],
    );
    expect(vi.mocked(isOutOfForce)).not.toHaveBeenCalled();
    expect(vi.mocked(isCallerAuthor)).not.toHaveBeenCalled();
    expect(vi.mocked(canAuthorVerdict)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).not.toHaveBeenCalled();
    expect(vi.mocked(getConfig)).not.toHaveBeenCalled();
    expect(vi.mocked(decryptRaw)).not.toHaveBeenCalled();
    expect(vi.mocked(renderHTML)).not.toHaveBeenCalled();
  });

  it('admits the publication-recorded author on a revoke without asking isOutOfForce or the drafts log', async () => {
    vi.mocked(canPublish).mockResolvedValue(false);
    vi.mocked(canPublicationAuthor).mockResolvedValue(true);

    await result(false);

    expect(vi.mocked(canPublicationAuthor)).toHaveBeenCalledWith(
      GENESIS,
      PUBLICATION_MODULE,
      expect.objectContaining({ signer: AUTHOR_SAFE, scheme: 'eoa', chainId: 8453 }),
      DIGEST,
      expect.any(Function),
      ['https://rpc.l2'],
    );
    expect(vi.mocked(isOutOfForce)).not.toHaveBeenCalled();
    expect(vi.mocked(isCallerAuthor)).not.toHaveBeenCalled();
    expect(vi.mocked(canAuthorVerdict)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).toHaveBeenCalledTimes(1);
  });

  it('admits an in-force agreement author without an isOutOfForce requirement', async () => {
    // The publication-author predicate is not an out-of-force question: an
    // agreement in force still admits the recorded author when canPublish
    // refuses, and no isOutOfForce read is made here.
    vi.mocked(canPublish).mockResolvedValue(false);
    vi.mocked(isOutOfForce).mockResolvedValue(false);
    vi.mocked(canPublicationAuthor).mockResolvedValue(true);

    await result(false);

    expect(vi.mocked(canPublicationAuthor)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(isOutOfForce)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).toHaveBeenCalledTimes(1);
  });

  it('refuses when the publication records another Safe as the manuscript author', async () => {
    // The shared predicate refuses when authorOf names a different Safe; at the
    // render boundary that is canPublicationAuthor answering false.
    vi.mocked(canPublish).mockResolvedValue(false);
    vi.mocked(canPublicationAuthor).mockResolvedValue(false);

    const out = await result(false);

    expect(out.ok).toBe(false);
    expect(out.error).toBe(REFUSAL);
    expect(vi.mocked(fetchById)).not.toHaveBeenCalled();
    expect(vi.mocked(decryptRaw)).not.toHaveBeenCalled();
  });

  it('refuses a recorded author whose proof does not verify', async () => {
    // The shared predicate refuses a failed proof; canPublicationAuthor false
    // is the render-side answer and must stop before any body fetch.
    vi.mocked(canPublish).mockResolvedValue(false);
    vi.mocked(canPublicationAuthor).mockResolvedValue(false);

    const out = await result(false);

    expect(out.ok).toBe(false);
    expect(out.error).toBe(REFUSAL);
    expect(vi.mocked(canPublicationAuthor)).toHaveBeenCalledWith(
      GENESIS,
      PUBLICATION_MODULE,
      expect.anything(),
      DIGEST,
      expect.any(Function),
      ['https://rpc.l2'],
    );
    expect(vi.mocked(fetchById)).not.toHaveBeenCalled();
  });
});

describe('render start gate — init', () => {
  const initInput = (renderedContentIds?: string[]): SingleInput =>
    input(false, {
      job: {
        id: 'init',
        templateConfig: { reference: 'home', file: 'home.hbs', path: '/' },
        html: '',
        path: '/',
      },
      ...(renderedContentIds ? { renderedContentIds } : {}),
    });

  it('falls back on renderedContentIds[0] when canPublish refuses', async () => {
    vi.mocked(canPublish).mockResolvedValue(false);
    vi.mocked(canPublicationAuthor).mockResolvedValue(true);

    const out = (await main(initInput([MANUSCRIPT]))) as { ok: boolean; error?: string };

    expect(out.ok).toBe(true);
    expect(vi.mocked(canPublish)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(canPublicationAuthor)).toHaveBeenCalledWith(
      MANUSCRIPT,
      PUBLICATION_MODULE,
      expect.objectContaining({ signer: AUTHOR_SAFE, scheme: 'eoa', chainId: 8453 }),
      DIGEST,
      expect.any(Function),
      ['https://rpc.l2'],
    );
    expect(vi.mocked(canPublicationAuthor)).not.toHaveBeenCalledWith(
      'init',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(vi.mocked(isCallerAuthor)).not.toHaveBeenCalled();
    expect(vi.mocked(isOutOfForce)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).not.toHaveBeenCalled();
  });

  it('refuses a bare init request when canPublish is false', async () => {
    vi.mocked(canPublish).mockResolvedValue(false);
    vi.mocked(canPublicationAuthor).mockResolvedValue(true);

    const out = (await main(initInput())) as { ok: boolean; error?: string };

    expect(out.ok).toBe(false);
    expect(out.error).toBe(REFUSAL);
    expect(vi.mocked(canPublicationAuthor)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).not.toHaveBeenCalled();
    expect(vi.mocked(getConfig)).not.toHaveBeenCalled();
  });
});

describe('render start gate — preview', () => {
  it('admits an id the publication was never offered when it is the caller\'s own draft', async () => {
    // An author previews a manuscript before offering it. The publication has
    // nothing to say, so the drafts log answers: it must record the caller as
    // the genesis author, and the caller's proof must verify.
    vi.mocked(isOffered).mockResolvedValue(false);
    vi.mocked(hasPublicationRecord).mockResolvedValue(false);
    vi.mocked(isCallerAuthor).mockResolvedValue(true);

    await result(true);

    expect(vi.mocked(isOffered)).toHaveBeenCalledWith(GENESIS, PUBLICATION_MODULE, [
      'https://rpc.l2',
    ]);
    expect(vi.mocked(hasPublicationRecord)).toHaveBeenCalledWith(GENESIS, PUBLICATION_MODULE, [
      'https://rpc.l2',
    ]);
    expect(vi.mocked(canPreview)).not.toHaveBeenCalled();
    expect(vi.mocked(isCallerAuthor)).toHaveBeenCalledWith(
      GENESIS,
      expect.anything(),
      expect.anything(),
      DIGEST,
      expect.any(Function),
      ['https://rpc.l2'],
    );
    expect(vi.mocked(fetchById)).toHaveBeenCalledTimes(1);
  });

  it('refuses an id the publication was never offered and the caller did not author', async () => {
    // An unrecorded genesis outside the caller's drafts log has nothing to
    // preview.
    vi.mocked(isOffered).mockResolvedValue(false);
    vi.mocked(hasPublicationRecord).mockResolvedValue(false);
    vi.mocked(canPreview).mockResolvedValue(true);
    vi.mocked(isCallerAuthor).mockResolvedValue(false);

    const out = await result(true);

    expect(out.ok).toBe(false);
    expect(out.error).toBe(REFUSAL);
    expect(vi.mocked(canPreview)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).not.toHaveBeenCalled();
  });

  it('refuses a retracted or rejected offer before fetch even for its author', async () => {
    // The publication recorded the genesis, so an ended offer is not a draft;
    // isCallerAuthor must not rescue it.
    vi.mocked(isOffered).mockResolvedValue(false);
    vi.mocked(hasPublicationRecord).mockResolvedValue(true);
    vi.mocked(isCallerAuthor).mockResolvedValue(true);

    const out = await result(true);

    expect(out.ok).toBe(false);
    expect(out.error).toBe(REFUSAL);
    expect(vi.mocked(hasPublicationRecord)).toHaveBeenCalledWith(GENESIS, PUBLICATION_MODULE, [
      'https://rpc.l2',
    ]);
    expect(vi.mocked(isCallerAuthor)).not.toHaveBeenCalled();
    expect(vi.mocked(canPreview)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).not.toHaveBeenCalled();
    expect(vi.mocked(getConfig)).not.toHaveBeenCalled();
  });

  it('refuses before fetch when the publication record read fails', async () => {
    vi.mocked(isOffered).mockResolvedValue(false);
    vi.mocked(hasPublicationRecord).mockRejectedValue(new Error('transport'));

    const out = await result(true);

    expect(out.ok).toBe(false);
    expect(vi.mocked(isCallerAuthor)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).not.toHaveBeenCalled();
  });

  it('admits an offered id canPreview allows and reaches fetchById', async () => {
    vi.mocked(isOffered).mockResolvedValue(true);
    vi.mocked(canPreview).mockResolvedValue(true);

    await result(true);

    expect(vi.mocked(isOffered)).toHaveBeenCalledWith(GENESIS, PUBLICATION_MODULE, [
      'https://rpc.l2',
    ]);
    expect(vi.mocked(canPreview)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(canPreview)).toHaveBeenCalledWith(
      GENESIS,
      PUBLICATION_MODULE,
      expect.objectContaining({ signer: AUTHOR_SAFE, scheme: 'eoa', chainId: 8453 }),
      DIGEST,
      expect.any(Function),
      ['https://rpc.l2'],
    );
    expect(vi.mocked(canPublish)).not.toHaveBeenCalled();
    expect(vi.mocked(isOutOfForce)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(decryptRaw)).not.toHaveBeenCalled();
  });

  it('admits a ripple preview on the requested manuscript, not the destination genesis', async () => {
    // A ripple job has no sourceId: job.id is the destination (home), which the
    // caller did not ask to render. Admission asks isOffered and canPreview
    // for the manuscript named in renderedContentIds; the body is still
    // fetched at signerId (the destination). The destination's own collection
    // items then face the decrypt gate: agreed renders, offered is dropped
    // (see decrypt.test.ts).
    vi.mocked(isOffered).mockResolvedValue(true);
    vi.mocked(canPreview).mockImplementation(async (id: string) => id === MANUSCRIPT);
    vi.mocked(fetchById).mockResolvedValue({ id: GENESIS } as any);
    vi.mocked(initTemplateData).mockResolvedValue({ revoked: false, path: '/hello' } as any);
    vi.mocked(fetchCollections).mockResolvedValue({
      collections: { main: [{ id: MANUSCRIPT, cid: 'ipfs://deal', encryption: true }] },
      drift: null,
      skips: [],
    } as any);

    const out = (await main({
      ...input(true),
      renderedContentIds: [MANUSCRIPT],
    })) as { ok: boolean; error?: string };

    expect(out.ok).toBe(true);
    expect(out.error).toBeUndefined();
    expect(vi.mocked(isOffered)).toHaveBeenCalledWith(MANUSCRIPT, PUBLICATION_MODULE, [
      'https://rpc.l2',
    ]);
    expect(vi.mocked(canPreview)).toHaveBeenCalledWith(
      MANUSCRIPT,
      PUBLICATION_MODULE,
      expect.objectContaining({ signer: AUTHOR_SAFE, scheme: 'eoa', chainId: 8453 }),
      DIGEST,
      expect.any(Function),
      ['https://rpc.l2'],
    );
    expect(vi.mocked(canPreview)).not.toHaveBeenCalledWith(
      GENESIS,
      PUBLICATION_MODULE,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(vi.mocked(fetchById)).toHaveBeenCalledWith(
      GENESIS,
      PUBLICATION_MODULE,
      ['https://rpc.l2'],
      'https://ipfs.example',
    );
    expect(vi.mocked(decryptRaw)).toHaveBeenCalledTimes(1);
  });

  it('refuses an offered id canPreview denies, before fetchById', async () => {
    vi.mocked(isOffered).mockResolvedValue(true);
    vi.mocked(canPreview).mockResolvedValue(false);

    const out = await result(true);

    expect(out.ok).toBe(false);
    expect(out.error).toBe(REFUSAL);
    expect(vi.mocked(canPreview)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(canPublish)).not.toHaveBeenCalled();
    expect(vi.mocked(isOutOfForce)).not.toHaveBeenCalled();
    expect(vi.mocked(fetchById)).not.toHaveBeenCalled();
    expect(vi.mocked(getConfig)).not.toHaveBeenCalled();
    expect(vi.mocked(decryptRaw)).not.toHaveBeenCalled();
    expect(vi.mocked(renderHTML)).not.toHaveBeenCalled();
  });
});
