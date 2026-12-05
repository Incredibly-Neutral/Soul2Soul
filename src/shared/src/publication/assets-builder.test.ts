import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AssetsBuilder } from './assets-builder';
import { ConfigBuilder } from './config-builder';

// =============================================================================
// Helpers
// =============================================================================

function mockIPFS(): any {
  return {
    gateway: 'ipfs.mock',
    fetchFromKubo: vi.fn(),
    addToKubo: vi.fn().mockResolvedValue('new-cid-from-github'),
    dagPut: vi.fn(),
    dagGet: vi.fn().mockResolvedValue({ Links: [] }),
    uploadToPinata: vi.fn().mockResolvedValue('mock-pinata-hash'),
    pinCidRemote: vi.fn().mockResolvedValue(true),
    kuboPost: vi.fn().mockResolvedValue({ ok: true, json: () => ({}), text: () => '' }),
    mfsCp: vi.fn().mockResolvedValue(true),
    mfsFlush: vi.fn().mockResolvedValue({ ok: true, cid: 'flushed-root-cid' }),
    prepareTempMfs: vi.fn().mockResolvedValue('/tmp/mock'),
  };
}

function makeBuilder(ipfs?: any, token?: string): AssetsBuilder {
  return new AssetsBuilder(ipfs ?? mockIPFS(), token ?? 'mock-token');
}

/**
 * Helper: build a Links array for IPFS dag/get responses.
 */
function makeLinks(entries: Record<string, string>): any[] {
  return Object.entries(entries).map(([name, hash]) => ({
    Name: name,
    Hash: { '/': hash },
    Tsize: 100,
  }));
}

interface TreeEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
}

/**
 * A path-aware GitHub mock: contents listings come from `tree`, commits come
 * from `getSha`, and raw blobs come from `contents` keyed by repo-relative path.
 * Every constructed raw URL carries the SHA the builder resolved.
 */
function makeGitHubFetch(
  tree: Record<string, TreeEntry[]>,
  contents: Record<string, string>,
  getSha: () => string,
) {
  return vi.fn((url: string) => {
    if (url.includes('/commits/')) {
      return Promise.resolve(
        new Response(JSON.stringify({ sha: getSha() }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    if (url.includes('api.github.com/repos') && url.includes('/contents/')) {
      const match = /\/contents\/([^?]*)\?ref=/.exec(url);
      const path = match ? match[1] : '';
      return Promise.resolve(
        new Response(JSON.stringify(tree[path] ?? []), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    if (url.includes('raw.githubusercontent.com')) {
      const segments = url.split('/');
      const relativePath = segments.slice(6).join('/');
      const body = contents[relativePath] ?? 'content';
      return Promise.resolve(new Response(body, { status: 200 }));
    }
    return Promise.resolve(new Response('{}', { status: 200 }));
  });
}

/** Hash-only adds answer from `hashes`; a full add answers the same CID. */
function mockContentHashes(ipfs: any, hashes: Record<string, string>) {
  ipfs.addToKubo.mockImplementation(
    async (content: string | Blob, name: string, onlyHash?: boolean) => {
      const text = typeof content === 'string' ? content : await content.text();
      const cid = hashes[text] ?? `hash-of-${text}`;
      return onlyHash ? cid : cid || `added-${name}`;
    },
  );
}

function existingDag(ipfs: any, root: Record<string, string>, dirs: Record<string, Record<string, string>>) {
  ipfs.fetchFromKubo.mockResolvedValue({ assetsCid: 'existing-root' });
  ipfs.dagGet.mockImplementation((cid: string) => {
    if (cid === 'existing-root') return Promise.resolve({ Links: makeLinks(root) });
    if (dirs[cid]) return Promise.resolve({ Links: makeLinks(dirs[cid]) });
    return Promise.resolve({ Links: [] });
  });
}

describe('AssetsBuilder', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = makeGitHubFetch({}, {}, () => 'sha-one');
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ---------------------------------------------------------------------------
  // 1. Entry present in existing DAG but absent from GitHub → dropped
  // ---------------------------------------------------------------------------
  it('drops existing top-level entries absent from GitHub', async () => {
    const ipfs = mockIPFS();
    existingDag(ipfs, { 'old-dir': 'QmOldDir', 'still-there': 'QmStillThere' }, {});

    const builder = makeBuilder(ipfs);
    await builder.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
      'existing-config-cid',
    );

    const mfsCpCalls = (ipfs.mfsCp as any).mock.calls;
    const oldDirCalls = mfsCpCalls.filter(
      ([_cid, path]: [string, string]) => path === '/tmp/mock/old-dir',
    );
    expect(oldDirCalls).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // 2. Unchanged bytes → restored from the old DAG (no upload)
  // ---------------------------------------------------------------------------
  it('restores unchanged files from the old DAG via mfsCp', async () => {
    const ipfs = mockIPFS();
    existingDag(
      ipfs,
      { img: 'QmImgDir' },
      { QmImgDir: { 'logo.png': 'QmLogoOld' } },
    );
    mockContentHashes(ipfs, { 'old bytes': 'QmLogoOld' });

    vi.stubGlobal(
      'fetch',
      makeGitHubFetch(
        {
          assets: [{ name: 'img', path: 'assets/img', type: 'dir' }],
          'assets/img': [
            { name: 'logo.png', path: 'assets/img/logo.png', type: 'file' },
          ],
        },
        { 'assets/img/logo.png': 'old bytes' },
        () => 'sha-one',
      ),
    );

    const builder = makeBuilder(ipfs);
    await builder.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
      'existing-config-cid',
    );

    const mfsCpCalls = (ipfs.mfsCp as any).mock.calls;
    expect(mfsCpCalls).toContainEqual(['QmLogoOld', '/tmp/mock/img/logo.png']);

    // No full add for the unchanged file.
    const fullAdds = (ipfs.addToKubo as any).mock.calls.filter(
      ([_content, name, onlyHash]: [any, string, boolean]) =>
        name === 'logo.png' && onlyHash !== true,
    );
    expect(fullAdds).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // 3. Same name, changed bytes → new CID, new assetsCid
  // ---------------------------------------------------------------------------
  it('a changed file with the same name yields a new assetsCid', async () => {
    const ipfs = mockIPFS();
    existingDag(
      ipfs,
      { img: 'QmImgDir' },
      { QmImgDir: { 'logo.png': 'QmLogoOld' } },
    );
    mockContentHashes(ipfs, { 'new bytes': 'QmLogoNew' });
    ipfs.mfsFlush.mockResolvedValue({ ok: true, cid: 'root-after-push' });

    vi.stubGlobal(
      'fetch',
      makeGitHubFetch(
        {
          assets: [{ name: 'img', path: 'assets/img', type: 'dir' }],
          'assets/img': [
            { name: 'logo.png', path: 'assets/img/logo.png', type: 'file' },
          ],
        },
        { 'assets/img/logo.png': 'new bytes' },
        () => 'sha-one',
      ),
    );

    const builder = makeBuilder(ipfs);
    const result = await builder.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
      'existing-config-cid',
    );

    // The old child CID is NOT restored; the fetched bytes are added.
    const mfsCpCalls = (ipfs.mfsCp as any).mock.calls;
    expect(mfsCpCalls).not.toContainEqual(['QmLogoOld', '/tmp/mock/img/logo.png']);
    const fullAdds = (ipfs.addToKubo as any).mock.calls.filter(
      ([_content, name, onlyHash]: [any, string, boolean]) =>
        name === 'logo.png' && onlyHash !== true,
    );
    expect(fullAdds).toHaveLength(1);

    expect(result.cid).toBe('root-after-push');
    expect(result.cid).not.toBe('existing-root');
  });

  // ---------------------------------------------------------------------------
  // 4. ALWAYS_SYNC_FROM_GITHUB (js/css): always refetched from GitHub
  // ---------------------------------------------------------------------------
  it('always refetches js/css files from GitHub even when present in old DAG', async () => {
    const ipfs = mockIPFS();
    existingDag(
      ipfs,
      { js: 'QmJsDir' },
      { QmJsDir: { 'app.js': 'QmAppOld' } },
    );
    // Even if the hash matches, js/css must not be restored from the old DAG.
    mockContentHashes(ipfs, { 'same js': 'QmAppOld' });

    vi.stubGlobal(
      'fetch',
      makeGitHubFetch(
        {
          assets: [{ name: 'js', path: 'assets/js', type: 'dir' }],
          'assets/js': [
            { name: 'app.js', path: 'assets/js/app.js', type: 'file' },
          ],
        },
        { 'assets/js/app.js': 'same js' },
        () => 'sha-one',
      ),
    );

    const builder = makeBuilder(ipfs);
    await builder.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
      'existing-config-cid',
    );

    const mfsCpCalls = (ipfs.mfsCp as any).mock.calls;
    expect(mfsCpCalls).not.toContainEqual(['QmAppOld', '/tmp/mock/js/app.js']);

    const fullAdds = (ipfs.addToKubo as any).mock.calls.filter(
      ([_content, name, onlyHash]: [any, string, boolean]) =>
        name === 'app.js' && onlyHash !== true,
    );
    expect(fullAdds).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // 5. Non-sync top-level dirs are content-aware too (no wholesale copy)
  // ---------------------------------------------------------------------------
  it('restores an unchanged non-sync file from its old child CID, not the whole dir', async () => {
    const ipfs = mockIPFS();
    existingDag(
      ipfs,
      { 'static-assets': 'QmStatic' },
      { QmStatic: { 'bg.png': 'QmBg' } },
    );
    mockContentHashes(ipfs, { 'bg bytes': 'QmBg' });

    vi.stubGlobal(
      'fetch',
      makeGitHubFetch(
        {
          assets: [
            { name: 'static-assets', path: 'assets/static-assets', type: 'dir' },
          ],
          'assets/static-assets': [
            {
              name: 'bg.png',
              path: 'assets/static-assets/bg.png',
              type: 'file',
            },
          ],
        },
        { 'assets/static-assets/bg.png': 'bg bytes' },
        () => 'sha-one',
      ),
    );

    const builder = makeBuilder(ipfs);
    await builder.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
      'existing-config-cid',
    );

    const mfsCpCalls = (ipfs.mfsCp as any).mock.calls;
    expect(mfsCpCalls).toContainEqual(['QmBg', '/tmp/mock/static-assets/bg.png']);
    expect(mfsCpCalls).not.toContainEqual(['QmStatic', '/tmp/mock/static-assets']);
  });

  // ---------------------------------------------------------------------------
  // 6. Listings and blobs use the resolved SHA, never a branch URL
  // ---------------------------------------------------------------------------
  it('lists and fetches at the resolved SHA with no branch raw URL', async () => {
    const ipfs = mockIPFS();
    ipfs.fetchFromKubo.mockResolvedValue({});

    const shaFetch = makeGitHubFetch(
      {
        assets: [{ name: 'img', path: 'assets/img', type: 'dir' }],
        'assets/img': [
          { name: 'logo.png', path: 'assets/img/logo.png', type: 'file' },
        ],
      },
      { 'assets/img/logo.png': 'bytes' },
      () => 'deadbeef',
    );
    vi.stubGlobal('fetch', shaFetch);

    const builder = makeBuilder(ipfs);
    await builder.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
    );

    const urls = shaFetch.mock.calls.map(([url]: string[]) => url);
    const listingUrls = urls.filter((url) => url.includes('/contents/'));
    const rawUrls = urls.filter((url) => url.includes('raw.githubusercontent.com'));

    expect(listingUrls.length).toBeGreaterThan(0);
    for (const url of listingUrls) {
      expect(url).toContain('?ref=deadbeef');
    }
    expect(rawUrls).toContain(
      'https://raw.githubusercontent.com/owner/repo/deadbeef/assets/img/logo.png',
    );
    for (const url of urls) {
      expect(url).not.toContain('/main/');
      expect(url).not.toContain('?ref=main');
    }
  });

  // ---------------------------------------------------------------------------
  // 7. The branch head is resolved once per build, not once per request
  // ---------------------------------------------------------------------------
  it('resolves the branch head once per build', async () => {
    const ipfs = mockIPFS();
    ipfs.fetchFromKubo.mockResolvedValue({});

    const shaFetch = makeGitHubFetch(
      {
        assets: [{ name: 'img', path: 'assets/img', type: 'dir' }],
        'assets/img': [
          { name: 'a.png', path: 'assets/img/a.png', type: 'file' },
          { name: 'b.png', path: 'assets/img/b.png', type: 'file' },
        ],
      },
      { 'assets/img/a.png': 'a', 'assets/img/b.png': 'b' },
      () => 'one-sha',
    );
    vi.stubGlobal('fetch', shaFetch);

    const builder = makeBuilder(ipfs);
    await builder.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
    );

    const commitCalls = shaFetch.mock.calls.filter(([url]: string[]) =>
      url.includes('/commits/'),
    );
    expect(commitCalls).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // 8. A moved branch head is picked up on the next build
  // ---------------------------------------------------------------------------
  it('picks up a moved branch head on the next build', async () => {
    const ipfs = mockIPFS();
    ipfs.fetchFromKubo.mockResolvedValue({});

    let head = 'head-one';
    const shaFetch = makeGitHubFetch(
      {
        assets: [{ name: 'img', path: 'assets/img', type: 'dir' }],
        'assets/img': [
          { name: 'logo.png', path: 'assets/img/logo.png', type: 'file' },
        ],
      },
      { 'assets/img/logo.png': 'bytes' },
      () => head,
    );
    vi.stubGlobal('fetch', shaFetch);

    const builder = makeBuilder(ipfs);
    await builder.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
    );

    head = 'head-two';
    const second = await builder.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
    );

    expect(second.commitSha).toBe('head-two');
    const rawUrls = shaFetch.mock.calls
      .map(([url]: string[]) => url)
      .filter((url) => url.includes('raw.githubusercontent.com'));
    expect(rawUrls).toContain(
      'https://raw.githubusercontent.com/owner/repo/head-two/assets/img/logo.png',
    );
  });

  // ---------------------------------------------------------------------------
  // 9. Failure paths throw and never fall back to stale bytes
  // ---------------------------------------------------------------------------
  it('throws when the commits endpoint fails and issues no listing', async () => {
    const ipfs = mockIPFS();
    ipfs.fetchFromKubo.mockResolvedValue({ assetsCid: 'existing-root' });

    const failedFetch = vi.fn((url: string) => {
      if (url.includes('/commits/')) {
        return Promise.resolve(
          new Response(JSON.stringify({ message: 'boom' }), { status: 500 }),
        );
      }
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
    vi.stubGlobal('fetch', failedFetch);

    const builder = makeBuilder(ipfs);
    await expect(
      builder.buildAssets('owner', 'repo', 'main', 'test.soul2soul.eth', '0x1234', 'cfg'),
    ).rejects.toThrow(/Failed to get commit/);

    const listingCalls = failedFetch.mock.calls.filter(([url]: string[]) =>
      url.includes('/contents/'),
    );
    expect(listingCalls).toHaveLength(0);
  });

  it('throws when a blob fetch fails instead of restoring the old child', async () => {
    const ipfs = mockIPFS();
    existingDag(
      ipfs,
      { img: 'QmImgDir' },
      { QmImgDir: { 'logo.png': 'QmLogoOld' } },
    );

    const failedFetch = vi.fn((url: string) => {
      if (url.includes('/commits/')) {
        return Promise.resolve(new Response(JSON.stringify({ sha: 'sha-one' }), { status: 200 }));
      }
      const listingPath = url.split('?')[0];
      if (
        listingPath.endsWith('/contents/assets') ||
        listingPath.endsWith('/contents/assets/img')
      ) {
        const listing = listingPath.endsWith('/contents/assets')
          ? [{ name: 'img', path: 'assets/img', type: 'dir' }]
          : [{ name: 'logo.png', path: 'assets/img/logo.png', type: 'file' }];
        return Promise.resolve(new Response(JSON.stringify(listing), { status: 200 }));
      }
      if (url.includes('raw.githubusercontent.com')) {
        return Promise.resolve(
          new Response('missing', { status: 404, statusText: 'Not Found' }),
        );
      }
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
    vi.stubGlobal('fetch', failedFetch);

    const builder = makeBuilder(ipfs);
    await expect(
      builder.buildAssets('owner', 'repo', 'main', 'test.soul2soul.eth', '0x1234', 'cfg'),
    ).rejects.toThrow(/Failed to fetch file/);

    // The stale child was available but must not have been copied.
    expect(ipfs.mfsCp).not.toHaveBeenCalledWith('QmLogoOld', '/tmp/mock/img/logo.png');
  });

  // ---------------------------------------------------------------------------
  // 10. One commits call across buildAssets + a SHA-threaded buildConfig
  // ---------------------------------------------------------------------------
  it('resolves a single commit across buildAssets and buildConfig when the SHA is threaded', async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('/commits/')) {
        return Promise.resolve(new Response(JSON.stringify({ sha: 'shared-sha' }), { status: 200 }));
      }
      if (url.split('?')[0].endsWith('/contents/assets')) {
        return Promise.resolve(
          new Response(JSON.stringify([{ name: 'img', path: 'assets/img', type: 'dir' }]), {
            status: 200,
          }),
        );
      }
      if (url.split('?')[0].endsWith('/contents/assets/img')) {
        return Promise.resolve(
          new Response(
            JSON.stringify([{ name: 'logo.png', path: 'assets/img/logo.png', type: 'file' }]),
            { status: 200 },
          ),
        );
      }
      if (url.split('?')[0].endsWith('/contents/templates')) {
        return Promise.resolve(
          new Response(JSON.stringify([{ path: 'templates/post.hbs', type: 'file' }]), {
            status: 200,
          }),
        );
      }
      if (url.includes('raw.githubusercontent.com')) {
        if (url.endsWith('mapping.json')) {
          return Promise.resolve(
            new Response(JSON.stringify({ templateConfig: [], ripples: [] }), { status: 200 }),
          );
        }
        return Promise.resolve(new Response('bytes', { status: 200 }));
      }
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const ipfs = mockIPFS();
    ipfs.fetchFromKubo.mockResolvedValue({});

    const assets = new AssetsBuilder(ipfs, 'token');
    const { cid: assetsCid, commitSha } = await assets.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
    );

    const config = new ConfigBuilder(ipfs, 'token');
    await config.buildConfig(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
      assetsCid,
      undefined,
      undefined,
      undefined,
      commitSha,
    );

    const commitCalls = fetchMock.mock.calls.filter(([url]: string[]) =>
      url.includes('/commits/'),
    );
    expect(commitCalls).toHaveLength(1);

    const urls = fetchMock.mock.calls.map(([url]: string[]) => url);
    expect(
      urls.some((url) => url.includes('/shared-sha/assets/img/logo.png')),
    ).toBe(true);
    expect(
      urls.some((url) => url.includes('/shared-sha/templates/post.hbs')),
    ).toBe(true);
    expect(urls.some((url) => url.includes('/shared-sha/mapping.json'))).toBe(true);
  });

  // ---------------------------------------------------------------------------
  // 11. Returns the flushed root CID from mfsFlush
  // ---------------------------------------------------------------------------
  it('returns the flushed root CID from mfsFlush', async () => {
    const ipfs = mockIPFS();
    ipfs.fetchFromKubo.mockResolvedValue({});
    const builder = makeBuilder(ipfs);

    const result = await builder.buildAssets(
      'owner',
      'repo',
      'main',
      'test.soul2soul.eth',
      '0x1234',
      'existing-cid',
    );

    expect(result.cid).toBe('flushed-root-cid');
    expect(result.commitSha).toBe('sha-one');
    expect(ipfs.mfsFlush).toHaveBeenCalled();
  });
});
