/**
 * prep/main.ts — integrity containment (C4).
 *
 * Contract under test:
 *   - one contentId whose stored body fails the plaintextHash check must NOT
 *     abort the prep invocation: it is skipped with a contained trace record,
 *     and every other contentId in the batch still gets its jobs;
 *   - a non-integrity failure (e.g. content genuinely absent) keeps its
 *     pre-existing abort behaviour.
 *
 * Only the chain/IPFS/config edge is mocked — the real
 * fetchById → fetchItemById → readItemByEntry path runs.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as ethers from 'ethers5';

(globalThis as unknown as { ethers: unknown }).ethers = ethers;

vi.mock('../libs/evm', () => ({ evmRead: vi.fn() }));
vi.mock('../libs/ipfs.factory', () => ({ catFile: vi.fn() }));
vi.mock('../libs/ens.factory', () => ({ getDomainOwnerAndModules: vi.fn() }));
// Discovery needs the `publication_factory` record and refuses a null one.
vi.mock('../libs/protocol.factory', () => ({
  // The document carries the factory discovery asks; this is that one field.
  getManifest: vi.fn(async () => ({ moduleFactory: '0x' + '77'.repeat(20) })),
}));
vi.mock('../libs/helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../libs/helpers')>();
  return { ...actual, setRpcAuth: vi.fn() };
});
vi.mock('../render/config.ctrl', () => ({ getConfig: vi.fn(), getTaskConfig: vi.fn() }));

import { main } from './main';
import { evmRead } from '../libs/evm';
import { catFile } from '../libs/ipfs.factory';
import { getDomainOwnerAndModules } from '../libs/ens.factory';
import { getConfig, getTaskConfig } from '../render/config.ctrl';
import type { PrepInput } from '@s2s/soul2soul-shared/lit-actions';
// prep runs with the ambient ethers v5 global, so the integrity verdict CAN
// compute the EIP-712 digest and recover a signer. The stored item is therefore
// MINTED (public → digest = objectId → author signature): a hand-shaped
// objectId is a forgery the read path refuses.
import { buildSigningView } from '../../../../shared/dist/manuscript/identity/signing-view';
import { S2S_DOMAIN, S2S_TYPES } from '../../../../shared/dist/manuscript/types';

const FORGED_GENESIS = '0x' + '11'.repeat(32);
const GOOD_GENESIS = '0x' + '22'.repeat(32);
const FORGED_CID = 'bafyforged';
const GOOD_CID = 'bafygood';
const PUBLICATION = 'test.soul2soul.eth';
const AUTHOR_WALLET = new ethers.Wallet('0x' + '11'.repeat(32));
const AUTHOR = AUTHOR_WALLET.address;

const PLAINTEXT = JSON.stringify({ content: 'Hello', slug: 'hello', title: 'Hello' });
const PLAINTEXT_HASH = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(PLAINTEXT));
const FORGED_PLAINTEXT = JSON.stringify({ content: 'FORGED', slug: 'hello', title: 'Hello' });

/**
 * Mint the item the way the real mint does (public → EIP-712 digest = objectId →
 * author signature). `body` is swappable so the hash check can be exercised
 * without touching the signed `public` block.
 */
const item = (body: string, hash = PLAINTEXT_HASH) => {
  const pub = {
    specVersion: '1',
    author: AUTHOR,
    postType: 'post',
    mediaType: 'text/markdown',
    parent: '',
    position: '0',
    publication: PUBLICATION,
    locale: 'en',
    createdAt: 1700000000,
    tags: [] as string[],
    plaintextHash: hash,
  };
  const digest = ethers.utils._TypedDataEncoder.hash(
    S2S_DOMAIN as never,
    S2S_TYPES as never,
    buildSigningView(pub as never),
  );
  return {
    public: pub,
    objectId: digest,
    encryption: false,
    body,
  };
};

const input = (contentIds: string[]): PrepInput => ({
  publication: PUBLICATION,
  contentIds,
  endpoints: {
    ipfsGateway: 'https://ipfs.example',
    rpcs: { L1: ['https://rpc.l1'], L2: ['https://rpc.l2'] },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getDomainOwnerAndModules).mockResolvedValue({
    multisig: '0xms',
    configModule: '0xcfg',
    publicationModule: '0xpub',
  });
  vi.mocked(getConfig).mockResolvedValue({ mapping: {} });
  vi.mocked(getTaskConfig).mockResolvedValue({
    templateConfig: { reference: 'post', file: 'post.hbs', path: '/{slug}' },
    rippleConfigs: [],
  } as never);

  vi.mocked(evmRead).mockImplementation(((
    _chain: string,
    _address: string,
    _abi: unknown,
    fn: string,
    args?: unknown[],
  ): Promise<unknown> => {
    if (fn === 'getLatest') {
      const genesis = String((args ?? [])[0]);
      const cid = genesis === FORGED_GENESIS ? FORGED_CID : GOOD_CID;
      return Promise.resolve({
        genesis,
        author: AUTHOR_WALLET.address,
        cid,
        timestamp: 1700000000,
      });
    }
    // Later version: objectId is not anchored to the genesis (see item-integrity).
    if (fn === 'getVersionCount') return Promise.resolve(2);
    if (fn === 'getVersion') return Promise.resolve({ cid: '', timestamp: 0, tombstone: false });
    if (fn === 'getText') return Promise.resolve('');
    return Promise.reject(new Error(`unexpected evmRead: ${fn}`));
  }) as never);

  vi.mocked(catFile).mockImplementation(((gateway: string, cid: string) => {
    if (cid === FORGED_CID) return Promise.resolve(JSON.stringify(item(FORGED_PLAINTEXT)));
    if (cid === GOOD_CID) return Promise.resolve(JSON.stringify(item(PLAINTEXT)));
    return Promise.reject(new Error(`unexpected cat: ${cid}`));
  }) as never);
});

describe('prep — one forged item does not abort the batch', () => {
  it('skips the forged contentId, keeps the good one, and records the skip in trace', async () => {
    const result = await main(input([FORGED_GENESIS, GOOD_GENESIS]));

    if (!result.ok) throw new Error(`prep failed: ${result.error}`);
    const jobs = (result.data as { jobs: { id: string }[] }).jobs;
    expect(jobs.map((j) => j.id)).toEqual([GOOD_GENESIS]);

    const skipped = (result.trace as { skipped?: unknown[] }[]).find((t) => t.skipped)?.skipped as
      | { genesis: string; cid: string; reason: string }[]
      | undefined;
    expect(skipped).toHaveLength(1);
    expect(skipped?.[0].genesis).toBe(FORGED_GENESIS);
    expect(skipped?.[0].cid).toBe(FORGED_CID);
    expect(skipped?.[0].reason).toContain('hash-mismatch');
  });

  it('still fails the invocation when the content is genuinely absent', async () => {
    vi.mocked(evmRead).mockResolvedValue({
      genesis: GOOD_GENESIS,
      author: '0xauthor',
      cid: '',
      timestamp: 1700000000,
    } as never);

    const result = await main(input([GOOD_GENESIS]));

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(String(result.error)).toContain('not found');
  });
});

describe('prep — a publication whose module the factory cannot name', () => {
  it('refuses the invocation, naming the publication and the three modules', async () => {
    // The factory names no publication module for this Safe (a prediction with
    // no code, or a Safe created by an earlier factory). Discovery answers null
    // rather than inventing one, and prep must refuse rather than proceed
    // against a module it cannot identify.
    vi.mocked(getDomainOwnerAndModules).mockResolvedValue({
      multisig: '0x' + '11'.repeat(20),
      configModule: '0x' + '22'.repeat(20),
      publicationModule: null,
    } as never);

    const result = await main(input([GOOD_GENESIS]));

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toBe(
      `modules not found for '${PUBLICATION}' (multisig/config/publication)`,
    );
    // Nothing downstream of discovery ran: no item was ever read.
    expect(evmRead).not.toHaveBeenCalled();
  });
});

/**
 * prep — the removal path comes from the template, not from `/{slug}`.
 *
 * A publication whose post template renders at `/posts/{slug}/` publishes
 * `/posts/<slug>/`. A caller-side guess of `/<slug>` targets a page that does
 * not exist, so the removal silently matches nothing and the page stays live.
 * prep holds the config and the body, so it is the stage that knows the path.
 */
describe('prep — revoke removal targets the page the template renders', () => {
  const genesis = item(PLAINTEXT).objectId;

  it('emits the template-derived path for a caller-named revoke', async () => {
    vi.mocked(getTaskConfig).mockResolvedValue({
      templateConfig: { reference: 'post', file: 'post.hbs', path: '/posts/{slug}/' },
      rippleConfigs: [],
    } as never);

    const result = await main({ ...input([genesis]), revoke: [{ id: genesis }] });

    if (!result.ok) throw new Error(result.error);
    expect(result.data.jobs[0].path).toBe('/posts/hello/');
    expect(result.data.remove).toEqual([{ path: '/posts/hello/' }]);
  });

  it('falls back to the slug the caller supplies when the body has none', async () => {
    // A retracted item's stored body survives without its slug — the version
    // log tombstones it. Left to the body alone the path comes out as the
    // template itself, `/posts/{slug}/`, which no tree contains.
    vi.mocked(getTaskConfig).mockResolvedValue({
      templateConfig: { reference: 'post', file: 'post.hbs', path: '/posts/{slug}/' },
      rippleConfigs: [],
    } as never);
    const noSlug = JSON.stringify({ content: 'Hello', slug: '', title: 'Hello' });
    vi.mocked(catFile).mockImplementation((() =>
      Promise.resolve(
        JSON.stringify(item(noSlug, ethers.utils.keccak256(ethers.utils.toUtf8Bytes(noSlug)))),
      )) as never);

    const result = await main({
      ...input([genesis]),
      revoke: [{ id: genesis, slug: 'test2', locale: 'en', postType: 'post' }],
    });

    if (!result.ok) throw new Error(result.error);
    expect(result.data.jobs[0].path).toBe('/posts/{slug}/');
    expect(result.data.remove).toEqual([{ path: '/posts/test2/' }]);
  });

  it('targets the page of an encrypted note, whose body cannot say where it lives', async () => {
    // The failing case: the note is encrypted, so the stored body carries
    // ciphertext and no slug at all, and after `retract` the agreement is gone
    // so nothing decrypts it back. The caller supplies the slug; the template
    // still comes from the config, and together they name the live page.
    vi.mocked(getTaskConfig).mockResolvedValue({
      templateConfig: { reference: 'post', file: 'post.hbs', path: '/posts/{slug}/' },
      rippleConfigs: [],
    } as never);
    const encrypted = { ...item('ciphertext'), encryption: true };
    vi.mocked(catFile).mockImplementation((() =>
      Promise.resolve(JSON.stringify(encrypted))) as never);

    const result = await main({
      ...input([genesis]),
      revoke: [{ id: genesis, slug: 'test2', locale: 'en', postType: 'post' }],
    });

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toEqual([{ path: '/posts/test2/' }]);
  });

  it('removes nothing, and says so, when the id rendered no page', async () => {
    vi.mocked(getTaskConfig).mockResolvedValue({
      templateConfig: { reference: 'post', file: 'post.hbs', path: '/posts/{slug}/' },
      rippleConfigs: [],
    } as never);
    const absent = '0x' + '33'.repeat(32);

    const result = await main({ ...input([genesis]), revoke: [{ id: absent }] });

    if (!result.ok) throw new Error(result.error);
    expect(result.data.remove).toBeUndefined();
    expect(result.trace.join('\n')).toContain('nothing to remove');
  });
});

/**
 * prep — the init homepage job.
 *
 * The new-publication flow asks for a homepage with the literal content id
 * `init` (or an absent id defensively). Prep resolves the publication's `home`
 * template and emits one job for `/`; it never fetches a manuscript, an old
 * body, or ripples for it. Other ids in the same batch keep normal behaviour.
 */
describe('prep — init homepage job', () => {
  const homeTemplateConfig = { reference: 'home', file: 'home.hbs', path: '/' };
  const postTemplateConfig = { reference: 'post', file: 'post.hbs', path: '/{slug}' };

  beforeEach(() => {
    vi.mocked(getConfig).mockResolvedValue({
      mapping: { templateConfig: [homeTemplateConfig, postTemplateConfig], ripples: [] },
    } as never);
  });

  it('emits the init job from the home template without fetching a body', async () => {
    const result = await main(input(['init']));

    if (!result.ok) throw new Error(result.error);
    expect(result.data.jobs).toEqual([
      {
        id: 'init',
        templateConfig: homeTemplateConfig,
        path: '/',
        templateData: undefined,
        html: '',
      },
    ]);
    expect(evmRead).not.toHaveBeenCalled();
    expect(catFile).not.toHaveBeenCalled();
    expect(getTaskConfig).not.toHaveBeenCalled();
  });

  it('tolerates null and undefined content ids as init', async () => {
    const result = await main(input([null as never, undefined as never]));

    if (!result.ok) throw new Error(result.error);
    expect(result.data.jobs.map((j) => j.id)).toEqual(['init']);
  });

  it('keeps normal behavior for other ids in the same batch', async () => {
    const result = await main(input(['init', GOOD_GENESIS]));

    if (!result.ok) throw new Error(result.error);
    expect(result.data.jobs.map((j) => j.id)).toEqual(['init', GOOD_GENESIS]);
    expect(result.data.jobs[1].path).toBe('/hello');
    expect(evmRead).toHaveBeenCalled();
  });

  it('throws a clear string when the publication has no home template', async () => {
    vi.mocked(getConfig).mockResolvedValue({
      mapping: { templateConfig: [postTemplateConfig], ripples: [] },
    } as never);

    const result = await main(input(['init']));

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error).toContain("no templateConfig with reference 'home'");
    expect(evmRead).not.toHaveBeenCalled();
  });
});

