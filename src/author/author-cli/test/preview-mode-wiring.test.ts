// ============================================================================
// The preview wiring: which mode reaches the renderer, which read supplies the
// cid, and that the CLI asks no gate.
//
// `previewMode`, `renderEncryption` and `renderContent` are driven directly
// with a fake context. The renderer is mocked, so the assertions are about the
// CLI's own choices, not about chain reads or Lit.
// ============================================================================

import type { Address } from 'viem';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { renderwithLitActions, createFilecoinStorage, uploadTree } = vi.hoisted(() => ({
  renderwithLitActions: vi.fn(),
  createFilecoinStorage: vi.fn(),
  uploadTree: vi.fn(),
}));

vi.mock('../src/adapters/filecoin', () => ({ createFilecoinStorage }));

vi.mock('@s2s/soul2soul-shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@s2s/soul2soul-shared')>();
  return { ...actual, renderwithLitActions };
});

import type { ParsedNote, S2SManifest } from '@s2s/soul2soul-shared';

import {
  publishedVersionEncryption,
  previewMode,
  renderContent,
  renderEncryption,
} from '../src/core/author';
import type { CliContext } from '../src/core/context';
import { fakeSafeAuthorSigner } from './helpers/safe-author';
import {
  UNSIGNED_PREVIEW_NOTICE,
  absentVersionNotice,
  failedVersionNotice,
} from '../src/core/preview-mode';
import type { PublicationService } from '../src/core/service';

const EOA = '0x1111111111111111111111111111111111111111' as Address;
const SAFE = '0x2222222222222222222222222222222222222222' as Address;
const MODULE = '0x0000000000000000000000000000000000000011' as Address;
const GENESIS = '0x' + 'ab'.repeat(32);
const PUBLICATION = 'test.soul2soul.eth';
const ROOT = 'bafyroot';
const LATEST = 'bafylatest';
const FRONTMATTER_CID = 'bafyold';

const service = {
  subdomain: 'test',
  publicationModule: MODULE,
  manifestVersion: 'v1',
} as unknown as PublicationService;

const latestEntry = { genesis: GENESIS, author: EOA, cid: LATEST, timestamp: 1 };

function manifest(unsignedRender: boolean): S2SManifest {
  return { version: 'v1', capabilities: { unsignedRender } } as unknown as S2SManifest;
}

function note(fields: Partial<ParsedNote> = {}): ParsedNote {
  return {
    genesis: GENESIS,
    contentId: null,
    encryption: true,
    frontmatter: { cid: FRONTMATTER_CID },
    ...fields,
  } as unknown as ParsedNote;
}

function fakeCtx(): CliContext {
  return {
    config: { lit: { usageKey: 'k' }, ipfs: { primary: {} } },
    out: { json: false, log: vi.fn(), warn: vi.fn(), result: vi.fn() },
    rpcs: { L1: ['http://127.0.0.1:8545'], L2: ['http://127.0.0.1:8545'] },
    l1: {},
    l2: { readContract: vi.fn().mockResolvedValue(latestEntry) },
    l2Runner: { genericRead: vi.fn() },
    ensRegistry: EOA,
    protocolInfo: manifest(true),
    eoaAddress: EOA,
    ipfs: {
      fetchFromKubo: vi.fn().mockResolvedValue({ encryption: true }),
      addToKubo: vi.fn(),
      backupToProviders: vi.fn(
        async (cid: string, opts: { filecoin?: (cid: string) => Promise<unknown> } = {}) => {
          let filecoin: 'ok' | 'failed' | 'skipped' = 'skipped';
          if (opts.filecoin) {
            try {
              await opts.filecoin(cid);
              filecoin = 'ok';
            } catch {
              filecoin = 'failed';
            }
          }
          return { filebase: true, pinata: true, filecoin };
        },
      ),
      dagExport: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
    },
    signer: {},
    safeAuthorSigner: (safe: string) => fakeSafeAuthorSigner(safe),
    lit: {},
    authorRunner: vi.fn(),
  } as unknown as CliContext;
}

beforeEach(() => {
  vi.clearAllMocks();
  renderwithLitActions.mockResolvedValue({ success: true, cid: ROOT, path: '/note/' });
  createFilecoinStorage.mockResolvedValue(undefined);
  uploadTree.mockResolvedValue({ rootCid: 'ok', pieceCid: 'piece', copyCount: 2 });
});

describe('previewMode', () => {
  it('does not ask the gate for a publish', async () => {
    const ctx = fakeCtx();
    const choice = previewMode(
      { noteEncrypted: true, published: { encrypted: true } },
      true,
      manifest(true),
    );
    expect(choice).toEqual({ mode: 'publish' });
    expect(ctx.l2.readContract).not.toHaveBeenCalled();
  });

  it('does not ask the gate for a plaintext published version', async () => {
    const ctx = fakeCtx();
    const choice = previewMode(
      { noteEncrypted: true, published: { encrypted: false } },
      false,
      manifest(true),
    );
    expect(choice).toEqual({ mode: 'dev' });
    expect(ctx.l2.readContract).not.toHaveBeenCalled();
  });

  it('chooses preview for a ciphertext published version and reads no chain', async () => {
    const ctx = fakeCtx();
    const choice = previewMode(
      { noteEncrypted: true, published: { encrypted: true } },
      false,
      manifest(true),
    );
    expect(ctx.l2.readContract).not.toHaveBeenCalled();
    expect(choice).toEqual({ mode: 'preview' });
  });

  it('takes dev with the pin line when the capability is absent', async () => {
    const choice = previewMode(
      { noteEncrypted: true, published: { encrypted: true } },
      false,
      manifest(false),
    );
    expect(choice).toEqual({ mode: 'dev', notice: UNSIGNED_PREVIEW_NOTICE });
  });

  it('does not ask the gate when the version read failed', async () => {
    const ctx = fakeCtx();
    const choice = previewMode(
      { noteEncrypted: true, unreadable: { kind: 'failed', reason: 'the gateway read timed out' } },
      false,
      manifest(true),
    );
    expect(ctx.l2.readContract).not.toHaveBeenCalled();
    expect(choice).toEqual({
      mode: 'dev',
      notice: failedVersionNotice('the gateway read timed out', true),
    });
  });

  it('names a failed read even when the note is plaintext', async () => {
    const choice = previewMode(
      {
        noteEncrypted: false,
        unreadable: { kind: 'failed', reason: 'the gateway read timed out' },
      },
      false,
      manifest(true),
    );
    expect(choice).toEqual({
      mode: 'dev',
      notice: failedVersionNotice('the gateway read timed out', false),
    });
    expect(choice.notice).not.toContain('nothing was decrypted');
  });

  it('is silent when no version exists and the note is plaintext', async () => {
    const choice = previewMode(
      { noteEncrypted: false, unreadable: { kind: 'absent' } },
      false,
      manifest(true),
    );
    expect(choice).toEqual({ mode: 'dev' });
  });

  it('says no version exists when the note is ciphertext', async () => {
    const choice = previewMode(
      { noteEncrypted: true, unreadable: { kind: 'absent' } },
      false,
      manifest(true),
    );
    expect(choice).toEqual({ mode: 'dev', notice: absentVersionNotice() });
  });
});

describe('renderEncryption', () => {
  it('publishes this upload, so the local flag is used and the module is not read', async () => {
    const ctx = fakeCtx();
    const state = await renderEncryption(
      ctx,
      service,
      GENESIS,
      'note.md',
      note({ encryption: false }),
      true,
    );
    expect(state).toEqual({ noteEncrypted: false });
    expect(ctx.l2.readContract).not.toHaveBeenCalled();
  });

  it('previews the module latest entry even when the note records a different cid', async () => {
    const ctx = fakeCtx();
    const state = await renderEncryption(ctx, service, GENESIS, 'note.md', note(), false);
    expect(state).toEqual({ noteEncrypted: true, published: { encrypted: true } });
    expect(ctx.ipfs.fetchFromKubo).toHaveBeenCalledWith(LATEST);
    expect(ctx.ipfs.fetchFromKubo).not.toHaveBeenCalledWith(FRONTMATTER_CID);
  });

  it('follows the module to Lit when the module says ciphertext and the note is plaintext', async () => {
    const ctx = fakeCtx();
    const state = await renderEncryption(
      ctx,
      service,
      GENESIS,
      'note.md',
      note({ encryption: false }),
      false,
    );
    const choice = previewMode(state, false, manifest(true));
    expect(choice).toEqual({ mode: 'preview' });
  });

  it('names a failed read for a plaintext note instead of going silent', async () => {
    const ctx = fakeCtx();
    vi.mocked(ctx.l2.readContract).mockRejectedValue(new Error('rpc down'));
    const state = await renderEncryption(
      ctx,
      service,
      GENESIS,
      'note.md',
      note({ encryption: false }),
      false,
    );
    expect(state.unreadable).toEqual({
      kind: 'failed',
      reason: "the publication's latest entry could not be read (rpc down)",
    });
    const choice = previewMode(state, false, manifest(true));
    expect(choice.mode).toBe('dev');
    expect(choice.notice).toContain('latest entry could not be read');
    expect(choice.notice).not.toContain('nothing was decrypted');
  });
});

describe('renderContent', () => {
  it('passes the chosen preview mode to renderwithLitActions', async () => {
    const ctx = fakeCtx();
    await renderContent(
      ctx,
      service,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: false, offer: false },
      { noteEncrypted: true, published: { encrypted: true } },
    );
    expect(renderwithLitActions.mock.calls[0]?.[0]).toBe('preview');
    expect(ctx.l2.readContract).not.toHaveBeenCalled();
  });

  it('sends the gateway session to the actions that upload', async () => {
    const ctx = fakeCtx();
    (ctx.config as unknown as { gateway: Record<string, string> }).gateway = {
      url: 'https://gateway.example',
      token: 'tok',
    };

    await renderContent(
      ctx,
      service,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: true, offer: false },
      { noteEncrypted: true },
    );

    const args = renderwithLitActions.mock.calls[0] ?? [];
    expect(args[11]).toBe('https://gateway.example/kubo');
    expect(args[14]).toBe('Bearer tok');
    // The press action is told to check the proof against the Safe, not recover
    // it as an EOA signature.
    expect(args[16]).toBe('erc1271');
  });

  it('sends no gateway endpoint when the session is absent', async () => {
    const ctx = fakeCtx();

    await renderContent(
      ctx,
      service,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: true, offer: false },
      { noteEncrypted: true },
    );

    const args = renderwithLitActions.mock.calls[0] ?? [];
    expect(args[11]).toBeUndefined();
    expect(args[14]).toBeUndefined();
  });

  it('builds the preview URL on the preview gateway', async () => {
    const CID = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
    const ctx = fakeCtx();
    renderwithLitActions.mockResolvedValue({ success: true, cid: CID, path: '/note/' });
    const res = await renderContent(
      ctx,
      service,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: false, offer: false },
      { noteEncrypted: true, published: { encrypted: true } },
    );
    expect(res.previewUrl).toBe(`https://${CID}.preview.transport-union.dev/note/`);
  });

  it('passes publish unchanged, without asking the gate', async () => {
    const ctx = fakeCtx();
    await renderContent(
      ctx,
      service,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: true, offer: false },
      { noteEncrypted: true },
    );
    expect(renderwithLitActions.mock.calls[0]?.[0]).toBe('publish');
    expect(ctx.l2.readContract).not.toHaveBeenCalled();
  });

  it('backs up the publish root and archive, and warns that Filecoin is off', async () => {
    const ctx = fakeCtx();
    renderwithLitActions.mockResolvedValue({
      success: true,
      cid: ROOT,
      path: '/note/',
      maintainCache: { data: { cid: 'bafyarchive' } },
    });

    await renderContent(
      ctx,
      service,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: true, offer: false },
      { noteEncrypted: true },
    );

    expect(vi.mocked(ctx.ipfs.backupToProviders).mock.calls.map((call) => call[0])).toEqual([
      ROOT,
      'bafyarchive',
    ]);
    expect(ctx.out.warn).toHaveBeenCalledWith(
      'Filecoin not configured — render CIDs backed up to Filebase/Pinata only',
    );
    expect(createFilecoinStorage).not.toHaveBeenCalled();
  });

  it('does not back up a preview render', async () => {
    const ctx = fakeCtx();
    renderwithLitActions.mockResolvedValue({
      success: true,
      cid: ROOT,
      path: '/note/',
      maintainCache: { data: { cid: 'bafyarchive' } },
    });

    await renderContent(
      ctx,
      service,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: false, offer: false },
      { noteEncrypted: true, published: { encrypted: true } },
    );

    expect(ctx.ipfs.backupToProviders).not.toHaveBeenCalled();
    expect(ctx.out.warn).not.toHaveBeenCalledWith(
      'Filecoin not configured — render CIDs backed up to Filebase/Pinata only',
    );
  });

  it('uploads both CIDs to Filecoin with the publication and author Safes', async () => {
    const ctx = fakeCtx();
    (ctx.config as unknown as { filecoin: Record<string, string | undefined> }).filecoin = {
      sessionKeyFile: '/tmp/session-key.json',
      privateKey: undefined,
    };
    const serviceWithSafe = {
      ...service,
      getMultiSig: () => SAFE,
    } as unknown as PublicationService;
    renderwithLitActions.mockResolvedValue({
      success: true,
      cid: ROOT,
      path: '/note/',
      maintainCache: { data: { cid: 'bafyarchive' } },
    });
    createFilecoinStorage.mockResolvedValue({ uploadTree });

    await renderContent(
      ctx,
      serviceWithSafe,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: true, offer: false },
      { noteEncrypted: true },
    );

    await vi.waitFor(() => expect(uploadTree).toHaveBeenCalledTimes(2));
    expect(createFilecoinStorage).toHaveBeenCalledTimes(1);
    expect(ctx.ipfs.dagExport).toHaveBeenCalledWith(ROOT);
    expect(ctx.ipfs.dagExport).toHaveBeenCalledWith('bafyarchive');
    expect(uploadTree.mock.calls.map((call) => call[1])).toEqual([
      [SAFE, SAFE],
      [SAFE, SAFE],
    ]);
    expect(uploadTree.mock.calls.map((call) => call[2])).toEqual(['render-root', 'render-archive']);
  });

  it('prints the unreadable line and passes dev', async () => {
    const ctx = fakeCtx();
    await renderContent(
      ctx,
      service,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: false, offer: false },
      { noteEncrypted: true, unreadable: { kind: 'failed', reason: 'stale cid' } },
    );
    expect(renderwithLitActions.mock.calls[0]?.[0]).toBe('dev');
    expect(ctx.out.warn).toHaveBeenCalledWith(failedVersionNotice('stale cid', true));
  });

  it('does not print the line for a plaintext note with no version', async () => {
    const ctx = fakeCtx();
    await renderContent(
      ctx,
      service,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: false, offer: false },
      {
        noteEncrypted: false,
        unreadable: { kind: 'absent' },
      },
    );
    expect(renderwithLitActions.mock.calls[0]?.[0]).toBe('dev');
    expect(ctx.out.warn).not.toHaveBeenCalled();
  });

  it('prints the failure for a plaintext note whose version read failed', async () => {
    const ctx = fakeCtx();
    await renderContent(
      ctx,
      service,
      PUBLICATION,
      GENESIS,
      SAFE,
      { render: true, publish: false, offer: false },
      { noteEncrypted: false, unreadable: { kind: 'failed', reason: 'stale cid' } },
    );
    expect(renderwithLitActions.mock.calls[0]?.[0]).toBe('dev');
    expect(ctx.out.warn).toHaveBeenCalledWith(failedVersionNotice('stale cid', false));
  });
});

describe('publishedVersionEncryption', () => {
  it('reads the cid from the module latest entry, then fetches that item', async () => {
    const ctx = fakeCtx();
    const state = await publishedVersionEncryption(ctx, service, GENESIS, 'note.md');
    expect(ctx.l2.readContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: MODULE,
        functionName: 'getLatest',
        args: [GENESIS.toLowerCase()],
      }),
    );
    expect(ctx.ipfs.fetchFromKubo).toHaveBeenCalledWith(LATEST);
    expect(state).toEqual({ published: { encrypted: true } });
  });

  it('reports a module read failure instead of guessing', async () => {
    const ctx = fakeCtx();
    vi.mocked(ctx.l2.readContract).mockRejectedValue(new Error('rpc down'));
    const state = await publishedVersionEncryption(ctx, service, GENESIS, 'note.md');
    expect(state.published).toBeUndefined();
    expect(state.unreadable).toEqual({
      kind: 'failed',
      reason: expect.stringContaining('latest entry could not be read'),
    });
  });

  it('reports a genesis with no entry as absent, not failed', async () => {
    const ctx = fakeCtx();
    vi.mocked(ctx.l2.readContract).mockResolvedValue({ ...latestEntry, cid: '' });
    const state = await publishedVersionEncryption(ctx, service, GENESIS, 'note.md');
    expect(state.unreadable).toEqual({ kind: 'absent' });
    expect(ctx.ipfs.fetchFromKubo).not.toHaveBeenCalled();
  });

  it('reports the classified fetch failure for the module cid', async () => {
    const ctx = fakeCtx();
    vi.mocked(ctx.ipfs.fetchFromKubo).mockRejectedValue(
      new Error('Failed to fetch from IPFS: 404 Not Found'),
    );
    const state = await publishedVersionEncryption(ctx, service, GENESIS, 'note.md');
    expect(state.unreadable).toEqual({
      kind: 'failed',
      reason: expect.stringContaining('the cid the publication records does not resolve'),
    });
  });
});
