// ============================================================================
// The actions a publication runs are the ones its own pin names.
//
// The protocol's current document is not the publication's: a release reaches a
// publication when its `manifest_version` record moves, and a render that reads
// the current version dispatches whatever was live before the release. These
// cover the three answers — pinned elsewhere, pinned to the current version, no
// pin at all — and the cache, so one command asks the chain once.
// ============================================================================

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getManifest } = vi.hoisted(() => ({ getManifest: vi.fn() }));

vi.mock('@s2s/soul2soul-shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@s2s/soul2soul-shared')>();
  return { ...actual, getManifest };
});

import { manifestFor, type CliContext } from '../src/core/context';
import type { PublicationService } from '../src/core/service';

const CURRENT = {
  version: '0.1.3',
  litActions: { prep: 'QmCurrentPrep', render: 'QmCurrentRender', update: 'QmCurrentUpdate' },
} as unknown as CliContext['protocolInfo'];

const PINNED = {
  version: '0.1.4',
  litActions: { prep: 'QmPinnedPrep', render: 'QmPinnedRender', update: 'QmPinnedUpdate' },
} as unknown as CliContext['protocolInfo'];

const warn = vi.fn();
const currentCtx = { l1: {}, l2: {}, protocolInfo: CURRENT, out: { warn } } as unknown as CliContext;
const forcedCtx = {
  ...currentCtx,
  manifestVersion: 'd.0.20',
} as unknown as CliContext;

const serviceWith = (manifestVersion: string | undefined) =>
  ({ manifestVersion, subdomain: 'test' }) as unknown as PublicationService;

describe('manifestFor', () => {
  beforeEach(() => vi.clearAllMocks());


  it('reads the version the publication pins, not the current document', async () => {
    getManifest.mockResolvedValue(PINNED);

    const manifest = await manifestFor(currentCtx, serviceWith('0.1.4'));

    expect(getManifest).toHaveBeenCalledWith(currentCtx.l1, currentCtx.l2, '0.1.4');
    expect(manifest.litActions.prep).toBe('QmPinnedPrep');
  });

  it('asks once for a publication, then answers from the service', async () => {
    getManifest.mockResolvedValue(PINNED);
    const service = serviceWith('0.1.4');

    await manifestFor(currentCtx, service);
    await manifestFor(currentCtx, service);

    expect(getManifest).toHaveBeenCalledTimes(1);
  });

  it('keeps the current document when the pin names it', async () => {
    const manifest = await manifestFor(currentCtx, serviceWith('0.1.3'));

    expect(getManifest).not.toHaveBeenCalled();
    expect(manifest).toBe(CURRENT);
  });

  it('keeps the current document when the publication pins nothing', async () => {
    const manifest = await manifestFor(currentCtx, serviceWith(undefined));

    expect(getManifest).not.toHaveBeenCalled();
    expect(manifest).toBe(CURRENT);
  });

  it('runs the current document, loudly, when the module does not carry the pin', async () => {
    getManifest.mockRejectedValue(new Error('VersionNotFound(string version) (d.0.4)'));

    const manifest = await manifestFor(currentCtx, serviceWith('d.0.4'));

    expect(manifest).toBe(CURRENT);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("pins manifest version 'd.0.4'"));
  });

  it('returns the forced document without reading the publication pin', async () => {
    const service = serviceWith('d.0.21');

    const manifest = await manifestFor(forcedCtx, service);

    expect(manifest).toBe(CURRENT);
    expect(getManifest).not.toHaveBeenCalled();
    expect(service.pinnedManifest).toBeUndefined();
  });

  it('warns when the forced version differs from the publication pin', async () => {
    await manifestFor(forcedCtx, serviceWith('d.0.21'));

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("--manifest-version d.0.20 overrides the version test pins ('d.0.21')"),
    );
  });

  it('stays quiet when the pin already names the forced version', async () => {
    const manifest = await manifestFor(forcedCtx, serviceWith('d.0.20'));

    expect(manifest).toBe(CURRENT);
    expect(getManifest).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
