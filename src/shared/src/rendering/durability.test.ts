import { describe, it, expect, vi } from 'vitest';
import { backupRenderCids } from './durability';

type BackupResult = {
  filebase: boolean;
  pinata: boolean;
  filecoin: 'ok' | 'mismatch' | 'failed' | 'skipped';
};

/** A fake that runs the injected Filecoin leg the way the real method does. */
function fakeIpfs() {
  const backupToProviders = vi.fn(
    async (cid: string, opts: any): Promise<BackupResult> => {
      let filecoin: BackupResult['filecoin'] = 'skipped';
      if (opts?.filecoin) {
        try {
          await opts.filecoin(cid);
          filecoin = 'ok';
        } catch {
          filecoin = 'failed';
        }
      }
      return { filebase: true, pinata: true, filecoin };
    },
  );
  return { backupToProviders };
}

describe('backupRenderCids', () => {
  it('backs up both the site root and the archive on a publish envelope', async () => {
    const ipfs = fakeIpfs();
    const filecoin = vi.fn(async (_cid: string) => ({ rootCid: 'ok' }));

    backupRenderCids(
      ipfs,
      { cid: 'bafyroot', maintainCache: { data: { cid: 'bafyarchive' } } },
      { filecoin },
    );

    await vi.waitFor(() => expect(ipfs.backupToProviders).toHaveBeenCalledTimes(2));
    expect(ipfs.backupToProviders.mock.calls.map((c) => c[0])).toEqual([
      'bafyroot',
      'bafyarchive',
    ]);
    await vi.waitFor(() => expect(filecoin).toHaveBeenCalledTimes(2));
    expect(filecoin.mock.calls.map((c) => c[0])).toEqual(['bafyroot', 'bafyarchive']);
  });

  it('backs up once when the archive CID is the root CID', async () => {
    const ipfs = fakeIpfs();
    const filecoin = vi.fn(async (_cid: string) => undefined);

    backupRenderCids(
      ipfs,
      { cid: 'bafysame', maintainCache: { data: { cid: 'bafysame' } } },
      { filecoin },
    );

    await vi.waitFor(() => expect(ipfs.backupToProviders).toHaveBeenCalledTimes(1));
    expect(ipfs.backupToProviders.mock.calls[0][0]).toBe('bafysame');
    expect(filecoin).toHaveBeenCalledTimes(1);
  });

  it('backs up the archive alone when a failed render carries only maintainCache', async () => {
    const ipfs = fakeIpfs();

    backupRenderCids(ipfs, { maintainCache: { data: { cid: 'bafyarchive' } } });

    await vi.waitFor(() => expect(ipfs.backupToProviders).toHaveBeenCalledTimes(1));
    expect(ipfs.backupToProviders.mock.calls[0][0]).toBe('bafyarchive');
  });

  it('is a no-op for a preview / no-CID envelope', async () => {
    const ipfs = fakeIpfs();

    backupRenderCids(ipfs, { cid: null, maintainCache: null });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ipfs.backupToProviders).not.toHaveBeenCalled();
  });

  it('does not throw when the Filecoin leg rejects, and warns', async () => {
    const ipfs = fakeIpfs();
    const onWarn = vi.fn();
    const filecoin = vi.fn(async (_cid: string) => {
      throw new Error('synapse down');
    });

    expect(() =>
      backupRenderCids(ipfs, { cid: 'bafyroot' }, { filecoin, onWarn }),
    ).not.toThrow();

    await vi.waitFor(() => expect(onWarn).toHaveBeenCalled());
    expect(onWarn.mock.calls[0][0]).toContain('filecoin (failed)');
  });
});
