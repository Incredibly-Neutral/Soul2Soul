/**
 * update/main.ts — init homepage and root path handling.
 *
 * A job with the init identity (or a nullish id) writes the site root
 * `index.html`, not `//index.html`, and is gated/verified as `init`. Trailing
 * slashes on normal page paths collapse instead of producing double slashes,
 * while normal paths and traces stay the same.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as ethers from 'ethers5';

(globalThis as { ethers?: unknown }).ethers = ethers;

const mocks = vi.hoisted(() => ({
  prevEncoded: '',
  prevAliasesJson: '',
  gatewayUrls: [] as string[],
  config: {} as any,
  evmWriteResult: { success: true } as any,
  canPublish: true,
  hasAgreement: true,
  pages: {} as Record<string, string>,
}));

vi.mock('../libs/ens.factory', () => ({
  getDomainOwnerAndModules: vi.fn(async () => ({
    multisig: '0x' + '11'.repeat(20),
    configModule: '0x' + '22'.repeat(20),
    publicationModule: '0x' + '44'.repeat(20),
  })),
}));
vi.mock('../libs/protocol.factory', () => ({
  getManifest: vi.fn(async () => ({
    pkp: '0x' + '55'.repeat(20),
    ensRecords: '0x' + '66'.repeat(20),
    moduleFactory: '0x' + '77'.repeat(20),
  })),
}));
vi.mock('../render/config.ctrl', () => ({
  getConfig: vi.fn(async () => mocks.config),
}));
vi.mock('../libs/evm', () => ({
  evmChainId: vi.fn(async () => 8453),
  enableReadCache: vi.fn(),
  evmRead: vi.fn(async (_chain: string, _addr: string, _abi: unknown, method: string, args: any[]) => {
    if (method === 'getText' && args?.[1] === 'aliases') return mocks.prevAliasesJson;
    if (method === 'hasAgreement') return mocks.hasAgreement;
    return mocks.prevEncoded;
  }),
  evmWrite: vi.fn(async () => mocks.evmWriteResult),
  toHexString: (cid: string) => '0x' + cid,
}));
vi.mock('../libs/ipfs.factory', () => ({
  contenthashToIPFS: vi.fn(() => 'QmPrevRoot'),
}));
vi.mock('../libs/gates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../libs/gates')>();
  return {
    ...actual,
    canPublish: vi.fn(async () => mocks.canPublish),
    canReset: vi.fn(async () => true),
    isOutOfForce: vi.fn(async () => true),
  };
});
vi.mock('./verify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./verify')>();
  return {
    ...actual,
    verifyProvenance: vi.fn(async () => ({
      identifier: 'init',
      authorDid: null,
      canonicalization: 'JCS-RFC8785' as const,
      signed: true,
      sha256: 'deadbeef',
    })),
    // Real path gate (with the real hasAgreement read) wrapped so call history
    // stays observable in the existing test.
    verifyPathAvailable: vi.fn(actual.verifyPathAvailable),
  };
});

import { main } from './main';
import { verifyProvenance, verifyPathAvailable } from './verify';
import { canPublish } from '../libs/gates';

const gateway = 'http://gateway.test';
const PUB_MODULE = '0x' + '44'.repeat(20);
const RPC_L2 = 'http://rpc.l2';

const argsOf = (url: string): string[] =>
  (url.split('?')[1] ?? '')
    .split('&')
    .filter((p) => p.startsWith('arg='))
    .map((p) => decodeURIComponent(p.slice('arg='.length)));

const relOf = (mfsPath: string): string =>
  mfsPath.replace(/^\/temp-\d+/, '').replace(/\/{2,}/g, '/');

const pageHtml = (identifier: string): string =>
  `<html><head><script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    identifier,
    proof: {
      type: 'DataIntegrityProof',
      canonicalization: 'JCS-RFC8785',
      proofValue: '0x' + 'aa'.repeat(65),
    },
    encoding: { sha256: 'deadbeef' },
  })}</script></head><body>page</body></html>`;

const rootPageCps = (): string[][] =>
  mocks.gatewayUrls
    .filter((u) => u.includes('files/cp'))
    .map(argsOf)
    .filter((args) => relOf(args[1] ?? '') === '/index.html');

const baseInput = {
  publication: 'alice.soul2soul.eth',
  jobs: [] as any[],
  authorSafeAddress: '0x' + 'aa'.repeat(20),
  preview: false,
  endpoints: {
    ipfsGateway: gateway,
    rpcs: { L1: ['http://rpc.l1'], L2: [RPC_L2] },
  },
};

const makeSignature = async (): Promise<string> =>
  new ethers.Wallet('0x' + '11'.repeat(32)).signMessage('lit actions auth');

const job = (id: any, path: string, sourceId?: any) => ({
  id,
  ...(sourceId !== undefined ? { sourceId } : {}),
  templateConfig: path === '/' ? { reference: 'home', file: 'home.hbs', path: '/' } : { reference: 'post', file: 'post.hbs', path: '/{slug}' },
  html: 'QmRenderedHtml',
  path,
});

beforeEach(() => {
  mocks.gatewayUrls = [];
  mocks.prevEncoded = '';
  mocks.prevAliasesJson = '';
  mocks.config = {};
  mocks.evmWriteResult = { success: true };
  mocks.canPublish = true;
  mocks.hasAgreement = true;
  mocks.pages = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      mocks.gatewayUrls.push(url);
      const [arg = ''] = argsOf(url);
      if (url.includes('files/stat')) {
        if (/^\/temp-\d+$/.test(arg)) {
          return new Response(JSON.stringify({ Hash: 'QmNewRoot' }), { status: 200 });
        }
        return new Response(JSON.stringify({ Message: 'file does not exist' }), { status: 500 });
      }
      if (url.includes('files/ls')) {
        return new Response(JSON.stringify({ Entries: [] }), { status: 200 });
      }
      if (url.includes('files/read')) {
        const html = mocks.pages[relOf(arg)];
        if (html) return new Response(html, { status: 200 });
        return new Response(JSON.stringify({ Message: 'file does not exist' }), { status: 500 });
      }
      return new Response('{}', { status: 200 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const pageCps = (): string[][] =>
  mocks.gatewayUrls
    .filter((u) => u.includes('files/cp'))
    .map(argsOf)
    .filter((args) => !relOf(args[1] ?? '').startsWith('/assets'));

describe('evm-update — init homepage and root path', () => {
  it('writes the init job to root index.html and verifies/gates it as init', async () => {
    const result: any = await main({
      ...baseInput,
      jobs: [job('init', '/')],
      signature: await makeSignature(),
    });

    expect(result.ok).toBe(true);
    expect(pageCps()).toHaveLength(1);
    expect(relOf(pageCps()[0][1])).toBe('/index.html');
    expect(argsOf(mocks.gatewayUrls.find((u) => u.includes('files/cp'))!)[1]).not.toContain(
      '//index.html',
    );
    expect(result.trace.some((t: string) => t.includes('✓ index.html'))).toBe(true);
    expect(verifyProvenance).toHaveBeenCalledWith(
      'QmRenderedHtml',
      'init',
      '0x' + '55'.repeat(20),
      gateway,
      expect.any(Array),
      expect.any(Promise),
    );
    expect(verifyPathAvailable).toHaveBeenCalledWith(
      gateway,
      expect.stringMatching(/\/temp-\d+\/index\.html$/),
      'init',
      PUB_MODULE,
      [RPC_L2],
      null,
    );
  });

  it('normalizes a nullish init identity and treats index.html paths as the root', async () => {
    const result: any = await main({
      ...baseInput,
      jobs: [job(undefined, 'index.html')],
      signature: await makeSignature(),
    });

    expect(result.ok).toBe(true);
    expect(pageCps()).toHaveLength(1);
    expect(relOf(pageCps()[0][1])).toBe('/index.html');
    expect(verifyProvenance).toHaveBeenCalledWith(
      'QmRenderedHtml',
      'init',
      expect.any(String),
      gateway,
      expect.any(Array),
      expect.any(Promise),
    );
  });

  it('refuses to overwrite an occupied root under an active agreement', async () => {
    mocks.prevEncoded = '0xe30101701220' + 'ab'.repeat(32);
    mocks.pages = { '/index.html': pageHtml('0x' + '88'.repeat(32)) };
    mocks.hasAgreement = true;

    const result: any = await main({
      ...baseInput,
      jobs: [job('init', '/')],
      signature: await makeSignature(),
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('active agreement');
    expect(rootPageCps()).toHaveLength(0);
  });

  it('overwrites an occupied root whose existing agreement is not in force', async () => {
    mocks.prevEncoded = '0xe30101701220' + 'ab'.repeat(32);
    mocks.pages = { '/index.html': pageHtml('0x' + '88'.repeat(32)) };
    mocks.hasAgreement = false;

    const result: any = await main({
      ...baseInput,
      jobs: [job('init', '/')],
      signature: await makeSignature(),
    });

    expect(result.ok).toBe(true);
    expect(rootPageCps()).toHaveLength(1);
    expect(relOf(rootPageCps()[0][1])).toBe('/index.html');
  });

  it('refreshes an existing init root without asking canPublish', async () => {
    mocks.prevEncoded = '0xe30101701220' + 'ab'.repeat(32);
    mocks.pages = { '/index.html': pageHtml('init') };
    mocks.canPublish = false;

    const result: any = await main({
      ...baseInput,
      jobs: [job('init', '/')],
      signature: await makeSignature(),
    });

    expect(result.ok).toBe(true);
    expect(canPublish).not.toHaveBeenCalled();
    expect(result.trace.some((t: string) => t.includes('refresh: index.html'))).toBe(true);
    expect(rootPageCps()).toHaveLength(1);
  });

  it('collapses a trailing slash on a normal page path without changing its trace', async () => {
    const result: any = await main({
      ...baseInput,
      jobs: [job('0x' + '33'.repeat(32), '/hello-world/')],
      signature: await makeSignature(),
    });

    expect(result.ok).toBe(true);
    expect(pageCps()).toHaveLength(1);
    expect(relOf(pageCps()[0][1])).toBe('/hello-world/index.html');
    expect(result.trace.some((t: string) => t.includes('✓ /hello-world/index.html'))).toBe(true);
    expect(verifyProvenance).toHaveBeenCalledWith(
      'QmRenderedHtml',
      '0x' + '33'.repeat(32),
      '0x' + '55'.repeat(20),
      gateway,
      expect.any(Array),
      expect.any(Promise),
    );
  });
});
