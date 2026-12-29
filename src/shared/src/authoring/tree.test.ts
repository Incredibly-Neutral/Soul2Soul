import { describe, expect, it } from 'vitest';

import {
  AUTHOR_TREE_FORMAT,
  AUTHOR_TREE_BRANCH_FORMAT,
  AUTHOR_TREE_COLLECTION_FORMAT,
  authorTreePath,
  buildAuthorTree,
  linkCid,
  parseAuthorTreeBranch,
  parseAuthorTreeCollection,
  parseAuthorTreeRoot,
  readAuthorTree,
  treeLink,
} from './tree';
import type {
  AuthorTreeBranchNode,
  AuthorTreeCollectionNode,
  AuthorTreeInput,
  AuthorTreeRootNode,
} from './tree';

function fakeCid(node: unknown): string {
  const text = JSON.stringify(node);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + code, 0x9e3779b1) >>> 0;
  }
  return `bafy${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

interface MemoryStore {
  nodes: Map<string, unknown>;
  puts: unknown[];
  putNode: (node: unknown) => Promise<string>;
}

function memoryStore(): MemoryStore {
  const nodes = new Map<string, unknown>();
  const puts: unknown[] = [];
  return {
    nodes,
    puts,
    async putNode(node) {
      const cid = fakeCid(node);
      nodes.set(cid, node);
      puts.push(node);
      return cid;
    },
  };
}

function sampleInput(): AuthorTreeInput {
  return {
    branches: [
      {
        name: 'zeta',
        collections: [
          {
            name: 'notes',
            items: [{ key: 'n1', genesis: '0x2222', cid: 'bafyItemN1' }],
          },
        ],
      },
      {
        name: 'drafts',
        collections: [
          {
            name: 'posts',
            items: [
              { key: 'second', genesis: '0xbb', cid: 'bafyItemB' },
              { key: 'first', genesis: '0xaa', cid: 'bafyItemA' },
            ],
          },
          {
            name: 'pages',
            items: [{ key: 'home', genesis: '0xcc', cid: 'bafyItemC' }],
          },
        ],
      },
    ],
  };
}

function findCollectionNode(puts: unknown[], name: string): AuthorTreeCollectionNode {
  const node = puts.find((candidate) => {
    if (typeof candidate !== 'object' || candidate === null) return false;
    const record = candidate as Record<string, unknown>;
    return record.format === AUTHOR_TREE_COLLECTION_FORMAT && record.name === name;
  });
  expect(node).toBeDefined();
  return node as AuthorTreeCollectionNode;
}

function findBranchNode(puts: unknown[], name: string): AuthorTreeBranchNode {
  const node = puts.find((candidate) => {
    if (typeof candidate !== 'object' || candidate === null) return false;
    const record = candidate as Record<string, unknown>;
    return record.format === AUTHOR_TREE_BRANCH_FORMAT && record.name === name;
  });
  expect(node).toBeDefined();
  return node as AuthorTreeBranchNode;
}

function findRootNode(puts: unknown[]): AuthorTreeRootNode {
  const node = puts.find((candidate) => {
    if (typeof candidate !== 'object' || candidate === null) return false;
    return (candidate as Record<string, unknown>).format === AUTHOR_TREE_FORMAT;
  });
  expect(node).toBeDefined();
  return node as AuthorTreeRootNode;
}

async function expectBuildRefusal(input: AuthorTreeInput, pattern: RegExp) {
  const store = memoryStore();
  await expect(buildAuthorTree(input, store.putNode)).rejects.toThrow(pattern);
  expect(store.puts).toEqual([]);
}

async function builtFixture() {
  const input = sampleInput();
  const store = memoryStore();
  const result = await buildAuthorTree(input, store.putNode);
  return { input, result, ...store };
}

describe('authoring/tree', () => {
  describe('path and link helpers', () => {
    it('builds a <branch>/<collection>/<key> path', () => {
      expect(authorTreePath('drafts', 'posts', 'hello')).toBe('drafts/posts/hello');
      expect(authorTreePath('my-publication', 'notes', 'genesis-0x1')).toBe(
        'my-publication/notes/genesis-0x1',
      );
    });

    it('rejects empty names and names containing a slash in paths', () => {
      expect(() => authorTreePath('', 'posts', 'hello')).toThrow(/empty branch/);
      expect(() => authorTreePath('drafts', '', 'hello')).toThrow(/empty collection/);
      expect(() => authorTreePath('drafts', 'posts', '')).toThrow(/empty item key/);
      expect(() => authorTreePath('a/b', 'posts', 'hello')).toThrow(/must not contain/);
    });

    it('builds and reads the dag-json link form', () => {
      expect(treeLink('bafyX')).toEqual({ '/': 'bafyX' });
      expect(linkCid({ '/': 'bafyX' })).toBe('bafyX');
      expect(linkCid({ '/': 'bafy X' })).toBeNull();
      expect(linkCid({ '/': '' })).toBeNull();
      expect(linkCid({ '/': 'bafyX', extra: 1 })).toBeNull();
      expect(linkCid({ cid: 'bafyX' })).toBeNull();
      expect(linkCid('bafyX')).toBeNull();
      expect(linkCid(['bafyX'])).toBeNull();
    });

    it('refuses invalid cids in treeLink', () => {
      expect(() => treeLink('')).toThrow(/empty cid/);
      expect(() => treeLink('bafy cid')).toThrow(/contains whitespace/);
      expect(() => treeLink('bafyX\n')).toThrow(/contains whitespace/);
    });
  });

  describe('buildAuthorTree', () => {
    it('round trips build -> read through a content-addressed node map', async () => {
      const memory = memoryStore();
      const input = sampleInput();
      const result = await buildAuthorTree(input, memory.putNode);

      const postsNode = findCollectionNode(memory.puts, 'posts');
      expect(postsNode).toEqual({
        format: AUTHOR_TREE_COLLECTION_FORMAT,
        name: 'posts',
        items: [
          { key: 'second', genesis: '0xbb', cid: { '/': 'bafyItemB' } },
          { key: 'first', genesis: '0xaa', cid: { '/': 'bafyItemA' } },
        ],
      });
      expect(Object.keys(postsNode)).toEqual(['format', 'name', 'items']);
      expect(Object.keys(postsNode.items[0])).toEqual(['key', 'genesis', 'cid']);
      expect(postsNode.items[0].cid).toEqual({ '/': 'bafyItemB' });

      const pagesNode = findCollectionNode(memory.puts, 'pages');
      expect(pagesNode).toEqual({
        format: AUTHOR_TREE_COLLECTION_FORMAT,
        name: 'pages',
        items: [{ key: 'home', genesis: '0xcc', cid: { '/': 'bafyItemC' } }],
      });

      const notesNode = findCollectionNode(memory.puts, 'notes');
      expect(notesNode).toEqual({
        format: AUTHOR_TREE_COLLECTION_FORMAT,
        name: 'notes',
        items: [{ key: 'n1', genesis: '0x2222', cid: { '/': 'bafyItemN1' } }],
      });

      const draftsNode = findBranchNode(memory.puts, 'drafts');
      expect(draftsNode).toEqual({
        format: AUTHOR_TREE_BRANCH_FORMAT,
        name: 'drafts',
        collections: {
          pages: { '/': fakeCid(pagesNode) },
          posts: { '/': fakeCid(postsNode) },
        },
      });
      expect(Object.keys(draftsNode)).toEqual(['format', 'name', 'collections']);
      expect(Object.keys(draftsNode.collections)).toEqual(['pages', 'posts']);

      const zetaNode = findBranchNode(memory.puts, 'zeta');
      expect(zetaNode).toEqual({
        format: AUTHOR_TREE_BRANCH_FORMAT,
        name: 'zeta',
        collections: {
          notes: { '/': fakeCid(notesNode) },
        },
      });

      const rootNode = findRootNode(memory.puts);
      expect(rootNode).toEqual({
        format: AUTHOR_TREE_FORMAT,
        branches: {
          drafts: { '/': fakeCid(draftsNode) },
          zeta: { '/': fakeCid(zetaNode) },
        },
      });
      expect(Object.keys(rootNode)).toEqual(['format', 'branches']);
      expect(Object.keys(rootNode.branches)).toEqual(['drafts', 'zeta']);

      // Three collections, two branches and the root; item leaves are never put.
      expect(memory.puts).toHaveLength(6);
      expect(result.rootCid).toBe(fakeCid(rootNode));
      expect(result.branches.drafts.cid).toBe(fakeCid(draftsNode));
      expect(result.branches.drafts.collections.posts.cid).toBe(fakeCid(postsNode));
      expect(result.branches.drafts.collections.pages.cid).toBe(fakeCid(pagesNode));
      expect(result.branches.zeta.cid).toBe(fakeCid(zetaNode));
      expect(result.branches.zeta.collections.notes.cid).toBe(fakeCid(notesNode));
      expect(Object.keys(result.branches)).toEqual(['drafts', 'zeta']);
      expect(Object.keys(result.branches.drafts.collections)).toEqual(['pages', 'posts']);

      const requested: string[] = [];
      const read = await readAuthorTree(result.rootCid, async (cid) => {
        requested.push(cid);
        return memory.nodes.get(cid);
      });

      expect(read).toEqual({
        rootCid: result.rootCid,
        branches: [
          {
            name: 'drafts',
            cid: result.branches.drafts.cid,
            collections: [
              {
                name: 'pages',
                cid: result.branches.drafts.collections.pages.cid,
                items: [{ key: 'home', genesis: '0xcc', cid: 'bafyItemC' }],
              },
              {
                name: 'posts',
                cid: result.branches.drafts.collections.posts.cid,
                items: [
                  { key: 'second', genesis: '0xbb', cid: 'bafyItemB' },
                  { key: 'first', genesis: '0xaa', cid: 'bafyItemA' },
                ],
              },
            ],
          },
          {
            name: 'zeta',
            cid: result.branches.zeta.cid,
            collections: [
              {
                name: 'notes',
                cid: result.branches.zeta.collections.notes.cid,
                items: [{ key: 'n1', genesis: '0x2222', cid: 'bafyItemN1' }],
              },
            ],
          },
        ],
      });

      expect(requested).toContain(result.rootCid);
      expect(requested).toContain(result.branches.drafts.cid);
      expect(requested).toContain(result.branches.drafts.collections.posts.cid);
      expect(requested).not.toContain('bafyItemA');
      expect(requested).not.toContain('bafyItemB');
      expect(requested).not.toContain('bafyItemC');
      expect(requested).not.toContain('bafyItemN1');
    });

    it('produces identical CIDs on repeat builds and independent of branch/collection input order', async () => {
      const input = sampleInput();

      const firstStore = memoryStore();
      const first = await buildAuthorTree(input, firstStore.putNode);

      const secondStore = memoryStore();
      const second = await buildAuthorTree(input, secondStore.putNode);
      expect(second).toEqual(first);
      expect(secondStore.puts).toEqual(firstStore.puts);

      const reordered: AuthorTreeInput = {
        branches: [...input.branches].reverse().map((branch) => ({
          ...branch,
          collections: [...branch.collections].reverse(),
        })),
      };
      const thirdStore = memoryStore();
      const third = await buildAuthorTree(reordered, thirdStore.putNode);
      expect(third).toEqual(first);
      expect(thirdStore.puts).toEqual(firstStore.puts);
    });

    it('refuses duplicate branch, collection and item names', async () => {
      await expectBuildRefusal(
        {
          branches: [
            { name: 'drafts', collections: [] },
            { name: 'drafts', collections: [] },
          ],
        },
        /duplicate branch "drafts"/,
      );

      await expectBuildRefusal(
        {
          branches: [
            {
              name: 'drafts',
              collections: [
                { name: 'posts', items: [] },
                { name: 'posts', items: [] },
              ],
            },
          ],
        },
        /duplicate collection "posts" in branch "drafts"/,
      );

      await expectBuildRefusal(
        {
          branches: [
            {
              name: 'drafts',
              collections: [
                {
                  name: 'posts',
                  items: [
                    { key: 'same', genesis: '0x1', cid: 'bafyA' },
                    { key: 'same', genesis: '0x2', cid: 'bafyB' },
                  ],
                },
              ],
            },
          ],
        },
        /duplicate item key "same" in collection "drafts\/posts"/,
      );
    });

    it('refuses empty names and names containing a slash', async () => {
      const item = { key: 'k', genesis: '0x1', cid: 'bafyA' };

      await expectBuildRefusal(
        { branches: [{ name: '', collections: [] }] },
        /empty branch/,
      );
      await expectBuildRefusal(
        { branches: [{ name: 'a/b', collections: [] }] },
        /invalid branch name "a\/b".*must not contain/,
      );
      await expectBuildRefusal(
        { branches: [{ name: 'drafts', collections: [{ name: '', items: [] }] }] },
        /empty collection/,
      );
      await expectBuildRefusal(
        {
          branches: [
            { name: 'drafts', collections: [{ name: 'a/b', items: [] }] },
          ],
        },
        /invalid collection name "a\/b".*must not contain/,
      );
      await expectBuildRefusal(
        {
          branches: [
            {
              name: 'drafts',
              collections: [{ name: 'posts', items: [{ ...item, key: '' }] }],
            },
          ],
        },
        /empty item key/,
      );
      await expectBuildRefusal(
        {
          branches: [
            {
              name: 'drafts',
              collections: [{ name: 'posts', items: [{ ...item, key: 'a/b' }] }],
            },
          ],
        },
        /invalid item key "a\/b".*must not contain/,
      );
    });

    it('refuses empty genesis and empty or whitespace cids', async () => {
      const withItem = (item: { key: string; genesis: string; cid: string }): AuthorTreeInput => ({
        branches: [
          {
            name: 'drafts',
            collections: [{ name: 'posts', items: [item] }],
          },
        ],
      });

      await expectBuildRefusal(
        withItem({ key: 'k', genesis: '', cid: 'bafyA' }),
        /empty genesis for item "k"/,
      );
      await expectBuildRefusal(
        withItem({ key: 'k', genesis: '   ', cid: 'bafyA' }),
        /empty genesis for item "k"/,
      );
      await expectBuildRefusal(
        withItem({ key: 'k', genesis: '0x1', cid: '' }),
        /empty cid for item "k"/,
      );
      await expectBuildRefusal(
        withItem({ key: 'k', genesis: '0x1', cid: '   ' }),
        /empty cid for item "k"/,
      );
      await expectBuildRefusal(
        withItem({ key: 'k', genesis: '0x1', cid: 'bafy cid' }),
        /invalid cid "bafy cid".*contains whitespace/,
      );
      await expectBuildRefusal(
        withItem({ key: 'k', genesis: '0x1', cid: 'bafyX\n' }),
        /contains whitespace/,
      );
    });
  });

  describe('node parsers', () => {
    it('accepts built node shapes and sorts branch/collection maps', () => {
      const branch = parseAuthorTreeBranch({
        format: AUTHOR_TREE_BRANCH_FORMAT,
        name: 'drafts',
        collections: {
          posts: { '/': 'bafyPosts' },
          pages: { '/': 'bafyPages' },
        },
      });
      expect(Object.keys(branch.collections)).toEqual(['pages', 'posts']);

      const root = parseAuthorTreeRoot({
        format: AUTHOR_TREE_FORMAT,
        branches: {
          zeta: { '/': 'bafyZeta' },
          drafts: { '/': 'bafyDrafts' },
        },
      });
      expect(Object.keys(root.branches)).toEqual(['drafts', 'zeta']);

      const collection = parseAuthorTreeCollection({
        format: AUTHOR_TREE_COLLECTION_FORMAT,
        name: 'posts',
        items: [
          { key: 'a', genesis: '0x1', cid: { '/': 'bafyA' } },
          { key: 'b', genesis: '0x2', cid: { '/': 'bafyB' } },
        ],
      });
      expect(collection.items.map((item) => item.key)).toEqual(['a', 'b']);
    });
  });

  describe('readAuthorTree refusals', () => {
    it('refuses a wrong root format', async () => {
      const { result, nodes } = await builtFixture();
      const rootNode = nodes.get(result.rootCid) as AuthorTreeRootNode;
      nodes.set(result.rootCid, { ...rootNode, format: 'wrong' });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(/invalid author tree root node .*expected format/);
    });

    it('refuses a wrong branch format and names the branch', async () => {
      const { result, nodes } = await builtFixture();
      const rootNode = nodes.get(result.rootCid) as AuthorTreeRootNode;
      const draftsCid = rootNode.branches.drafts['/'];
      const draftsNode = nodes.get(draftsCid) as AuthorTreeBranchNode;
      nodes.set(draftsCid, { ...draftsNode, format: 'wrong' });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(/invalid author tree branch node "drafts".*expected format/);
    });

    it('refuses a wrong collection format and names the collection and branch', async () => {
      const { result, nodes } = await builtFixture();
      const rootNode = nodes.get(result.rootCid) as AuthorTreeRootNode;
      const draftsNode = nodes.get(rootNode.branches.drafts['/']) as AuthorTreeBranchNode;
      const postsCid = draftsNode.collections.posts['/'];
      const postsNode = nodes.get(postsCid) as AuthorTreeCollectionNode;
      nodes.set(postsCid, { ...postsNode, format: 'wrong' });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(
        /invalid author tree collection node "posts" in branch "drafts".*expected format/,
      );
    });

    it('refuses a bad branch link in the root', async () => {
      const { result, nodes } = await builtFixture();
      const rootNode = nodes.get(result.rootCid) as AuthorTreeRootNode;
      nodes.set(result.rootCid, {
        ...rootNode,
        branches: { ...rootNode.branches, drafts: 'not-a-link' },
      });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(/branch "drafts".*link/);

      nodes.set(result.rootCid, {
        ...rootNode,
        branches: { ...rootNode.branches, drafts: { '/': 'bafy bad' } },
      });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(/branch "drafts".*link/);
    });

    it('refuses a bad collection link in a branch', async () => {
      const { result, nodes } = await builtFixture();
      const rootNode = nodes.get(result.rootCid) as AuthorTreeRootNode;
      const draftsCid = rootNode.branches.drafts['/'];
      const draftsNode = nodes.get(draftsCid) as AuthorTreeBranchNode;
      nodes.set(draftsCid, {
        ...draftsNode,
        collections: { ...draftsNode.collections, posts: { cid: 'bafyPosts' } },
      });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(/collection "posts".*link/);
    });

    it('refuses a bad item link in a collection and names the item', async () => {
      const { result, nodes } = await builtFixture();
      const rootNode = nodes.get(result.rootCid) as AuthorTreeRootNode;
      const draftsNode = nodes.get(rootNode.branches.drafts['/']) as AuthorTreeBranchNode;
      const postsCid = draftsNode.collections.posts['/'];
      const postsNode = nodes.get(postsCid) as AuthorTreeCollectionNode;
      nodes.set(postsCid, {
        ...postsNode,
        items: postsNode.items.map((item, i) =>
          i === 0 ? { ...item, cid: { '/': '' } } : item,
        ),
      });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(/item "second".*link/);
    });

    it('refuses wrong node names and duplicate item keys', async () => {
      const { result, nodes } = await builtFixture();
      const rootNode = nodes.get(result.rootCid) as AuthorTreeRootNode;
      const draftsCid = rootNode.branches.drafts['/'];
      const draftsNode = nodes.get(draftsCid) as AuthorTreeBranchNode;

      nodes.set(draftsCid, { ...draftsNode, name: 'other' });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(/branch node name "other" does not match root entry "drafts"/);
      nodes.set(draftsCid, draftsNode);

      const postsCid = draftsNode.collections.posts['/'];
      const postsNode = nodes.get(postsCid) as AuthorTreeCollectionNode;
      nodes.set(postsCid, {
        ...postsNode,
        items: [postsNode.items[0], postsNode.items[0]],
      });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(/duplicate item key "second" in collection "posts"/);
    });

    it('refuses missing root, branch and collection nodes', async () => {
      await expect(
        readAuthorTree('bafyMissingRoot', async () => undefined),
      ).rejects.toThrow(/missing author tree root node "bafyMissingRoot"/);

      const missingBranch = await builtFixture();
      const rootNode = missingBranch.nodes.get(
        missingBranch.result.rootCid,
      ) as AuthorTreeRootNode;
      const draftsCid = rootNode.branches.drafts['/'];
      missingBranch.nodes.delete(draftsCid);
      await expect(
        readAuthorTree(missingBranch.result.rootCid, async (cid) =>
          missingBranch.nodes.get(cid),
        ),
      ).rejects.toThrow(/missing author tree branch node "drafts".*cid/);

      const missingCollection = await builtFixture();
      const rootNode2 = missingCollection.nodes.get(
        missingCollection.result.rootCid,
      ) as AuthorTreeRootNode;
      const draftsNode = missingCollection.nodes.get(
        rootNode2.branches.drafts['/'],
      ) as AuthorTreeBranchNode;
      missingCollection.nodes.delete(draftsNode.collections.posts['/']);
      await expect(
        readAuthorTree(missingCollection.result.rootCid, async (cid) =>
          missingCollection.nodes.get(cid),
        ),
      ).rejects.toThrow(
        /missing author tree collection node "posts" in branch "drafts".*cid/,
      );
    });

    it('refuses a collection node missing items and a malformed item', async () => {
      const { result, nodes } = await builtFixture();
      const rootNode = nodes.get(result.rootCid) as AuthorTreeRootNode;
      const draftsNode = nodes.get(rootNode.branches.drafts['/']) as AuthorTreeBranchNode;
      const postsCid = draftsNode.collections.posts['/'];
      const postsNode = nodes.get(postsCid) as AuthorTreeCollectionNode;

      nodes.set(postsCid, { format: AUTHOR_TREE_COLLECTION_FORMAT, name: 'posts' });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(/invalid author tree collection node "posts".*items/);

      nodes.set(postsCid, {
        ...postsNode,
        items: [{ ...postsNode.items[0], genesis: '' }, ...postsNode.items.slice(1)],
      });
      await expect(
        readAuthorTree(result.rootCid, async (cid) => nodes.get(cid)),
      ).rejects.toThrow(/empty genesis for item "second"/);
    });
  });

  describe('CAR reachability', () => {
    it('walks every { "/": cid } link from the root to every item leaf', async () => {
      const { input, result, nodes } = await builtFixture();

      const seen = new Set<string>();
      const queue = [result.rootCid];
      while (queue.length > 0) {
        const cid = queue.shift() as string;
        if (seen.has(cid)) continue;
        seen.add(cid);
        const node = nodes.get(cid);
        if (node === undefined) continue;

        const visit = (value: unknown): void => {
          if (Array.isArray(value)) {
            for (const item of value) visit(item);
            return;
          }
          if (typeof value !== 'object' || value === null) return;
          const record = value as Record<string, unknown>;
          const keys = Object.keys(record);
          if (keys.length === 1 && keys[0] === '/') {
            const target = record['/'];
            if (typeof target === 'string') {
              queue.push(target);
            }
            return;
          }
          for (const key of keys) visit(record[key]);
        };
        visit(node);
      }

      const leafCids = new Set(
        input.branches.flatMap((branch) =>
          branch.collections.flatMap((collection) =>
            collection.items.map((item) => item.cid),
          ),
        ),
      );
      for (const leafCid of leafCids) {
        expect(seen.has(leafCid)).toBe(true);
      }
      expect(seen.has(result.rootCid)).toBe(true);
      for (const nodeCid of nodes.keys()) {
        expect(seen.has(nodeCid)).toBe(true);
      }
    });
  });
});
