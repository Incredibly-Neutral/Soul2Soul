// ============================================================================
// `s2s tree` — the author tree ingest, read and commands.
//
// No network, chain, Lit or Kubo: the ingest seams (upload, dagPut/dagGet,
// encrypt, record read/write) are in-memory fakes, and the command tests fake
// the author Safe records route the same way `works.test.ts` does.
// ============================================================================

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { decodeFunctionData } from 'viem';
import { S2SRecordsModuleV0_1 } from '@s2s/publication-contracts';
import {
  AUTHOR_TREE_FORMAT,
  buildAuthorTree,
  buildContentItem,
  extractFrontmatter,
  readAuthorTree,
  type AuthorTreeReadResult,
} from '@s2s/soul2soul-shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  addTreeNotes,
  expandNotePaths,
  mergeAuthorTree,
  parseTreeRecord,
  readTreeShow,
  resolveTreePublication,
  serialiseTreeRecord,
  TREE_KEY,
  treeIngestDeps,
  treeShowLines,
  validateTreeSegment,
  type TreeIngestDeps,
} from '../src/core/tree';
import { buildEncryptFn } from '../src/core/encrypt';
import type { RecordsResolution } from '../src/core/author-records';
import type { CliConfig } from '../src/core/config';
import type { CliContext } from '../src/core/context';
import { runTreeAdd, runTreeShow } from '../src/commands/tree';
import type { TreeAddDeps, TreeShowDeps } from '../src/commands/tree';
import {
  resolveTreeAction,
  treeAdd,
  treeHelpEntries,
  treeShow,
  treeUnknownActionMessage,
} from '../src/commands/index';
import { parseCommandArgs, parseArgs } from '../src/lib/args';
import { CliError, UsageError } from '../src/lib/errors';
import type { CliOut } from '../src/lib/out';
import { writeNoteFrontmatter } from '../src/lib/frontmatter';

const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;
const RECORDS = '0x0000000000000000000000000000000000000d06' as Address;
const FACTORY = '0xC70eEA1E873DDa4D260f080e3b1698fBC8BD9F2E' as Address;
const IMPLEMENTATION = '0x0000000000000000000000000000000000000d07' as Address;
const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const FIXED_NOW = 1767000000;

const CONFIG = { rpc: { l1: [], l2: ['http://127.0.0.1:8545'] } } as unknown as CliConfig;

function fakeCid(seed: string, counter: number): string {
  return `bafy${seed}${String(counter).padStart(6, '0')}`;
}

interface MemoryDag {
  nodes: Map<string, unknown>;
  puts: { content: string; name: string }[];
  put(content: string, name: string): Promise<string>;
  get(cid: string): Promise<unknown>;
}

function memoryDag(): MemoryDag {
  const nodes = new Map<string, unknown>();
  const puts: { content: string; name: string }[] = [];
  let count = 0;
  return {
    nodes,
    puts,
    async put(content, name) {
      count += 1;
      const cid = fakeCid('dag', count);
      nodes.set(cid, JSON.parse(content));
      puts.push({ content, name });
      return cid;
    },
    async get(cid) {
      const node = nodes.get(cid);
      if (node === undefined) throw new Error(`missing node ${cid}`);
      return node;
    },
  };
}

interface IngestHarness {
  deps: TreeIngestDeps;
  dag: MemoryDag;
  uploads: { content: string; name: string }[];
  writes: string[];
  recordWrites: string[];
  pins: { cid: string; content: unknown; publication: string | null; authorSafe: Address }[];
  getRecord(): string | null;
  setRecord(value: string | null): void;
  frontmatterWrites: { path: string; updates: Record<string, string | boolean> }[];
}

function ingestHarness(overrides: Partial<TreeIngestDeps> = {}): IngestHarness {
  const dag = memoryDag();
  const uploads: { content: string; name: string }[] = [];
  const writes: string[] = [];
  const recordWrites: string[] = [];
  const pins: { cid: string; content: unknown; publication: string | null; authorSafe: Address }[] =
    [];
  const frontmatterWrites: { path: string; updates: Record<string, string | boolean> }[] = [];
  let record: string | null = null;
  let uploadCount = 0;
  let now = FIXED_NOW;
  const deps: TreeIngestDeps = {
    safeState: () => Promise.resolve({ address: SAFE }),
    readFile: (path) => readFileSync(path, 'utf8'),
    writeFrontmatter: (notePath, updates, remove) => {
      frontmatterWrites.push({ path: notePath, updates: { ...updates } });
      return writeNoteFrontmatter(notePath, updates, remove);
    },
    buildEncrypt: (ctx, parsed, notePath) => buildEncryptFn(ctx, parsed, notePath),
    buildContentItem: (pub, body, encryptFn, author) =>
      buildContentItem(pub, body, encryptFn, author),
    upload: (_ctx, content, name) => {
      uploads.push({ content, name });
      uploadCount += 1;
      return Promise.resolve(fakeCid('item', uploadCount));
    },
    dagGet: (_ctx, cid) => dag.get(cid),
    dagPut: (_ctx, content, name) => dag.put(content, name),
    pin: (_ctx, request) => {
      pins.push(request);
    },
    now: () => now,
    readRecord: () => Promise.resolve(record),
    writeRecord: (value) => {
      writes.push(value);
      recordWrites.push(value);
      record = value;
      return Promise.resolve({ state: 'written' });
    },
    ...overrides,
  };
  return {
    deps,
    dag,
    uploads,
    writes,
    recordWrites,
    pins,
    getRecord: () => record,
    setRecord: (value) => {
      record = value;
    },
    frontmatterWrites,
  };
}

function plainCtx(overrides: Partial<CliContext> = {}): CliContext {
  return {
    ...overrides,
  } as unknown as CliContext;
}

function litCtx(encrypt = async (): Promise<string> => 'CIPHERTEXT') {
  const calls: { key: string; pkpId: string; message: string }[] = [];
  const ctx = {
    config: { lit: { usageKey: 'usage-key' } },
    protocolInfo: { pkp: '0xpkp' },
    lit: {
      encrypt: (key: string, pkpId: string, message: string) => {
        calls.push({ key, pkpId, message });
        return encrypt();
      },
    },
  } as unknown as CliContext;
  return { ctx, calls };
}

function capture(): {
  out: CliOut;
  results: Record<string, unknown>[];
  human: string[];
  logs: string[];
  warnings: string[];
} {
  const results: Record<string, unknown>[] = [];
  const human: string[] = [];
  const logs: string[] = [];
  const warnings: string[] = [];
  const out: CliOut = {
    json: false,
    log: (message: string) => logs.push(message),
    warn: (message: string) => warnings.push(message),
    result: (data: unknown, text?: string) => {
      results.push(data as Record<string, unknown>);
      if (text !== undefined) human.push(text);
    },
  };
  return { out, results, human, logs, warnings };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-tree-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeNote(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text, 'utf8');
  return path;
}

function noteText(title: string, extra = ''): string {
  return `---\ntitle: ${title}\n${extra}---\n\nbody for ${title}\n`;
}

describe('note path expansion', () => {
  it('expands a folder to its .md files in bytewise order, skipping _collection.md', () => {
    const folder = join(dir, 'notes');
    mkdirSync(folder);
    for (const name of ['b.md', 'A.md', 'ä.md', '_collection.md', 'ignore.txt']) {
      writeFileSync(join(folder, name), '---\ntitle: x\n---\n', 'utf8');
    }
    // Bytewise UTF-8 order: 'A' (0x41) < 'b' (0x62) < 'ä' (0xc3 0xa4).
    expect(expandNotePaths([folder])).toEqual([
      join(folder, 'A.md'),
      join(folder, 'b.md'),
      join(folder, 'ä.md'),
    ]);
  });

  it('keeps a file path as given and concatenates multiple paths in argument order', () => {
    const one = writeNote('one.md', noteText('One'));
    const folder = join(dir, 'pair');
    mkdirSync(folder);
    writeFileSync(join(folder, 'z.md'), '---\ntitle: z\n---\n', 'utf8');
    writeFileSync(join(folder, 'y.md'), '---\ntitle: y\n---\n', 'utf8');
    expect(expandNotePaths([one, folder])).toEqual([
      one,
      join(folder, 'y.md'),
      join(folder, 'z.md'),
    ]);
  });

  it('refuses a missing path and an empty input naming the path/command', () => {
    expect(() => expandNotePaths([])).toThrow(UsageError);
    expect(() => expandNotePaths([join(dir, 'missing.md')])).toThrow(/missing\.md/);
  });

  it('refuses a folder with no markdown notes', () => {
    const folder = join(dir, 'empty');
    mkdirSync(folder);
    writeFileSync(join(folder, '_collection.md'), '---\ntitle: m\n---\n', 'utf8');
    expect(() => expandNotePaths([folder])).toThrow(/no markdown notes/);
  });
});

describe('publication resolution', () => {
  it('prefers --publication, then frontmatter publications, then a non-drafts branch', () => {
    expect(
      resolveTreePublication({
        explicit: 'explicit.soul2soul.eth',
        frontmatter: { publications: 'front' },
        branch: 'blog',
        notePath: 'n.md',
      }),
    ).toBe('explicit.soul2soul.eth');
    expect(
      resolveTreePublication({
        frontmatter: { publications: ['front'] },
        branch: 'blog',
        notePath: 'n.md',
      }),
    ).toBe('front.soul2soul.eth');
    expect(resolveTreePublication({ frontmatter: {}, branch: 'blog', notePath: 'n.md' })).toBe(
      'blog',
    );
  });

  it('refuses a drafts note with no publication, naming the note', () => {
    expect(() =>
      resolveTreePublication({ frontmatter: {}, branch: 'drafts', notePath: 'draft.md' }),
    ).toThrow(UsageError);
    expect(() =>
      resolveTreePublication({ frontmatter: {}, branch: 'drafts', notePath: 'draft.md' }),
    ).toThrow(/draft\.md/);
  });
});

describe('tree record', () => {
  it('serialises the documented shape in key order', () => {
    const record = {
      format: AUTHOR_TREE_FORMAT,
      root: 'bafyroot',
      branches: { blog: 'bafybranch' },
      updated: '2026-12-29T00:00:00.000Z',
    };
    const text = serialiseTreeRecord(record);
    expect(JSON.parse(text)).toEqual(record);
    expect(Object.keys(JSON.parse(text) as Record<string, unknown>)).toEqual([
      'format',
      'root',
      'branches',
      'updated',
    ]);
    expect(parseTreeRecord(text)).toEqual(record);
  });

  it('reads an absent record as null', () => {
    expect(parseTreeRecord(null)).toBeNull();
  });

  it('refuses malformed records instead of overwriting them', () => {
    expect(() => parseTreeRecord('not json')).toThrow(/not JSON/);
    expect(() => parseTreeRecord('[]')).toThrow(CliError);
    expect(() =>
      parseTreeRecord(JSON.stringify({ format: 'other/1', root: 'r', branches: {}, updated: 't' })),
    ).toThrow(/unknown format/);
    expect(() =>
      parseTreeRecord(
        JSON.stringify({ format: AUTHOR_TREE_FORMAT, root: '', branches: {}, updated: 't' }),
      ),
    ).toThrow(/root CID/);
    expect(() =>
      parseTreeRecord(
        JSON.stringify({
          format: AUTHOR_TREE_FORMAT,
          root: 'r',
          branches: { blog: '' },
          updated: 't',
        }),
      ),
    ).toThrow(/branch "blog"/);
  });
});

describe('tree merge', () => {
  it('preserves other branches, collections and items and replaces a leaf by key', () => {
    const existing: AuthorTreeReadResult = {
      rootCid: 'old-root',
      branches: [
        {
          name: 'drafts',
          cid: 'old-drafts',
          collections: [
            {
              name: 'posts',
              cid: 'old-posts',
              items: [
                { key: 'keep', genesis: '0x1', cid: 'old-1' },
                { key: 'replace', genesis: '0x2', cid: 'old-2' },
              ],
            },
          ],
        },
        {
          name: 'blog',
          cid: 'old-blog',
          collections: [
            {
              name: 'pages',
              cid: 'old-pages',
              items: [{ key: 'home', genesis: '0x3', cid: 'old-3' }],
            },
          ],
        },
      ],
    };
    const merged = mergeAuthorTree(existing, 'drafts', 'posts', [
      { key: 'replace', genesis: '0x9', cid: 'new-2' },
      { key: 'new', genesis: '0x4', cid: 'new-4' },
    ]);
    const drafts = merged.branches.find((branch) => branch.name === 'drafts');
    const posts = drafts?.collections.find((collection) => collection.name === 'posts');
    expect(posts?.items).toEqual([
      { key: 'keep', genesis: '0x1', cid: 'old-1' },
      { key: 'replace', genesis: '0x9', cid: 'new-2' },
      { key: 'new', genesis: '0x4', cid: 'new-4' },
    ]);
    const blog = merged.branches.find((branch) => branch.name === 'blog');
    expect(blog?.collections[0]?.items).toEqual([{ key: 'home', genesis: '0x3', cid: 'old-3' }]);
  });

  it('creates a missing branch/collection without touching existing ones', () => {
    const merged = mergeAuthorTree(null, 'blog', 'posts', [
      { key: 'hello', genesis: '0x1', cid: 'cid1' },
    ]);
    expect(merged).toEqual({
      branches: [
        {
          name: 'blog',
          collections: [{ name: 'posts', items: [{ key: 'hello', genesis: '0x1', cid: 'cid1' }] }],
        },
      ],
    });
  });
});

describe('tree ingest', () => {
  it('uploads a note, writes upload-style frontmatter, and writes the read-back record', async () => {
    const note = writeNote('hello.md', noteText('Hello', 'encrypted: false\n'));
    const harness = ingestHarness();
    const outcome = await addTreeNotes(
      plainCtx(),
      { paths: [note], branch: 'blog', collection: 'posts' },
      harness.deps,
    );

    expect(harness.uploads).toHaveLength(1);
    const item = JSON.parse(harness.uploads[0]?.content ?? '') as Record<string, unknown>;
    expect(item.encryption).toBe(false);
    expect((item.public as Record<string, unknown>).publication).toBe('blog');
    expect(outcome.branch).toBe('blog');
    expect(outcome.collection).toBe('posts');
    expect(outcome.items).toHaveLength(1);
    expect(outcome.items[0]).toMatchObject({
      note,
      key: 'hello',
      cid: 'bafyitem000001',
      publication: 'blog',
      frontmatterWritten: true,
    });
    const frontmatter = extractFrontmatter(readFileSync(note, 'utf8')).frontmatter;
    expect(frontmatter.genesis).toBe(outcome.items[0]?.genesis);
    expect(frontmatter.author).toBe(SAFE);
    expect(frontmatter.slug).toBe('hello');
    expect(typeof frontmatter.creation_date).toBe('string');
    expect(typeof frontmatter.modified_date).toBe('string');
    expect(frontmatter.cid).toBe('bafyitem000001');
    expect(frontmatter.encrypted).toBe(false);
    expect(frontmatter.post_type).toBe('post');

    const stored = parseTreeRecord(harness.getRecord());
    expect(stored).not.toBeNull();
    expect(stored).toMatchObject({
      format: AUTHOR_TREE_FORMAT,
      root: outcome.root,
      updated: new Date(FIXED_NOW * 1000).toISOString(),
    });
    expect(stored?.branches.blog).toBe(outcome.branches.blog);
    expect(harness.writes).toHaveLength(1);
    // Node put names carry branch/collection/root names.
    expect(harness.dag.puts.map((put) => put.name)).toEqual([
      'posts.json',
      'blog.json',
      'root.json',
    ]);
    const collectionNode = JSON.parse(harness.dag.puts[0]?.content ?? '') as {
      items: { key: string; genesis: string; cid: { '/': string } }[];
    };
    expect(collectionNode.items[0]).toEqual({
      key: 'hello',
      genesis: outcome.items[0]?.genesis,
      cid: { '/': 'bafyitem000001' },
    });

    const read = await readAuthorTree(outcome.root, (cid) => harness.dag.get(cid));
    expect(read.branches[0]?.name).toBe('blog');
    expect(read.branches[0]?.collections[0]?.items[0]).toMatchObject({
      key: 'hello',
      cid: 'bafyitem000001',
    });
  });

  it('schedules durability for each uploaded item CID and each built tree node CID exactly once', async () => {
    const one = writeNote('one.md', noteText('One', 'encrypted: false\n'));
    const two = writeNote('two.md', noteText('Two', 'encrypted: false\n'));
    const harness = ingestHarness();
    const outcome = await addTreeNotes(
      plainCtx(),
      { paths: [one, two], branch: 'blog', collection: 'posts' },
      harness.deps,
    );

    const itemCids = outcome.items.map((item) => item.cid);
    const nodeCids = harness.dag.puts.map((_put, index) => fakeCid('dag', index + 1));
    expect(itemCids).toEqual(['bafyitem000001', 'bafyitem000002']);
    expect(nodeCids).toHaveLength(3);
    expect(harness.pins.map((pin) => pin.cid).sort()).toEqual([...itemCids, ...nodeCids].sort());
    expect(harness.pins).toHaveLength(5);
    expect(harness.pins.every((pin) => pin.publication === 'blog')).toBe(true);
    expect(harness.pins.every((pin) => pin.authorSafe === SAFE)).toBe(true);
    const uploaded = JSON.parse(harness.uploads[0]?.content ?? '') as Record<string, unknown>;
    const itemPin = harness.pins.find((pin) => pin.cid === 'bafyitem000001');
    expect(itemPin?.content).toEqual(uploaded);
    const rootNode = JSON.parse(harness.dag.puts[2]?.content ?? '') as Record<string, unknown>;
    const rootPin = harness.pins.find((pin) => pin.cid === outcome.root);
    expect(rootPin?.content).toEqual(rootNode);
  });

  it('uses the first item publication for drafts tree node pins', async () => {
    const note = writeNote('draft.md', noteText('Draft', 'encrypted: false\n'));
    const harness = ingestHarness();
    const outcome = await addTreeNotes(
      plainCtx(),
      { paths: [note], branch: 'drafts', collection: 'posts', publication: 'my.soul2soul.eth' },
      harness.deps,
    );
    expect(outcome.items[0]?.publication).toBe('my.soul2soul.eth');
    expect(harness.pins.map((pin) => pin.publication)).toEqual([
      'my.soul2soul.eth',
      'my.soul2soul.eth',
      'my.soul2soul.eth',
      'my.soul2soul.eth',
    ]);
  });

  it('warns and still writes the record when a pinning request fails', async () => {
    const note = writeNote('hello.md', noteText('Hello', 'encrypted: false\n'));
    const harness = ingestHarness();
    const sink = capture();
    const deps: TreeIngestDeps = {
      ...harness.deps,
      pin: () => {
        throw new Error('pin provider offline');
      },
    };
    const outcome = await addTreeNotes(
      { out: sink.out } as unknown as CliContext,
      { paths: [note], branch: 'blog', collection: 'posts' },
      deps,
    );
    expect(outcome.state).toBe('written');
    expect(harness.writes).toHaveLength(1);
    expect(sink.warnings.length).toBeGreaterThan(0);
    expect(sink.warnings.every((message) => message.includes('pin provider offline'))).toBe(true);
  });

  it('merges into an existing tree, preserving other branches/items and replacing by key', async () => {
    const harness = ingestHarness();
    // Build an existing tree in the same memory dag.
    const initial = await buildAuthorTree(
      {
        branches: [
          {
            name: 'blog',
            collections: [
              {
                name: 'posts',
                items: [
                  { key: 'other', genesis: '0xother', cid: 'cid-other' },
                  { key: 'hello', genesis: '0xold', cid: 'cid-old' },
                ],
              },
            ],
          },
          {
            name: 'drafts',
            collections: [
              { name: 'posts', items: [{ key: 'draft', genesis: '0xd', cid: 'cid-d' }] },
            ],
          },
        ],
      },
      (node) => harness.dag.put(JSON.stringify(node), 'existing.json'),
    );
    harness.setRecord(
      serialiseTreeRecord({
        format: AUTHOR_TREE_FORMAT,
        root: initial.rootCid,
        branches: {
          blog: initial.branches.blog?.cid ?? '',
          drafts: initial.branches.drafts?.cid ?? '',
        },
        updated: '2026-01-01T00:00:00.000Z',
      }),
    );
    const note = writeNote('hello.md', noteText('Hello', 'encrypted: false\n'));
    const outcome = await addTreeNotes(
      plainCtx(),
      { paths: [note], branch: 'blog', collection: 'posts' },
      harness.deps,
    );

    const read = await readAuthorTree(outcome.root, (cid) => harness.dag.get(cid));
    const blog = read.branches.find((branch) => branch.name === 'blog');
    expect(blog?.collections[0]?.items.map((item) => item.key)).toEqual(['other', 'hello']);
    expect(blog?.collections[0]?.items[0]?.genesis).toBe('0xother');
    expect(blog?.collections[0]?.items[1]?.genesis).toBe(outcome.items[0]?.genesis);
    expect(blog?.collections[0]?.items[1]?.cid).toBe('bafyitem000001');
    const drafts = read.branches.find((branch) => branch.name === 'drafts');
    expect(drafts?.collections[0]?.items[0]).toMatchObject({ key: 'draft', cid: 'cid-d' });
    const storedRecord = parseTreeRecord(harness.getRecord());
    expect(storedRecord?.branches.drafts).toBeTruthy();
    expect(storedRecord?.branches.blog).toBeTruthy();
  });

  it('reruns idempotently: the written genesis becomes the tree genesis and the same key replaces', async () => {
    const note = writeNote('hello.md', noteText('Hello', 'encrypted: false\n'));
    const harness = ingestHarness();
    const first = await addTreeNotes(
      plainCtx(),
      { paths: [note], branch: 'blog', collection: 'posts' },
      harness.deps,
    );
    const genesis = first.items[0]?.genesis;
    expect(genesis).toBeTruthy();
    const second = await addTreeNotes(
      plainCtx(),
      { paths: [note], branch: 'blog', collection: 'posts' },
      harness.deps,
    );
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.genesis).toBe(genesis);
    const read = await readAuthorTree(second.root, (cid) => harness.dag.get(cid));
    const items = read.branches[0]?.collections[0]?.items ?? [];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ key: 'hello', genesis });
    expect(extractFrontmatter(readFileSync(note, 'utf8')).frontmatter.genesis).toBe(genesis);
  });

  it('defaults to encryption and uses the real buildEncryptFn (Lit encrypt called)', async () => {
    const note = writeNote('secret.md', noteText('Secret'));
    const harness = ingestHarness();
    const { ctx, calls } = litCtx();
    await addTreeNotes(ctx, { paths: [note], branch: 'blog', collection: 'posts' }, harness.deps);
    expect(calls).toHaveLength(1);
    const item = JSON.parse(harness.uploads[0]?.content ?? '') as Record<string, unknown>;
    expect(item.encryption).toBe(true);
    expect(harness.uploads[0]?.content).not.toContain('body for Secret');
    expect(extractFrontmatter(readFileSync(note, 'utf8')).frontmatter.encrypted).toBe(true);
  });

  it('opts out with encrypted: false and does not call Lit', async () => {
    const note = writeNote('plain.md', noteText('Plain', 'encrypted: false\n'));
    const harness = ingestHarness();
    const { ctx, calls } = litCtx();
    await addTreeNotes(ctx, { paths: [note], branch: 'blog', collection: 'posts' }, harness.deps);
    expect(calls).toHaveLength(0);
    const item = JSON.parse(harness.uploads[0]?.content ?? '') as Record<string, unknown>;
    expect(item.encryption).toBe(false);
    expect(extractFrontmatter(readFileSync(note, 'utf8')).frontmatter.encrypted).toBe(false);
  });

  it('fails closed on a default-encrypted note when LIT_USAGE_KEY / protocol PKP is missing', async () => {
    const note = writeNote('secret.md', noteText('Secret'));
    const harness = ingestHarness();
    const ctx = {
      config: { lit: {} },
      protocolInfo: {},
      lit: { encrypt: () => Promise.resolve('CIPHERTEXT') },
    } as unknown as CliContext;
    const error = await addTreeNotes(
      ctx,
      { paths: [note], branch: 'blog', collection: 'posts' },
      harness.deps,
    ).then(
      () => undefined,
      (err: unknown) => err as Error,
    );
    expect(error).toBeInstanceOf(UsageError);
    expect(error?.message).toContain(note);
    expect(error?.message).toContain('LIT_USAGE_KEY');
    expect(harness.uploads).toHaveLength(0);
    expect(harness.dag.puts).toHaveLength(0);
    expect(harness.writes).toHaveLength(0);
  });

  it('refuses duplicate keys in one run before any upload, node put or record write', async () => {
    const folder = join(dir, 'dup');
    mkdirSync(folder);
    const one = join(folder, 'a.md');
    const two = join(folder, 'b.md');
    // Two notes with the same title resolve the same slug key.
    writeFileSync(one, '---\ntitle: Same\nslug: same\nencrypted: false\n---\n\nbody\n', 'utf8');
    writeFileSync(two, '---\ntitle: Same\nslug: same\nencrypted: false\n---\n\nbody\n', 'utf8');
    const harness = ingestHarness();
    const error = await addTreeNotes(
      plainCtx(),
      { paths: [one, two], branch: 'blog', collection: 'posts' },
      harness.deps,
    ).then(
      () => undefined,
      (err: unknown) => err as Error,
    );
    expect(error).toBeInstanceOf(UsageError);
    expect(error?.message).toContain('duplicate tree item key "same"');
    expect(error?.message).toContain(one);
    expect(error?.message).toContain(two);
    expect(harness.uploads).toHaveLength(0);
    expect(harness.dag.puts).toHaveLength(0);
    expect(harness.writes).toHaveLength(0);
  });

  it('names the offending note and leaves everything unwritten on validation/build failure', async () => {
    const badDate = writeNote('bad.md', noteText('Bad', 'creation_date: not-a-date\n'));
    const harness = ingestHarness();
    const error = await addTreeNotes(
      plainCtx(),
      { paths: [badDate], branch: 'blog', collection: 'posts' },
      harness.deps,
    ).then(
      () => undefined,
      (err: unknown) => err as Error,
    );
    expect(error).toBeInstanceOf(UsageError);
    expect(error?.message).toContain(badDate);
    expect(error?.message).toContain('creation_date');
    expect(harness.uploads).toHaveLength(0);
    expect(harness.dag.puts).toHaveLength(0);
    expect(harness.writes).toHaveLength(0);

    const draft = writeNote('draft.md', noteText('Draft'));
    const harness2 = ingestHarness();
    const error2 = await addTreeNotes(
      plainCtx(),
      { paths: [draft], branch: 'drafts', collection: 'posts' },
      harness2.deps,
    ).then(
      () => undefined,
      (err: unknown) => err as Error,
    );
    expect(error2).toBeInstanceOf(UsageError);
    expect(error2?.message).toContain(draft);
    expect(harness2.uploads).toHaveLength(0);
    expect(harness2.writes).toHaveLength(0);
  });

  it('does not write the record when the tree build fails', async () => {
    const note = writeNote('hello.md', noteText('Hello', 'encrypted: false\n'));
    const harness = ingestHarness();
    const deps: TreeIngestDeps = {
      ...harness.deps,
      dagPut: () => Promise.reject(new Error('dag put failed')),
    };
    await expect(
      addTreeNotes(plainCtx(), { paths: [note], branch: 'blog', collection: 'posts' }, deps),
    ).rejects.toThrow(/dag put failed/);
    expect(harness.writes).toHaveLength(0);
    expect(harness.getRecord()).toBeNull();
  });

  it('refuses to claim a written record when the read-back differs', async () => {
    const note = writeNote('hello.md', noteText('Hello', 'encrypted: false\n'));
    const harness = ingestHarness();
    const deps: TreeIngestDeps = {
      ...harness.deps,
      // Claim written but never update the stored value.
      writeRecord: () => Promise.resolve({ state: 'written' }),
    };
    const error = await addTreeNotes(
      plainCtx(),
      { paths: [note], branch: 'blog', collection: 'posts' },
      deps,
    ).then(
      () => undefined,
      (err: unknown) => err as Error,
    );
    expect(error).toBeInstanceOf(CliError);
    expect(error?.message).toContain('may not have landed');
  });

  it('returns pending-safe calls and writes no record on a multisig', async () => {
    const note = writeNote('hello.md', noteText('Hello', 'encrypted: false\n'));
    const harness = ingestHarness();
    const safeTxs = [
      {
        to: RECORDS,
        data: '0x1234' as `0x${string}`,
      },
    ];
    const deps: TreeIngestDeps = {
      ...harness.deps,
      writeRecord: () => Promise.resolve({ state: 'pending-safe', safeTxs }),
    };
    const outcome = await addTreeNotes(
      plainCtx(),
      { paths: [note], branch: 'blog', collection: 'posts' },
      deps,
    );
    expect(outcome.state).toBe('pending-safe');
    expect(outcome.safeTxs).toEqual(safeTxs);
    expect(harness.getRecord()).toBeNull();
  });
});

describe('tree ingest default seams', () => {
  it('throws when the default record seams are used instead of the command overrides', async () => {
    const deps = treeIngestDeps(plainCtx());
    await expect(deps.readRecord()).rejects.toThrow(/readRecord is not configured/);
    await expect(deps.writeRecord('{}')).rejects.toThrow(/writeRecord is not configured/);
  });
});

describe('tree show core', () => {
  it('treats an absent record as an empty tree', async () => {
    const data = await readTreeShow(null, () => Promise.reject(new Error('should not read')));
    expect(data).toEqual({ root: null, updated: null, branches: [] });
    expect(treeShowLines(data)).toBe('no author tree record yet');
  });

  it('resolves the tree through dagGet and prints every path and CID', async () => {
    const dag = memoryDag();
    const built = await buildAuthorTree(
      {
        branches: [
          {
            name: 'blog',
            collections: [
              { name: 'posts', items: [{ key: 'hello', genesis: '0x1', cid: 'cid1' }] },
            ],
          },
        ],
      },
      (node) => dag.put(JSON.stringify(node), 'x.json'),
    );
    const record = serialiseTreeRecord({
      format: AUTHOR_TREE_FORMAT,
      root: built.rootCid,
      branches: { blog: built.branches.blog?.cid ?? '' },
      updated: '2026-12-29T00:00:00.000Z',
    });
    const data = await readTreeShow(record, (cid) => dag.get(cid));
    expect(data.root).toBe(built.rootCid);
    const lines = treeShowLines(data);
    expect(lines).toContain(`root ${built.rootCid}`);
    expect(lines).toContain(`blog ${built.branches.blog?.cid}`);
    expect(lines).toContain(`  blog/posts ${built.branches.blog?.collections.posts?.cid}`);
    expect(lines).toContain('    blog/posts/hello  genesis 0x1  cid cid1');
  });

  it('refuses a malformed record (read/parse failure)', async () => {
    await expect(readTreeShow('not json', () => Promise.resolve(null))).rejects.toThrow(CliError);
  });
});

describe('tree commands', () => {
  function fakeAddDeps(overrides: Partial<TreeAddDeps> = {}) {
    const state = {
      records: {} as Record<string, string>,
      reads: 0,
      sent: [] as { to: Address; method: string; args: unknown[] }[],
    };
    const dag = memoryDag();
    const ingestHarnessObj = ingestHarness();
    const eoa = privateKeyToAccount(PRIVATE_KEY).address;
    const deps: TreeAddDeps = {
      store: () => ({ active: 'zomi', authors: { zomi: { privateKey: PRIVATE_KEY, safe: SAFE } } }),
      config: () => CONFIG,
      resolve: () =>
        Promise.resolve<RecordsResolution>({
          factory: FACTORY,
          deployed: true,
          implementation: IMPLEMENTATION,
          address: RECORDS,
          recorded: RECORDS,
        }),
      readRecord: ({ key }) => {
        state.reads += 1;
        return Promise.resolve(state.records[key] ?? null);
      },
      readEnabled: () => Promise.resolve([SAFE, RECORDS]),
      readOwners: () => Promise.resolve({ owners: [eoa], threshold: 1 }),
      openRunner: () =>
        Promise.resolve({
          genericTx: (to: Address, _abi: string, method: string, args: unknown[]) => {
            state.sent.push({ to, method, args });
            const [key, value] = args as [string, string];
            state.records[key] = value;
            return Promise.resolve('0xdeadbeef');
          },
        }),
      safe: () => Promise.resolve({ address: SAFE, privateKey: PRIVATE_KEY }),
      ingest: {
        upload: ingestHarnessObj.deps.upload,
        dagGet: (_ctx, cid) => dag.get(cid),
        dagPut: (_ctx, content, name) => dag.put(content, name),
        pin: ingestHarnessObj.deps.pin,
        now: () => FIXED_NOW,
        ...overrides.ingest,
      },
      ...overrides,
    };
    return { deps, state, dag, harness: ingestHarnessObj };
  }

  it('runs `tree add` through the sole-owner records route and reports JSON/human output', async () => {
    const note = writeNote('hello.md', noteText('Hello', 'encrypted: false\n'));
    const { deps, state, dag } = fakeAddDeps();
    const sink = capture();
    await runTreeAdd(
      { out: sink.out, config: CONFIG } as unknown as CliContext,
      parseArgs([note, '--branch', 'blog', '--collection', 'posts']),
      deps,
    );

    expect(state.sent).toHaveLength(1);
    expect(state.sent[0]?.method).toBe('setRecord');
    expect(state.sent[0]?.args[0]).toBe(TREE_KEY);
    const stored = parseTreeRecord(state.records[TREE_KEY] ?? null);
    expect(stored).not.toBeNull();
    const payload = sink.results[0];
    expect(payload).toMatchObject({
      action: 'tree.add',
      branch: 'blog',
      collection: 'posts',
      root: stored?.root,
      state: 'written',
      records: { key: TREE_KEY, module: RECORDS, state: 'written' },
    });
    expect(payload?.items).toEqual([
      {
        note,
        key: 'hello',
        genesis: expect.stringMatching(/^0x[0-9a-f]{64}$/),
        cid: 'bafyitem000001',
        publication: 'blog',
        frontmatterWritten: true,
      },
    ]);
    expect(sink.human[0]).toContain(`Added 1 note to blog/posts`);
    expect(sink.human[0]).toContain(`root   : ${stored?.root}`);
    expect(sink.human[0]).toContain('written on');
    const read = await readAuthorTree(stored?.root ?? '', (cid) => dag.get(cid));
    expect(read.branches[0]?.collections[0]?.items[0]?.key).toBe('hello');
  });

  it('returns pending-safe and sends nothing on a multisig', async () => {
    const note = writeNote('hello.md', noteText('Hello', 'encrypted: false\n'));
    const { deps, state } = fakeAddDeps({
      readOwners: () =>
        Promise.resolve({ owners: [privateKeyToAccount(PRIVATE_KEY).address, SAFE], threshold: 2 }),
    });
    const sink = capture();
    await runTreeAdd(
      { out: sink.out, config: CONFIG } as unknown as CliContext,
      parseArgs([note, '--branch', 'blog', '--collection', 'posts']),
      deps,
    );
    expect(state.sent).toHaveLength(0);
    expect(state.records[TREE_KEY]).toBeUndefined();
    expect(sink.results[0]).toMatchObject({ action: 'tree.add', state: 'pending-safe' });
    const safeTxs = sink.results[0]?.safeTxs as { to: Address; data: `0x${string}` }[] | undefined;
    expect(safeTxs).toHaveLength(1);
    const call = safeTxs?.[0];
    if (!call) throw new Error('expected safeTxs');
    const decoded = decodeFunctionData({ abi: S2SRecordsModuleV0_1, data: call.data });
    expect(decoded.functionName).toBe('setRecord');
    expect(decoded.args?.[0]).toBe(TREE_KEY);
    expect(sink.human[0]).toContain('pending-safe');
  });

  it('refuses missing --branch/collection and unknown flags through the parser', () => {
    expect(() => treeAdd.validate?.(parseArgs([dir]))).toThrow(/--branch/);
    expect(() => treeAdd.validate?.(parseArgs([dir, '--branch', 'blog']))).toThrow(/--collection/);
    expect(() =>
      parseCommandArgs([dir, '--branch', 'blog', '--collection', 'posts', '--nope'], treeAdd.flags),
    ).toThrow(UsageError);
    expect(() => validateTreeSegment('a/b', 'branch')).toThrow(/must not contain/);
  });

  function fakeShowDeps(overrides: Partial<TreeShowDeps> = {}) {
    const state = { records: {} as Record<string, string>, reads: 0 };
    const deps: TreeShowDeps = {
      store: () => ({ active: 'zomi', authors: { zomi: { privateKey: PRIVATE_KEY, safe: SAFE } } }),
      config: () => CONFIG,
      resolve: () =>
        Promise.resolve<RecordsResolution>({
          factory: FACTORY,
          deployed: true,
          implementation: IMPLEMENTATION,
          address: RECORDS,
          recorded: RECORDS,
        }),
      readRecord: ({ key }) => {
        state.reads += 1;
        return Promise.resolve(state.records[key] ?? null);
      },
      readEnabled: () => Promise.resolve([SAFE, RECORDS]),
      dagGet: () => Promise.reject(new Error('unexpected dagGet')),
      ...overrides,
    };
    return { deps, state };
  }

  it('prints the no-record note (exit 0) and an empty JSON result', async () => {
    const { deps } = fakeShowDeps();
    const sink = capture();
    await runTreeShow(sink.out, parseArgs([]), deps);
    expect(sink.results[0]).toMatchObject({
      action: 'tree.show',
      root: null,
      updated: null,
      branches: [],
    });
    expect(sink.human[0]).toBe('no author tree record yet');
  });

  it('prints every branch/collection/item path and CID in show output', async () => {
    const dag = memoryDag();
    const built = await buildAuthorTree(
      {
        branches: [
          {
            name: 'blog',
            collections: [
              { name: 'posts', items: [{ key: 'hello', genesis: '0xabc', cid: 'cid1' }] },
            ],
          },
        ],
      },
      (node) => dag.put(JSON.stringify(node), 'x.json'),
    );
    const record = serialiseTreeRecord({
      format: AUTHOR_TREE_FORMAT,
      root: built.rootCid,
      branches: { blog: built.branches.blog?.cid ?? '' },
      updated: '2026-12-29T00:00:00.000Z',
    });
    const { deps, state } = fakeShowDeps({ dagGet: (cid) => dag.get(cid) });
    state.records[TREE_KEY] = record;
    const sink = capture();
    await runTreeShow(sink.out, parseArgs([]), deps);
    expect(sink.results[0]).toMatchObject({
      action: 'tree.show',
      root: built.rootCid,
      updated: '2026-12-29T00:00:00.000Z',
    });
    expect(sink.human[0]).toContain(`root ${built.rootCid}`);
    expect(sink.human[0]).toContain('blog/posts/hello');
    expect(sink.human[0]).toContain('cid1');
  });

  it('fails non-zero (throws) on a malformed record or a missing node', async () => {
    const { deps, state } = fakeShowDeps();
    state.records[TREE_KEY] = 'not json';
    const sink = capture();
    await expect(runTreeShow(sink.out, parseArgs([]), deps)).rejects.toThrow(CliError);

    const { deps: deps2, state: state2 } = fakeShowDeps({
      dagGet: () => Promise.reject(new Error('missing node')),
    });
    state2.records[TREE_KEY] = serialiseTreeRecord({
      format: AUTHOR_TREE_FORMAT,
      root: 'bafyroot',
      branches: {},
      updated: 't',
    });
    await expect(runTreeShow(sink.out, parseArgs([]), deps2)).rejects.toThrow(/missing node/);
  });

  it('refuses positional arguments on show', async () => {
    const { deps } = fakeShowDeps();
    await expect(runTreeShow(capture().out, parseArgs(['extra']), deps)).rejects.toBeInstanceOf(
      UsageError,
    );
  });
});

describe('tree registration', () => {
  it('registers add (content) and show (store) and resolves both actions', () => {
    expect(resolveTreeAction('add')).toEqual({ kind: 'content', command: treeAdd });
    expect(resolveTreeAction('show')).toEqual({ kind: 'store', command: treeShow });
    expect(resolveTreeAction('nope')).toBeUndefined();
    expect(treeUnknownActionMessage('nope')).toBe(
      "unknown tree action 'nope' — expected 'add' or 'show'",
    );
    expect(treeHelpEntries.map((entry) => entry.name)).toEqual(['add', 'show']);
    expect(treeAdd.params).toBe('<path...>');
    expect(treeAdd.flags).not.toHaveProperty('allow-plaintext');
  });
});
