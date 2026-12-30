// ============================================================================
// Automatic author-tree writes after a landed offer.
//
// The pure mapping/filter rules are asserted directly, and the two offer paths
// (`authorWrite` with `offer: true` and `offerContent`) run against an in-memory
// tree DAG and record map. The publication service, author Safe state, drafts
// seam and render action are fakes; no test reaches a network, chain or Lit.
// ============================================================================

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUTHOR_TREE_FORMAT,
  buildAuthorTree,
  buildContentItem,
  noOpEncrypt,
  parseMarkdownNote,
  readAuthorTree,
  type AnyS2SContentItem,
  type ParsedNote,
} from '@s2s/soul2soul-shared';

const hoisted = vi.hoisted(() => ({
  serviceState: { configModule: undefined as Address | undefined },
  order: [] as string[],
  makeOffer: vi.fn(),
  renderwithLitActions: vi.fn(),
}));

vi.mock('../src/core/author-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/author-safe')>();
  return {
    ...actual,
    authorSafeState: vi.fn(),
    createAuthorWriteRunner: vi.fn(),
    givenSafeInUse: vi.fn(() => null),
  };
});

vi.mock('../src/core/service', () => ({
  PublicationService: {
    init: vi.fn(() =>
      Promise.resolve({
        subdomain: 'subdomain-different',
        configModule: hoisted.serviceState.configModule,
        publicationModule: '0x00000000000000000000000000000000000000b2',
        manifestVersion: undefined,
        getMultiSig: () => '0x00000000000000000000000000000000000000b1',
        makeOffer: (...args: unknown[]) => {
          hoisted.order.push('offer');
          return Promise.resolve(hoisted.makeOffer(...args) as string);
        },
      }),
    ),
  },
}));

vi.mock('@s2s/soul2soul-shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@s2s/soul2soul-shared')>();
  return { ...actual, renderwithLitActions: hoisted.renderwithLitActions };
});

import { authorWrite, offerContent } from '../src/core/author';
import { authorSafeState } from '../src/core/author-safe';
import type { CliContext } from '../src/core/context';
import type { DraftsSeam } from '../src/core/drafts';
import type { RecordsCall } from '../src/core/author-records';
import {
  buildOfferItemView,
  collectionDefinitionsFromConfig,
  collectionMatches,
  matchingCollectionSlugs,
  recordOfferedItemInTree,
  type OfferTreeDeps,
} from '../src/core/offer-tree';
import {
  mergeAuthorTree,
  parseTreeRecord,
  serialiseTreeRecord,
  TREE_KEY,
  type TreeRecord,
} from '../src/core/tree';
import { fakeSafeAuthorSigner } from './helpers/safe-author';

const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;
const EOA = '0x1111111111111111111111111111111111111111' as Address;
const DRAFTS_MODULE = '0x0000000000000000000000000000000000000011' as Address;
const FACTORY = '0xC70eEA1E873DDa4D260f080e3b1698fBC8BD9f2E' as Address;
const CONFIG_MODULE = '0x00000000000000000000000000000000000000c1' as Address;
const TREE_MODULE = '0x0000000000000000000000000000000000000022' as Address;
const RPC = 'http://127.0.0.1:8545';
const PUBLICATION = 'test.soul2soul.eth';
const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const OWNER = privateKeyToAccount(PRIVATE_KEY).address;
const CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
const CONFIG_CID = 'bafyconfig';
const GIVEN_CID = 'bafy--given';
const RECORDED_CID = 'bafyrecorded';
const GENESIS = '0x' + 'cd'.repeat(32);
const OBJECT_ID = '0x' + 'ab'.repeat(32);
const FIXED_NOW = 1767000000;

const CONFIG = {
  mapping: {
    templateConfig: [
      {
        reference: 'post',
        collections: [
          { slug: 'posts', filters: [{ postType: 'post' }] },
          { slug: 'featured', filters: [{ tags: 'featured' }] },
        ],
      },
      {
        reference: 'home',
        collections: [
          { slug: 'posts', filters: [{ locale: 'fr' }] },
          { slug: 'all', filters: [] },
          { slug: 'never', filters: [{ postType: 'page' }] },
        ],
      },
    ],
  },
};

function fakeSeam(): DraftsSeam {
  return {
    readEnabled: () =>
      Promise.resolve({
        modules: [DRAFTS_MODULE],
        byRole: { drafts: [DRAFTS_MODULE] },
        drafts: DRAFTS_MODULE,
      }),
    readModuleSafe: () => Promise.resolve(SAFE),
    readFactory: () => Promise.resolve({ factory: FACTORY, drafts: null }),
    readCount: () => Promise.resolve(1n),
    readPage: () => Promise.resolve([]),
    readVersionCount: () => Promise.resolve(1n),
    readLabel: () => Promise.resolve(''),
  };
}

const labelDeps = {
  readOwners: () => Promise.resolve({ owners: [OWNER], threshold: 1 }),
};

interface MemoryDag {
  nodes: Map<string, unknown>;
  puts: { content: string; name: string }[];
  get(cid: string): Promise<unknown>;
  put(content: string, name: string): Promise<string>;
}

function memoryDag(): MemoryDag {
  const nodes = new Map<string, unknown>();
  const puts: { content: string; name: string }[] = [];
  let count = 0;
  return {
    nodes,
    puts,
    put(content, name) {
      count += 1;
      const cid = `bafydag${String(count).padStart(6, '0')}`;
      nodes.set(cid, JSON.parse(content));
      puts.push({ content, name });
      hoisted.order.push('tree');
      return Promise.resolve(cid);
    },
    get(cid) {
      const node = nodes.get(cid);
      if (node === undefined) return Promise.reject(new Error(`missing node ${cid}`));
      return Promise.resolve(node);
    },
  };
}

interface TreeHarness {
  dag: MemoryDag;
  deps: Partial<OfferTreeDeps>;
  record: { value: string | null };
  recordWrites: string[];
  pins: { cid: string; content: unknown; publication: string | null }[];
  fetchConfig: ReturnType<typeof vi.fn>;
  setTreeRecord(value: string): void;
}

function treeHarness(
  options: {
    config?: unknown;
    configRecord?: string | null;
    existingRecord?: string | null;
    owners?: { owners: Address[]; threshold: number };
    failResolve?: boolean;
    failWrite?: boolean;
  } = {},
): TreeHarness {
  const dag = memoryDag();
  const record = { value: options.existingRecord ?? null };
  const recordWrites: string[] = [];
  const pins: { cid: string; content: unknown; publication: string | null }[] = [];
  const configRecord = options.configRecord === undefined ? CONFIG_CID : options.configRecord;
  const config = options.config === undefined ? CONFIG : options.config;
  const fetchConfig = vi.fn(() => Promise.resolve(config));
  const genericTx = vi.fn((...args: unknown[]) => {
    const method = args[2];
    if (method === 'setRecord') {
      if (options.failWrite) return Promise.reject(new Error('rpc write failed'));
      const callArgs = args[3] as [string, string];
      hoisted.order.push('tree-write');
      recordWrites.push(callArgs[1]);
      if (callArgs[0] === TREE_KEY) record.value = callArgs[1];
      return Promise.resolve('0x' + '77'.repeat(32));
    }
    return Promise.resolve('0x' + '88'.repeat(32));
  });
  const deps: Partial<OfferTreeDeps> = {
    resolveModule: () =>
      options.failResolve
        ? Promise.reject(new Error('missing records module'))
        : Promise.resolve(TREE_MODULE),
    readRecord: ({ module, key }) => {
      if (key === 'config' && module === CONFIG_MODULE) return Promise.resolve(configRecord);
      if (key === TREE_KEY && module === TREE_MODULE) return Promise.resolve(record.value);
      return Promise.resolve(null);
    },
    readOwners: () => Promise.resolve(options.owners ?? { owners: [OWNER], threshold: 1 }),
    openRunner: () => Promise.resolve({ genericTx }),
    fetchConfig,
    dagGet: (_ctx, cid) => dag.get(cid),
    dagPut: (_ctx, content, name) => dag.put(content, name),
    pin: (_ctx, request) => {
      pins.push({ cid: request.cid, content: request.content, publication: request.publication });
    },
    now: () => FIXED_NOW,
  };
  return {
    dag,
    deps,
    record,
    recordWrites,
    pins,
    fetchConfig,
    setTreeRecord(value: string) {
      record.value = value;
    },
  };
}

interface Fakes {
  ctx: CliContext;
  addToKubo: ReturnType<typeof vi.fn>;
  fetchFromKubo: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  genericTx: ReturnType<typeof vi.fn>;
}

function fakeCtx(storedItem?: unknown): Fakes {
  const genericTx = vi.fn((...args: unknown[]) => {
    if (args[2] === 'append') hoisted.order.push('append');
    return Promise.resolve('0x' + '33'.repeat(32));
  });
  const addToKubo = vi.fn(() => Promise.resolve(CID));
  const fetchFromKubo = vi.fn(() => Promise.resolve(storedItem));
  const log = vi.fn();
  const warn = vi.fn();
  const KUBO = { provider: 'kubo', url: 'https://gw.test' };
  const ctx = {
    config: {
      lit: { usageKey: 'k' },
      filecoin: {},
      ipfs: { entries: [KUBO], primary: KUBO },
      privateKey: PRIVATE_KEY,
    },
    out: { json: false, log, warn, result: vi.fn() },
    rpcs: { L1: [RPC], L2: [RPC] },
    l1: {},
    l2: { readContract: vi.fn(() => Promise.resolve({ cid: null })), simulateContract: vi.fn() },
    l2Runner: { genericRead: vi.fn() },
    ensRegistry: EOA,
    protocolInfo: {
      pkp: '0x' + '44'.repeat(48),
      version: 'v1',
      capabilities: { unsignedRender: true },
    },
    eoaAddress: EOA,
    lit: {},
    ipfs: {
      addToKubo,
      fetchFromKubo,
      dagGet: vi.fn(),
      dagPut: vi.fn(),
      dagExport: vi.fn(() => Promise.resolve(new Uint8Array([1, 2, 3]))),
      backupToProviders: vi.fn(() =>
        Promise.resolve({ filebase: false, pinata: false, filecoin: 'skipped' }),
      ),
    },
    safeAuthorSigner: (safe: string) => fakeSafeAuthorSigner(safe),
    authorRunner: () => Promise.resolve({ genericTx }),
  } as unknown as CliContext;
  return { ctx, addToKubo, fetchFromKubo, log, warn, genericTx };
}

function note(extra: string[] = [], encrypted = false): string {
  const dir = mkdtempSync(join(tmpdir(), 's2s-offer-tree-'));
  dirs.push(dir);
  const path = join(dir, 'note.md');
  writeFileSync(
    path,
    [
      '---',
      'title: Hello',
      'slug: hello',
      'post_type: post',
      'locale: en',
      'tags: [featured]',
      `encrypted: ${String(encrypted)}`,
      ...extra,
      '---',
      '',
      '# Hello',
      '',
      'body',
    ].join('\n'),
  );
  return path;
}

function requireTreeRecord(raw: string | null): TreeRecord {
  const record = parseTreeRecord(raw);
  if (record === null) throw new Error('no tree record');
  return record;
}

const dirs: string[] = [];

beforeEach(() => {
  hoisted.order.length = 0;
  hoisted.serviceState.configModule = CONFIG_MODULE;
  hoisted.makeOffer.mockReset();
  hoisted.makeOffer.mockImplementation(() => Promise.resolve('0x' + 'ff'.repeat(32)));
  hoisted.renderwithLitActions.mockReset();
  hoisted.renderwithLitActions.mockImplementation(() => {
    hoisted.order.push('render');
    return Promise.resolve({ success: true, cid: 'bafyroot', path: '/hello/', trace: [] });
  });
  vi.mocked(authorSafeState).mockResolvedValue({
    address: SAFE,
    eoa: EOA,
    salt: null,
    safeSource: 'derived',
    chain: 'base',
    deployed: true,
  });
});

afterEach(() => {
  vi.clearAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('publication collection mapping', () => {
  it('lifts collection definitions from every templateConfig entry, unioning their slugs', () => {
    const defs = collectionDefinitionsFromConfig(CONFIG);
    expect(defs?.map((entry) => entry.slug)).toEqual([
      'posts',
      'featured',
      'posts',
      'all',
      'never',
    ]);
  });

  it('matches scalar equality, array includes, every filter object, and empty filters', () => {
    const view = { postType: 'post', locale: 'en', tags: ['featured', 'other'] };

    expect(collectionMatches(view, { filters: undefined })).toBe(true);
    expect(collectionMatches(view, { filters: [] })).toBe(true);
    expect(collectionMatches(view, { filters: [{}] })).toBe(true);
    expect(collectionMatches(view, { filters: [{ postType: 'post' }] })).toBe(true);
    expect(collectionMatches(view, { filters: [{ tags: 'featured' }] })).toBe(true);
    expect(collectionMatches(view, { filters: [{ tags: 'missing' }] })).toBe(false);
    expect(collectionMatches(view, { filters: [{ postType: 'post', locale: 'fr' }] })).toBe(false);
    expect(collectionMatches(view, { filters: [{ postType: 'post' }, { tags: 'featured' }] })).toBe(
      true,
    );
    expect(collectionMatches(view, { filters: [{ postType: 'post' }, { locale: 'fr' }] })).toBe(
      false,
    );
  });

  it('unions slugs across templateConfig entries, dedupes, and includes a slug when any definition matches', () => {
    const view = { postType: 'post', locale: 'en', tags: ['featured'] };
    const defs = collectionDefinitionsFromConfig(CONFIG);
    expect(defs).not.toBeNull();
    const slugs = matchingCollectionSlugs(defs ?? [], view);
    expect(slugs).toEqual(['posts', 'featured', 'all']);
  });

  it('refuses malformed filters and label filters the way press refuses label', () => {
    const view = { postType: 'post', locale: 'en', tags: ['featured'] };

    expect(() => collectionMatches(view, { filters: [{ postType: 'post' }, null] })).toThrow(
      'plain objects',
    );
    expect(() => collectionMatches(view, { filters: 'post' })).toThrow('must be an array');
    expect(() => collectionMatches(view, { filters: [{ label: 'public-name' }] })).toThrow('label');
    expect(() =>
      matchingCollectionSlugs(
        [
          { slug: 'posts', filters: [{ postType: 'post' }] },
          { slug: 'broken', filters: [{ label: 'public-name' }] },
        ],
        view,
      ),
    ).toThrow('label');
  });

  it('returns no slugs when nothing matches', () => {
    const defs = [
      { slug: 'posts', filters: [{ postType: 'post' }] },
      { slug: 'featured', filters: [{ tags: 'featured' }] },
      { slug: 'never', filters: [{ postType: 'page' }] },
    ];
    expect(matchingCollectionSlugs(defs, { postType: 'page', tags: [] })).toEqual(['never']);
    expect(matchingCollectionSlugs(defs, { postType: 'other', tags: [] })).toEqual([]);
  });

  it('treats a missing or malformed mapping as unreadable config', () => {
    expect(collectionDefinitionsFromConfig(undefined)).toBeNull();
    expect(collectionDefinitionsFromConfig([])).toBeNull();
    expect(collectionDefinitionsFromConfig({})).toBeNull();
    expect(collectionDefinitionsFromConfig({ mapping: {} })).toBeNull();
    expect(collectionDefinitionsFromConfig({ mapping: { templateConfig: 'no' } })).toBeNull();
    expect(collectionDefinitionsFromConfig({ mapping: { templateConfig: [] } })).toEqual([]);
  });

  it('builds the same flat fields the press body exposes, with title/slug/custom when known', async () => {
    const parsed = await parseMarkdownNote(
      '---\ntitle: Hello\nslug: hello\nencrypted: false\n---\n# Hello',
      'note.md',
    );
    const item = await buildContentItem(
      {
        specVersion: '2',
        postType: 'post',
        mediaType: 'text/markdown',
        parent: '0',
        position: '0',
        publication: 'test',
        locale: 'en',
        creationDate: 10,
        modifiedDate: 20,
        base: 'hello',
        tags: ['featured'],
        attributes: { featured: true },
      },
      { title: 'Hello', slug: 'hello', content: 'body', custom: { a: 1 } },
      noOpEncrypt,
      SAFE,
    );
    const view = buildOfferItemView({
      contentItem: item,
      objectId: item.objectId,
      cid: CID,
      parsed,
    });
    expect(view).toMatchObject({
      id: item.objectId,
      author: SAFE,
      locale: 'en',
      parent: '0',
      position: '0',
      postType: 'post',
      creationDate: '10',
      modifiedDate: '20',
      tags: ['featured'],
      attributes: { featured: true },
      publication: 'test',
      base: 'hello',
      title: 'Hello',
      slug: 'hello',
      custom: { a: 1 },
    });
  });

  it('documents the encrypted offer --cid limitation: note title/slug/custom are used without decrypting', () => {
    const item: AnyS2SContentItem = {
      public: {
        specVersion: '2',
        author: SAFE,
        postType: 'post',
        mediaType: 'text/markdown',
        parent: '0',
        position: '0',
        publication: 'test',
        locale: 'en',
        creationDate: 10,
        modifiedDate: 20,
        tags: ['featured'],
        plaintextHash: '0x' + '01'.repeat(32),
      },
      objectId: OBJECT_ID,
      encryption: true,
      bodies: { s2s: JSON.stringify('ciphertext') },
    };
    const view = buildOfferItemView({
      contentItem: item,
      objectId: OBJECT_ID,
      cid: CID,
      parsed: { title: 'Edited title', slug: 'edited-slug', custom: { edited: true } },
    });
    expect(view).toMatchObject({
      title: 'Edited title',
      slug: 'edited-slug',
      custom: { edited: true },
    });
    expect(view.content).toBeUndefined();
  });
});

describe('recordOfferedItemInTree', () => {
  function offeredItem(): {
    parsed: Pick<ParsedNote, 'title' | 'slug' | 'custom'>;
    item: AnyS2SContentItem;
  } {
    return {
      parsed: { title: 'Hello', slug: 'hello', custom: {} },
      item: {
        public: {
          specVersion: '2',
          author: SAFE,
          postType: 'post',
          mediaType: 'text/markdown',
          parent: '0',
          position: '0',
          publication: 'test',
          locale: 'en',
          creationDate: 1,
          modifiedDate: 2,
          base: 'hello',
          tags: ['featured'],
          attributes: undefined,
          plaintextHash: '0x' + '01'.repeat(32),
        },
        objectId: OBJECT_ID,
        encryption: false,
        bodies: { s2s: JSON.stringify({ title: 'Hello', slug: 'hello', content: 'body' }) },
      },
    };
  }

  it('reads the mapping record, fetches the config, and merges one leaf under every match', async () => {
    const harness = treeHarness();
    const { parsed, item } = offeredItem();
    const { ctx } = fakeCtx();

    const outcome = await recordOfferedItemInTree(
      ctx,
      {
        publication: PUBLICATION,
        service: { configModule: CONFIG_MODULE },
        author: SAFE,
        privateKey: PRIVATE_KEY,
        contentItem: item,
        objectId: OBJECT_ID,
        cid: CID,
        parsed,
      },
      harness.deps,
    );

    expect(harness.fetchConfig).toHaveBeenCalledWith(ctx, CONFIG_CID);
    expect(outcome).toMatchObject({
      branch: PUBLICATION,
      collections: ['posts', 'featured', 'all'],
      key: 'hello',
      state: 'written',
    });
    expect(harness.recordWrites).toHaveLength(1);
    const record = requireTreeRecord(harness.record.value);
    const tree = await readAuthorTree(record.root, (cid) => harness.dag.get(cid));
    const branch = tree.branches.find((entry) => entry.name === PUBLICATION);
    expect(branch).toBeDefined();
    expect(branch?.collections.map((entry) => entry.name)).toEqual(['all', 'featured', 'posts']);
    for (const collection of branch?.collections ?? []) {
      expect(collection.items).toEqual([{ key: 'hello', genesis: OBJECT_ID, cid: CID }]);
    }
    // Built nodes are pinned for the publication branch.
    expect(harness.pins.length).toBeGreaterThan(0);
    expect(harness.pins.every((pin) => pin.publication === PUBLICATION)).toBe(true);
  });

  it('preserves other branches, collections, drafts and leaves, and attributes pins per branch', async () => {
    const harness = treeHarness();
    const input = mergeAuthorTree(null, 'other.soul2soul.eth', 'essays', [
      { key: 'old', genesis: '0x' + '11'.repeat(32), cid: 'bafyold' },
    ]);
    input.branches.push({
      name: PUBLICATION,
      collections: [
        {
          name: 'pages',
          items: [{ key: 'page-one', genesis: '0x' + '22'.repeat(32), cid: 'bafypage' }],
        },
      ],
    });
    input.branches.push({
      name: 'drafts',
      collections: [
        {
          name: 'incoming',
          items: [{ key: 'draft-one', genesis: '0x' + '33'.repeat(32), cid: 'bafydraft' }],
        },
      ],
    });
    const built = await buildAuthorTree(input, (node) =>
      harness.dag.put(JSON.stringify(node), 'node.json'),
    );
    const oldRecord: TreeRecord = {
      format: AUTHOR_TREE_FORMAT,
      root: built.rootCid,
      branches: Object.fromEntries(
        Object.entries(built.branches).map(([name, result]) => [name, result.cid]),
      ),
      updated: '2026-01-01T00:00:00.000Z',
    };
    harness.setTreeRecord(serialiseTreeRecord(oldRecord));
    const { parsed, item } = offeredItem();
    const { ctx } = fakeCtx();

    await recordOfferedItemInTree(
      ctx,
      {
        publication: PUBLICATION,
        service: { configModule: CONFIG_MODULE },
        author: SAFE,
        privateKey: PRIVATE_KEY,
        contentItem: item,
        objectId: OBJECT_ID,
        cid: CID,
        parsed,
      },
      harness.deps,
    );

    const record = requireTreeRecord(harness.record.value);
    const tree = await readAuthorTree(record.root, (cid) => harness.dag.get(cid));
    const other = tree.branches.find((entry) => entry.name === 'other.soul2soul.eth');
    expect(other?.collections[0]).toMatchObject({
      name: 'essays',
      items: [{ key: 'old', genesis: '0x' + '11'.repeat(32), cid: 'bafyold' }],
    });
    const publicationBranch = tree.branches.find((entry) => entry.name === PUBLICATION);
    const pages = publicationBranch?.collections.find((entry) => entry.name === 'pages');
    expect(pages?.items).toEqual([
      { key: 'page-one', genesis: '0x' + '22'.repeat(32), cid: 'bafypage' },
    ]);
    expect(publicationBranch?.collections.map((entry) => entry.name)).toEqual([
      'all',
      'featured',
      'pages',
      'posts',
    ]);
    const drafts = tree.branches.find((entry) => entry.name === 'drafts');
    expect(drafts?.collections[0]).toMatchObject({
      name: 'incoming',
      items: [{ key: 'draft-one', genesis: '0x' + '33'.repeat(32), cid: 'bafydraft' }],
    });

    // Each rebuilt node is pinned to its own branch; only drafts falls back to
    // the publication being offered.
    for (const branchEntry of tree.branches) {
      const expectedPublication = branchEntry.name === 'drafts' ? PUBLICATION : branchEntry.name;
      for (const cid of [
        branchEntry.cid,
        ...branchEntry.collections.map((collection) => collection.cid),
      ]) {
        const pin = harness.pins.find((entry) => entry.cid === cid);
        expect(pin).toBeDefined();
        expect(pin?.publication).toBe(expectedPublication);
      }
    }
    const rootPin = harness.pins.find((entry) => entry.cid === record.root);
    expect(rootPin?.publication).toBe(PUBLICATION);
  });

  it('treats a missing config module, record, invalid config, or no match as fail-open', async () => {
    const { parsed, item } = offeredItem();
    const base = {
      publication: PUBLICATION,
      author: SAFE,
      privateKey: PRIVATE_KEY,
      contentItem: item,
      objectId: OBJECT_ID,
      cid: CID,
      parsed,
    };
    let harness = treeHarness();
    let fake = fakeCtx();
    expect(
      await recordOfferedItemInTree(
        fake.ctx,
        { ...base, service: { configModule: undefined } },
        harness.deps,
      ),
    ).toBeUndefined();
    expect(fake.warn).toHaveBeenCalledWith(expect.stringContaining('author tree was not updated'));

    harness = treeHarness({ configRecord: null });
    fake = fakeCtx();
    expect(
      await recordOfferedItemInTree(
        fake.ctx,
        { ...base, service: { configModule: CONFIG_MODULE } },
        harness.deps,
      ),
    ).toBeUndefined();
    expect(harness.fetchConfig).not.toHaveBeenCalled();
    expect(fake.warn).toHaveBeenCalledWith(expect.stringContaining('no config record'));

    harness = treeHarness({ config: { mapping: 'bad' } });
    fake = fakeCtx();
    expect(
      await recordOfferedItemInTree(
        fake.ctx,
        { ...base, service: { configModule: CONFIG_MODULE } },
        harness.deps,
      ),
    ).toBeUndefined();
    expect(fake.warn).toHaveBeenCalledWith(expect.stringContaining('no readable mapping'));

    harness = treeHarness({ config: { mapping: { templateConfig: [] } } });
    fake = fakeCtx();
    expect(
      await recordOfferedItemInTree(
        fake.ctx,
        { ...base, service: { configModule: CONFIG_MODULE } },
        harness.deps,
      ),
    ).toBeUndefined();
    expect(fake.warn).toHaveBeenCalledWith(expect.stringContaining('no collection'));
    expect(harness.recordWrites).toHaveLength(0);

    const malformedFilters = {
      mapping: {
        templateConfig: [{ collections: [{ slug: 'posts', filters: [{ label: 'public-name' }] }] }],
      },
    };
    harness = treeHarness({ config: malformedFilters });
    fake = fakeCtx();
    expect(
      await recordOfferedItemInTree(
        fake.ctx,
        { ...base, service: { configModule: CONFIG_MODULE } },
        harness.deps,
      ),
    ).toBeUndefined();
    expect(fake.warn).toHaveBeenCalledWith(expect.stringContaining('label'));
    expect(harness.recordWrites).toHaveLength(0);
  });

  it('fails open on a malformed tree record or a write error', async () => {
    const { parsed, item } = offeredItem();
    const base = {
      publication: PUBLICATION,
      service: { configModule: CONFIG_MODULE },
      author: SAFE,
      privateKey: PRIVATE_KEY,
      contentItem: item,
      objectId: OBJECT_ID,
      cid: CID,
      parsed,
    };
    let harness = treeHarness({ existingRecord: 'not json' });
    let fake = fakeCtx();
    expect(await recordOfferedItemInTree(fake.ctx, base, harness.deps)).toBeUndefined();
    expect(fake.warn).toHaveBeenCalledWith(expect.stringContaining('author tree was not updated'));

    harness = treeHarness({ failWrite: true });
    fake = fakeCtx();
    expect(await recordOfferedItemInTree(fake.ctx, base, harness.deps)).toBeUndefined();
    expect(fake.warn).toHaveBeenCalledWith(expect.stringContaining('rpc write failed'));
  });

  it('returns pending-safe with the setRecord call on a multisig, sending nothing', async () => {
    const harness = treeHarness({ owners: { owners: [OWNER, SAFE], threshold: 2 } });
    const { parsed, item } = offeredItem();
    const { ctx, log } = fakeCtx();

    const outcome = await recordOfferedItemInTree(
      ctx,
      {
        publication: PUBLICATION,
        service: { configModule: CONFIG_MODULE },
        author: SAFE,
        privateKey: PRIVATE_KEY,
        contentItem: item,
        objectId: OBJECT_ID,
        cid: CID,
        parsed,
      },
      harness.deps,
    );

    expect(outcome?.state).toBe('pending-safe');
    const safeTxs = (outcome as { safeTxs?: RecordsCall[] } | undefined)?.safeTxs;
    expect(safeTxs).toHaveLength(1);
    expect(safeTxs?.[0]?.to).toBe(TREE_MODULE);
    expect(harness.recordWrites).toHaveLength(0);
    // writeAuthorRecord surfaces the Safe call for the owners.
    expect(log).toHaveBeenCalledWith(expect.stringContaining('not solely owned'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('  to:   ' + TREE_MODULE));
  });
});

describe('offer paths write the author tree', () => {
  it('authorWrite offer default writes the tree after makeOffer with branch, collections and leaf', async () => {
    const harness = treeHarness();
    const { ctx, warn } = fakeCtx();
    const path = note();

    const result = await authorWrite(
      ctx,
      path,
      PUBLICATION,
      { render: false, publish: true, offer: true },
      { draftsSeam: fakeSeam(), labelDeps, offerTreeDeps: harness.deps },
    );

    expect(result.txHash).toBe('0x' + 'ff'.repeat(32));
    expect(hoisted.order.indexOf('offer')).toBeGreaterThanOrEqual(0);
    expect(hoisted.order.indexOf('tree')).toBeGreaterThan(hoisted.order.indexOf('offer'));
    expect(result.tree).toMatchObject({
      branch: PUBLICATION,
      collections: ['posts', 'featured', 'all'],
      key: 'hello',
      state: 'written',
    });
    const record = requireTreeRecord(harness.record.value);
    const tree = await readAuthorTree(record.root, (cid) => harness.dag.get(cid));
    const branch = tree.branches.find((entry) => entry.name === PUBLICATION);
    expect(branch?.collections.map((entry) => entry.name)).toEqual(['all', 'featured', 'posts']);
    const leaf = branch?.collections[0]?.items[0];
    expect(leaf).toEqual({ key: 'hello', genesis: result.objectId, cid: result.kuboCid });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('author tree was not updated'));
  });

  it('publish writes the tree after makeOffer and before render', async () => {
    const harness = treeHarness();
    const { ctx } = fakeCtx();
    const path = note();

    const result = await authorWrite(
      ctx,
      path,
      PUBLICATION,
      { render: true, publish: true, offer: true },
      { draftsSeam: fakeSeam(), labelDeps, offerTreeDeps: harness.deps },
    );

    expect(result.tree?.state).toBe('written');
    expect(hoisted.order.indexOf('offer')).toBeGreaterThanOrEqual(0);
    expect(hoisted.order.indexOf('tree')).toBeGreaterThan(hoisted.order.indexOf('offer'));
    expect(hoisted.order.indexOf('render')).toBeGreaterThan(hoisted.order.indexOf('tree'));
    expect(result.render).toBeDefined();
  });

  it('offerContent --cid writes the tree too, without re-uploading', async () => {
    const harness = treeHarness();
    const stored = {
      public: {
        specVersion: '2',
        author: SAFE,
        postType: 'post',
        mediaType: 'text/markdown',
        parent: '0',
        position: '0',
        publication: 'test',
        locale: 'en',
        creationDate: 1,
        modifiedDate: 2,
        base: 'hello',
        tags: ['featured'],
        attributes: undefined,
        plaintextHash: '0x' + '01'.repeat(32),
      },
      objectId: OBJECT_ID,
      encryption: false,
      bodies: { s2s: JSON.stringify({ title: 'Hello', slug: 'hello', content: 'body' }) },
    };
    const { ctx, addToKubo, warn } = fakeCtx(stored);
    const path = note([`genesis: "${GENESIS}"`, `cid: ${RECORDED_CID}`]);

    const result = await offerContent(
      ctx,
      path,
      PUBLICATION,
      GIVEN_CID,
      {},
      {
        draftsSeam: fakeSeam(),
        labelDeps,
        offerTreeDeps: harness.deps,
      },
    );

    expect(addToKubo).not.toHaveBeenCalled();
    expect(result.tree).toMatchObject({
      branch: PUBLICATION,
      collections: ['posts', 'featured', 'all'],
      key: 'hello',
      state: 'written',
    });
    expect(hoisted.order.indexOf('tree')).toBeGreaterThan(hoisted.order.indexOf('offer'));
    const record = requireTreeRecord(harness.record.value);
    const tree = await readAuthorTree(record.root, (cid) => harness.dag.get(cid));
    const branch = tree.branches.find((entry) => entry.name === PUBLICATION);
    expect(branch?.collections[0]?.items[0]).toEqual({
      key: 'hello',
      genesis: GENESIS,
      cid: GIVEN_CID,
    });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('author tree was not updated'));
  });

  it('offerContent --cid on an encrypted item writes the tree using the current note as the documented fallback', async () => {
    const harness = treeHarness();
    const stored = {
      public: {
        specVersion: '2',
        author: SAFE,
        postType: 'post',
        mediaType: 'text/markdown',
        parent: '0',
        position: '0',
        publication: 'test',
        locale: 'en',
        creationDate: 1,
        modifiedDate: 2,
        base: 'hello',
        tags: ['featured'],
        attributes: undefined,
        plaintextHash: '0x' + '01'.repeat(32),
      },
      objectId: OBJECT_ID,
      encryption: true,
      bodies: { s2s: JSON.stringify('ciphertext') },
    };
    const { ctx, addToKubo, warn } = fakeCtx(stored);
    const path = note([`genesis: "${GENESIS}"`, `cid: ${RECORDED_CID}`, 'slug: edited-slug'], true);

    const result = await offerContent(
      ctx,
      path,
      PUBLICATION,
      GIVEN_CID,
      {},
      { draftsSeam: fakeSeam(), labelDeps, offerTreeDeps: harness.deps },
    );

    expect(addToKubo).not.toHaveBeenCalled();
    expect(result.tree).toMatchObject({
      branch: PUBLICATION,
      collections: ['posts', 'featured', 'all'],
      key: 'edited-slug',
      state: 'written',
    });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('author tree was not updated'));
  });

  it('upload and preview make no offer and write no tree', async () => {
    const harness = treeHarness();
    let fake = fakeCtx();
    let path = note();
    const uploaded = await authorWrite(
      fake.ctx,
      path,
      PUBLICATION,
      { render: false, publish: false, offer: false },
      { draftsSeam: fakeSeam(), labelDeps, offerTreeDeps: harness.deps },
    );
    expect(uploaded.txHash).toBeUndefined();
    expect(uploaded.tree).toBeUndefined();
    expect(harness.dag.puts).toHaveLength(0);
    expect(harness.recordWrites).toHaveLength(0);
    expect(hoisted.makeOffer).not.toHaveBeenCalled();

    fake = fakeCtx();
    path = note();
    const previewed = await authorWrite(
      fake.ctx,
      path,
      PUBLICATION,
      { render: true, publish: false, offer: false },
      { draftsSeam: fakeSeam(), labelDeps, offerTreeDeps: harness.deps },
    );
    expect(previewed.txHash).toBeUndefined();
    expect(previewed.tree).toBeUndefined();
    expect(harness.dag.puts).toHaveLength(0);
    expect(harness.recordWrites).toHaveLength(0);
    expect(hoisted.makeOffer).not.toHaveBeenCalled();
  });

  it('a tree failure after the offer warns but leaves the offer successful', async () => {
    const harness = treeHarness({ failWrite: true });
    const { ctx, warn } = fakeCtx();
    const path = note();

    const result = await authorWrite(
      ctx,
      path,
      PUBLICATION,
      { render: false, publish: true, offer: true },
      { draftsSeam: fakeSeam(), labelDeps, offerTreeDeps: harness.deps },
    );

    expect(result.txHash).toBe('0x' + 'ff'.repeat(32));
    expect(result.tree).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('author tree was not updated'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rpc write failed'));

    hoisted.order.length = 0;
    const missing = treeHarness({ failResolve: true });
    const second = fakeCtx();
    const path2 = note();
    const result2 = await authorWrite(
      second.ctx,
      path2,
      PUBLICATION,
      { render: false, publish: true, offer: true },
      { draftsSeam: fakeSeam(), labelDeps, offerTreeDeps: missing.deps },
    );
    expect(result2.txHash).toBe('0x' + 'ff'.repeat(32));
    expect(result2.tree).toBeUndefined();
    expect(second.warn).toHaveBeenCalledWith(expect.stringContaining('missing records module'));
  });
});
