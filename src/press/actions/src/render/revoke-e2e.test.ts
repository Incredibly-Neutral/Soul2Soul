/**
 * Revoke-propagation end-to-end test (GAP-10 / RFC-prep-ripples-from-revoke).
 *
 * Drives the FULL orchestrator (renderwithLitActions, from the shared
 * rendering sequence) with the REAL render action (./main) for the revoked job
 * — so this test exercises the render-side revoked-branch decision, not a
 * canned mock.
 *
 * Regression that shipped (reviewer B1): before the fix, a revoked render
 * returned { ok:false } with no data.job, so the orchestrator retried 3x,
 * threw, filtered the job from `successful`, and never derived a remove entry
 * from the revoked job's path — the revoked page lingered in the MFS tree.
 * This test FAILS on the pre-fix commit (257459a) and PASSES after B1 (the
 * render action returns ok:true for a revoked job).
 *
 * Assertions (rendering a revoked postId through renderwithLitActions with NO
 * caller-supplied remove):
 *   (a) the update input's `remove` contains the revoked path,
 *   (b) a cascaded home job is rendered and lands in the update input's jobs,
 *   (c) the update input's jobs EXCLUDE the revoked job (activeJobs filter),
 *   (d) the destination (home) is NEVER marked revoked — it renders ACTIVE
 *     through the real render action even when hasAgreement(home) would be false,
 *     because the hasAgreement check is scoped to the rendered content only,
 *   (e) the destination's path NEVER lands in `remove`.
 *
 * Regression that shipped (reviewer C/G): before the fix, the hasAgreement revoke
 * check ran on EVERY rendered job — including ripple destinations. A
 * destination pinned via query.genesis (e.g. home) may never have been under an agreement,
 * so hasAgreement(home)=false falsely revoked-and-removed the homepage (publish-path
 * regression, acceptance 4; breaks 1(b) in production). This test drives home
 * through the REAL render action (not a canned envelope) so that class of
 * regression is caught: it FAILS on 5a6704d and PASSES after the C/G fix.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as ethers from 'ethers5'; // protocol's v5 alias — render main needs ethers.utils (v5 semantics)

// The real render action (and its transitive deps) use `ethers.utils.*` at
// call time via the global `ethers`; install it before anything runs.
(global as any).ethers = ethers;

import { renderwithLitActions } from '../../../../shared/src/rendering/sequence';
import { runAction } from '../../../../shared/src/rendering/helpers';
import { main as renderMain } from './main';
import { evmRead } from '../libs/evm';
import { fetchById } from '../libs/module.factory';
import { getConfig } from './config.ctrl';
import { getManifest } from '../libs/protocol.factory';
import { getDomainOwnerAndModules } from '../libs/ens.factory';
import { extractSignerAddress, canPreview, canPublish, canPublicationAuthor } from '../libs/gates';
import { renderHTML } from '../renderer/html.ctrlr';
import { uploadFile } from '../libs/ipfs.factory';

vi.mock('../../../../shared/src/rendering/helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../shared/src/rendering/helpers')>();
  return { ...actual, runAction: vi.fn() };
});

// Mock the real render action's chain/template deps so the REAL render main
// runs its plaintext + hasAgreement path without network access.
vi.mock('../libs/evm', () => ({
  evmChainId: vi.fn(async () => 8453),
  enableReadCache: vi.fn(),
  evmRead: vi.fn(),
  evmWrite: vi.fn(),
  toHexString: vi.fn(),
}));
vi.mock('../libs/module.factory', () => ({
  fetchById: vi.fn(),
  getLatestEntry: vi.fn(),
  latestObjectId: vi.fn(),
  readItemByEntry: vi.fn(),
  getVersion: vi.fn(),
  toBody: vi.fn(),
  verifyDecryptedBody: vi.fn(),
}));
vi.mock('./config.ctrl', () => ({
  getConfig: vi.fn(),
  getTaskConfig: vi.fn(),
}));
vi.mock('../libs/protocol.factory', () => ({
  getManifest: vi.fn(),
}));
vi.mock('../libs/ens.factory', () => ({
  getDomainOwnerAndModules: vi.fn(),
}));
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
  isCallerAuthor: vi.fn(),
}));
vi.mock('./metadata', () => ({
  addAndSignMetadata: vi.fn(async (_id: string, html: string) => html),
}));
// Stub renderHTML itself: mocking the module does NOT replace the
// fetchTemplateBundle binding that the module's own renderHTML calls, so the
// real render has to be replaced outright. Everything else in the module stays
// real, and so does the render action around this call.
vi.mock('../renderer/html.ctrlr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../renderer/html.ctrlr')>();
  return {
    ...actual,
    renderHTML: vi.fn(),
  };
});
vi.mock('../libs/ipfs.factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../libs/ipfs.factory')>();
  return {
    ...actual,
    uploadFile: vi.fn(),
  };
});

const REVOKED_ID = '0x9a1600a648241726b0470d0b0b85df1d166e0aa74b88789b5f569294baa5a063';
const HOME_ID = '0x1111111111111111111111111111111111111111111111111111111111111111';
const REVOKED_PATH = '/revoked-post-slug';
const HOME_PATH = '/';
const HOME_HTML_CID = 'QmHomeHtmlCid';
const PREP_CID = 'cid-prep';
const RENDER_CID = 'cid-render';
const UPDATE_CID = 'cid-update';
const SIGNATURE = '0x' + 'ab'.repeat(65); // 65-byte sig placeholder (extractSignerAddress is mocked)

const templateConfigPost = { reference: 'post', file: 'post.hbs', path: '/{slug}' };
const templateConfigHome = { reference: 'home', file: 'home.hbs', path: '/' };

const revokedBody = {
  id: REVOKED_ID,
  author: '0xAuthor',
  locale: 'en',
  parent: '',
  position: '',
  postType: 'post',
  creationDate: '2026-08-19',
  modifiedDate: '2026-08-19',
  tags: [],
  publication: 'test.soul2soul.eth',
  encryption: false,
  title: 'Revoked post',
  slug: 'revoked-post-slug',
  content: 'plain',
  custom: {},
};

const homeBody = {
  id: HOME_ID,
  author: '0xAuthor',
  locale: 'en',
  parent: '',
  position: '',
  postType: 'home',
  creationDate: '2026-08-19',
  modifiedDate: '2026-08-19',
  tags: [],
  publication: 'test.soul2soul.eth',
  encryption: false,
  title: 'Home',
  slug: '',
  content: 'home',
  custom: {},
};

const protocolInfo = {
  gateway: 'https://ipfs.example',
  pkp: '0xpkp',
  ensRecords: '0xens',
  publicationFactory: '0x' + '88'.repeat(20), // the getRecords copy; render reads moduleFactory
  moduleFactory: '0x' + '77'.repeat(20),
  litActions: { prep: PREP_CID, render: RENDER_CID, update: UPDATE_CID },
};

const rpcs = { L1: ['https://rpc.l1'], L2: ['https://rpc.l2'] };

const mockLit = {} as any;

describe('renderwithLitActions — revoke propagation (end-to, real render action)', () => {
  beforeEach(() => {
    vi.mocked(runAction).mockReset();
    vi.mocked(evmRead).mockReset();
    vi.mocked(fetchById).mockReset();
    vi.mocked(getConfig).mockReset();
    vi.mocked(getManifest).mockReset();
    vi.mocked(getDomainOwnerAndModules).mockReset();
    vi.mocked(extractSignerAddress).mockReset();
    vi.mocked(canPublish).mockReset();
    vi.mocked(canPreview).mockReset();
    vi.mocked(canPublicationAuthor).mockReset();
    vi.mocked(renderHTML).mockReset();
    vi.mocked(uploadFile).mockReset();
  });

  it('rendering a revoked postId yields a remove entry, a cascaded home job, and excludes the revoked job from the update', async () => {
    // ---- real render action deps (revoked path) ----
    vi.mocked(extractSignerAddress).mockReturnValue('0xSigner');
    vi.mocked(canPreview).mockResolvedValue(true);
    vi.mocked(canPublish).mockResolvedValue(true);
    vi.mocked(getManifest).mockResolvedValue(protocolInfo as any);
    vi.mocked(getDomainOwnerAndModules).mockResolvedValue({
      multisig: '0xms',
      configModule: '0xcfg',
      publicationModule: '0xpub',
    } as any);
    vi.mocked(fetchById).mockImplementation(async (id: string) => {
      if (id === REVOKED_ID) return revokedBody as any;
      if (id === HOME_ID) return homeBody as any;
      throw new Error(`unexpected id: ${id}`);
    });
    vi.mocked(getConfig).mockResolvedValue({ localePaths: {} } as any);
    // hasAgreement=false for BOTH ids — the revoked rendered job AND home. Home is
    // a ripple destination (not the rendered id), so with the C/G fix the
    // hasAgreement check is scoped away from it and it must still render ACTIVE.
    vi.mocked(evmRead).mockResolvedValue(false);
    vi.mocked(renderHTML).mockResolvedValue('<html>home</html>');
    vi.mocked(uploadFile).mockResolvedValue(HOME_HTML_CID);

    const revokedJob = {
      id: REVOKED_ID,
      templateConfig: templateConfigPost,
      templateData: undefined,
      html: '',
    };
    const homeJob = {
      id: HOME_ID,
      templateConfig: templateConfigHome,
      templateData: undefined,
      html: '',
    };

    let updateInputs: any = null;

    vi.mocked(runAction).mockImplementation(async (_preview, _lit, cid, inputs) => {
      if (cid === PREP_CID) {
        return { ok: true, action: 'prep', data: { jobs: [revokedJob, homeJob] }, trace: [] };
      }
      if (cid === RENDER_CID) {
        // Run the REAL render action for BOTH jobs:
        //  - the revoked rendered job → hasAgreement=false → revoked branch;
        //  - the home ripple destination → must render ACTIVE even though
        //    hasAgreement(home) would be false — home is NOT the rendered id, so
        //    the hasAgreement check is scoped away from it (C/G fix). Pre-fix this
        //    falsely revoked home and put '/' into the remove list.
        return renderMain(inputs as any);
      }
      if (cid === UPDATE_CID) {
        updateInputs = inputs;
        return { ok: true, action: 'evm-update', data: { cid: 'QmRootCid' }, trace: [] };
      }
      throw new Error(`unexpected cid: ${cid}`);
    });

    const result = await renderwithLitActions(
      'dev', // mode
      mockLit,
      SIGNATURE,
      'lit-usage-key',
      protocolInfo as any,
      null, // notice
      '0xAuthorSafe',
      'test.soul2soul.eth',
      [REVOKED_ID],
      'QmConfig',
      rpcs,
      'https://ipfs.example',
      // NO caller-supplied remove — the whole point of the auto-derivation
    );

    expect(updateInputs).not.toBeNull();

    // (a) remove entry containing the revoked path (auto-derived, no caller remove)
    expect(updateInputs.remove).toEqual([{ path: REVOKED_PATH }]);

    // (c) update jobs EXCLUDE the revoked job
    const updateJobIds = updateInputs.jobs.map((j: any) => j.id);
    expect(updateJobIds).not.toContain(REVOKED_ID);

    // (b) the cascaded home job IS rendered and lands in the update jobs
    expect(updateJobIds).toContain(HOME_ID);

    // (d) the destination (home) is NEVER marked revoked — it is a cascade
    // consequence, not the rendered id. hasAgreement(home) would be false, but the
    // hasAgreement check is scoped to the rendered content only, so home renders
    // ACTIVE through the real render action (its template render stubbed).
    const homeUpdateJob = updateInputs.jobs.find((j: any) => j.id === HOME_ID);
    expect(homeUpdateJob).toBeDefined();
    expect(homeUpdateJob.revoked).toBeFalsy();

    // (e) the destination's path NEVER lands in remove — only the revoked
    // rendered path is removed (a publish-path regression would put '/' into
    // the remove list and delete the homepage).
    expect(updateInputs.remove.map((r: any) => r.path)).not.toContain(HOME_PATH);

    // the orchestrator reports success
    expect(result.success).toBe(true);
    expect(result.cid).toBe('QmRootCid');
  });

  it('admits the revoke path when canPublish is false and the publication records the caller as author', async () => {
    vi.mocked(extractSignerAddress).mockReturnValue('0xSigner');
    vi.mocked(canPublish).mockResolvedValue(false);
    vi.mocked(canPublicationAuthor).mockResolvedValue(true);
    vi.mocked(getManifest).mockResolvedValue(protocolInfo as any);
    vi.mocked(getDomainOwnerAndModules).mockResolvedValue({
      multisig: '0xms',
      configModule: '0xcfg',
      publicationModule: '0xpub',
    } as any);
    vi.mocked(fetchById).mockImplementation(async (id: string) => {
      if (id === REVOKED_ID) return revokedBody as any;
      if (id === HOME_ID) return homeBody as any;
      throw new Error(`unexpected id: ${id}`);
    });
    vi.mocked(getConfig).mockResolvedValue({ localePaths: {} } as any);
    vi.mocked(evmRead).mockResolvedValue(false);
    vi.mocked(renderHTML).mockResolvedValue('<html>home</html>');
    vi.mocked(uploadFile).mockResolvedValue(HOME_HTML_CID);

    const revokedJob = {
      id: REVOKED_ID,
      templateConfig: templateConfigPost,
      templateData: undefined,
      html: '',
    };
    const homeJob = {
      id: HOME_ID,
      templateConfig: templateConfigHome,
      templateData: undefined,
      html: '',
    };

    let updateInputs: any = null;

    vi.mocked(runAction).mockImplementation(async (_preview, _lit, cid, inputs) => {
      if (cid === PREP_CID) {
        return { ok: true, action: 'prep', data: { jobs: [revokedJob, homeJob] }, trace: [] };
      }
      if (cid === RENDER_CID) {
        return renderMain(inputs as any);
      }
      if (cid === UPDATE_CID) {
        updateInputs = inputs;
        return { ok: true, action: 'evm-update', data: { cid: 'QmRootCid' }, trace: [] };
      }
      throw new Error(`unexpected cid: ${cid}`);
    });

    const result = await renderwithLitActions(
      'publish',
      mockLit,
      SIGNATURE,
      'lit-usage-key',
      protocolInfo as any,
      null,
      '0xAuthorSafe',
      'test.soul2soul.eth',
      [REVOKED_ID],
      'QmConfig',
      rpcs,
      'https://ipfs.example',
    );

    expect(updateInputs).not.toBeNull();
    expect(updateInputs.remove).toEqual([{ path: REVOKED_PATH }]);
    expect(updateInputs.jobs.map((j: any) => j.id)).not.toContain(REVOKED_ID);
    expect(updateInputs.jobs.map((j: any) => j.id)).toContain(HOME_ID);
    expect(vi.mocked(canPublish)).toHaveBeenCalled();
    expect(vi.mocked(canPublicationAuthor)).toHaveBeenCalledWith(
      REVOKED_ID,
      '0xpub',
      expect.objectContaining({ signer: '0xAuthorSafe', scheme: 'eoa', chainId: 8453 }),
      expect.any(String),
      expect.any(Function),
      ['https://rpc.l2'],
    );
    expect(vi.mocked(canPreview)).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(result.cid).toBe('QmRootCid');
  });
});
