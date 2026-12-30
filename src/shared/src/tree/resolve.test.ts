import { describe, expect, it } from 'vitest';

import {
  AUTHOR_TREE_BRANCH_FORMAT,
  AUTHOR_TREE_COLLECTION_FORMAT,
  AUTHOR_TREE_FORMAT,
  buildAuthorTree,
  type AuthorTreeInput,
} from './tree';
import { parseAuthorTreeCar } from './car';
import { cidFromDigest } from './cid';
import { resolveAuthorTreeBranch, resolveAuthorTreeBranchFromCar } from './resolve';
import { assembleCar, cidForBlock, dagCborNodeStore, encodeDagCbor } from './test-helpers';

// Item leaf blocks are UnixFS/dag-pb file blocks, not dag-cbor tree nodes.
const LEAF_CODEC = 0x70;

async function treeFixture() {
  const store = dagCborNodeStore();
  const leafBytes = {
    a: new Uint8Array([0xff, 0x00, 0xfe]), // deliberately not dag-cbor
    b: new Uint8Array([0x12, 0x05, 0xde, 0xad]),
    c: new Uint8Array([0x80, 0xff]),
    n: new Uint8Array([0xa0, 0x01]),
  };
  const leafCids = {
    a: cidForBlock(leafBytes.a, LEAF_CODEC),
    b: cidForBlock(leafBytes.b, LEAF_CODEC),
    c: cidForBlock(leafBytes.c, LEAF_CODEC),
    n: cidForBlock(leafBytes.n, LEAF_CODEC),
  };
  for (const key of Object.keys(leafBytes) as (keyof typeof leafBytes)[]) {
    store.blocks.set(leafCids[key], leafBytes[key]);
  }

  const input: AuthorTreeInput = {
    branches: [
      {
        name: 'zeta',
        collections: [
          {
            name: 'notes',
            items: [{ key: 'n1', genesis: '0x2222', cid: leafCids.n }],
          },
        ],
      },
      {
        name: 'drafts',
        collections: [
          {
            name: 'posts',
            items: [
              { key: 'second', genesis: '0xbb', cid: leafCids.b },
              { key: 'first', genesis: '0xaa', cid: leafCids.a },
            ],
          },
          {
            name: 'pages',
            items: [{ key: 'home', genesis: '0xcc', cid: leafCids.c }],
          },
        ],
      },
    ],
  };
  const result = await buildAuthorTree(input, store.putNode);
  return { input, result, blocks: store.blocks, leafBytes, leafCids };
}

function expectedDrafts(fixture: Awaited<ReturnType<typeof treeFixture>>) {
  const drafts = fixture.result.branches.drafts;
  return {
    name: 'drafts',
    cid: drafts.cid,
    collections: [
      {
        name: 'pages',
        cid: drafts.collections.pages.cid,
        items: [{ key: 'home', genesis: '0xcc', cid: fixture.leafCids.c }],
      },
      {
        name: 'posts',
        cid: drafts.collections.posts.cid,
        items: [
          { key: 'second', genesis: '0xbb', cid: fixture.leafCids.b },
          { key: 'first', genesis: '0xaa', cid: fixture.leafCids.a },
        ],
      },
    ],
  };
}

function requireBlock(blocks: ReadonlyMap<string, Uint8Array>, cid: string): Uint8Array {
  const bytes = blocks.get(cid);
  if (bytes === undefined) throw new Error(`missing fixture block "${cid}"`);
  return bytes;
}

function rootCar(fixture: Awaited<ReturnType<typeof treeFixture>>): Uint8Array {
  return assembleCar([fixture.result.rootCid], fixture.blocks);
}

function draftsBranchCar(fixture: Awaited<ReturnType<typeof treeFixture>>): Uint8Array {
  const drafts = fixture.result.branches.drafts;
  const entries: [string, Uint8Array][] = [
    [drafts.cid, requireBlock(fixture.blocks, drafts.cid)],
    [drafts.collections.pages.cid, requireBlock(fixture.blocks, drafts.collections.pages.cid)],
    [drafts.collections.posts.cid, requireBlock(fixture.blocks, drafts.collections.posts.cid)],
    [fixture.leafCids.c, fixture.leafBytes.c],
    [fixture.leafCids.b, fixture.leafBytes.b],
    [fixture.leafCids.a, fixture.leafBytes.a],
  ];
  return assembleCar([drafts.cid], entries);
}

describe('tree/CAR branch resolver', () => {
  it('resolves a branch from a root CAR, from bytes, parsed CAR and expectedRoot', async () => {
    const fixture = await treeFixture();
    const carBytes = rootCar(fixture);

    const parsed = parseAuthorTreeCar(carBytes);
    expect(parsed.roots).toEqual([fixture.result.rootCid]);

    const resolved = resolveAuthorTreeBranch(carBytes, 'drafts', {
      expectedRoot: fixture.result.rootCid,
    });
    expect(resolved.name).toBe('drafts');
    expect(resolved.cid).toBe(fixture.result.branches.drafts.cid);
    expect(resolved.collections).toEqual(expectedDrafts(fixture).collections);

    // Parsed CAR and the convenience wrapper produce the same branch.
    expect(resolveAuthorTreeBranch(parsed, 'drafts')).toEqual(
      expect.objectContaining({
        name: 'drafts',
        cid: fixture.result.branches.drafts.cid,
      }),
    );
    const zeta = resolveAuthorTreeBranchFromCar(carBytes, 'zeta', {
      expectedRoot: fixture.result.rootCid,
    });
    expect(zeta.name).toBe('zeta');
    expect(zeta.cid).toBe(fixture.result.branches.zeta.cid);
    expect(zeta.collections).toEqual([
      {
        name: 'notes',
        cid: fixture.result.branches.zeta.collections.notes.cid,
        items: [{ key: 'n1', genesis: '0x2222', cid: fixture.leafCids.n }],
      },
    ]);
    expect(zeta.blocks).toEqual(parsed.blocks);
    expect(zeta.block(fixture.leafCids.n)).toEqual(fixture.leafBytes.n);

    // Item leaves are never decoded as CBOR; their bytes stay retrievable.
    for (const key of ['a', 'b', 'c'] as const) {
      const cid = fixture.leafCids[key];
      expect(resolved.block(cid)).toEqual(fixture.leafBytes[key]);
      expect(resolved.blocks.get(cid)).toEqual(fixture.leafBytes[key]);
    }
    expect(resolved.blocks.get(resolved.cid)).toEqual(
      fixture.blocks.get(fixture.result.branches.drafts.cid),
    );
    expect(resolved.block('missing')).toBeUndefined();
  });

  it('resolves a branch from a branch-root CAR without the root or other branches', async () => {
    const fixture = await treeFixture();
    const branchBytes = draftsBranchCar(fixture);
    const branchCid = fixture.result.branches.drafts.cid;

    const parsed = parseAuthorTreeCar(branchBytes);
    expect(parsed.roots).toEqual([branchCid]);

    const resolved = resolveAuthorTreeBranch(branchBytes, 'drafts', {
      expectedRoot: branchCid,
    });
    expect(resolved.name).toBe('drafts');
    expect(resolved.cid).toBe(branchCid);
    expect(resolved.collections).toEqual(expectedDrafts(fixture).collections);
    expect(resolved.block(fixture.leafCids.a)).toEqual(fixture.leafBytes.a);
  });

  it('refuses a multi-root CAR with the root count and CIDs', async () => {
    const fixture = await treeFixture();
    const carBytes = assembleCar(
      [fixture.result.rootCid, fixture.result.branches.drafts.cid],
      fixture.blocks,
    );
    expect(() => resolveAuthorTreeBranch(carBytes, 'drafts')).toThrow(
      `author tree CAR has 2 roots; expected exactly one root: ${fixture.result.rootCid}, ${fixture.result.branches.drafts.cid}`,
    );
  });

  it('refuses an expectedRoot mismatch and a wrong branch name in a branch CAR', async () => {
    const fixture = await treeFixture();
    const carBytes = rootCar(fixture);
    expect(() =>
      resolveAuthorTreeBranch(carBytes, 'drafts', {
        expectedRoot: fixture.result.branches.zeta.cid,
      }),
    ).toThrow(/CAR root .* does not match expected root/);
    expect(() =>
      resolveAuthorTreeBranch(carBytes, 'drafts', { expectedRoot: 'not-a-cid' }),
    ).toThrow(/invalid expectedRoot/);

    const branchBytes = draftsBranchCar(fixture);
    expect(() => resolveAuthorTreeBranch(branchBytes, 'zeta')).toThrow(
      /branch node name "drafts" does not match requested branch "zeta"/,
    );
  });

  it('refuses a missing branch, root node, branch node and collection node', async () => {
    const fixture = await treeFixture();
    const carBytes = rootCar(fixture);
    expect(() => resolveAuthorTreeBranch(carBytes, 'missing')).toThrow(
      /missing branch "missing" in author tree root/,
    );

    const rootCid = fixture.result.rootCid;
    const drafts = fixture.result.branches.drafts;
    expect(() => resolveAuthorTreeBranch(assembleCar([rootCid], []), 'drafts')).toThrow(
      /missing author tree root node/,
    );

    const rootOnly = assembleCar([rootCid], [[rootCid, requireBlock(fixture.blocks, rootCid)]]);
    expect(() => resolveAuthorTreeBranch(rootOnly, 'drafts')).toThrow(
      /missing author tree branch node "drafts".*cid/,
    );

    const branchOnly = assembleCar(
      [drafts.cid],
      [[drafts.cid, requireBlock(fixture.blocks, drafts.cid)]],
    );
    expect(() => resolveAuthorTreeBranch(branchOnly, 'drafts')).toThrow(
      /missing author tree collection node "pages" in branch "drafts".*cid/,
    );
  });

  it('resolves without item leaf blocks and keeps item link validation', async () => {
    const fixture = await treeFixture();
    const drafts = fixture.result.branches.drafts;
    const treeOnly = assembleCar(
      [drafts.cid],
      [
        [drafts.cid, requireBlock(fixture.blocks, drafts.cid)],
        [drafts.collections.pages.cid, requireBlock(fixture.blocks, drafts.collections.pages.cid)],
        [drafts.collections.posts.cid, requireBlock(fixture.blocks, drafts.collections.posts.cid)],
      ],
    );
    const resolved = resolveAuthorTreeBranch(treeOnly, 'drafts');
    expect(resolved.collections).toEqual(expectedDrafts(fixture).collections);
    expect(resolved.block(fixture.leafCids.a)).toBeUndefined();

    const unsupportedCid = cidFromDigest(0x71, new Uint8Array(32).fill(3), 0x13).toString();
    const store = dagCborNodeStore();
    const result = await buildAuthorTree(
      {
        branches: [
          {
            name: 'drafts',
            collections: [
              {
                name: 'posts',
                items: [{ key: 'bad', genesis: '0x1', cid: unsupportedCid }],
              },
            ],
          },
        ],
      },
      store.putNode,
    );
    const badCar = assembleCar([result.rootCid], store.blocks);
    expect(() => resolveAuthorTreeBranch(badCar, 'drafts')).toThrow(
      /author tree item "bad" in collection "drafts\/posts" link .*unsupported CID hash code/,
    );
  });

  it('refuses malformed nodes, wrong formats, wrong names and bad links', () => {
    const badBytes = new Uint8Array([0xff]);
    const badCid = cidForBlock(badBytes, 0x71);
    expect(() =>
      resolveAuthorTreeBranch(assembleCar([badCid], [[badCid, badBytes]]), 'drafts'),
    ).toThrow(/invalid author tree root node .*malformed dag-cbor/);

    const wrongFormat = encodeDagCbor({ format: 'wrong' });
    const wrongCid = cidForBlock(wrongFormat, 0x71);
    expect(() =>
      resolveAuthorTreeBranch(assembleCar([wrongCid], [[wrongCid, wrongFormat]]), 'drafts'),
    ).toThrow(/invalid author tree CAR root node .*expected format/);

    const malformedRoot = encodeDagCbor({ format: AUTHOR_TREE_FORMAT });
    const malformedRootCid = cidForBlock(malformedRoot, 0x71);
    expect(() =>
      resolveAuthorTreeBranch(
        assembleCar([malformedRootCid], [[malformedRootCid, malformedRoot]]),
        'drafts',
      ),
    ).toThrow(/invalid author tree root node .*: malformed node: expected keys format, branches/);

    const badBranch = encodeDagCbor({
      format: AUTHOR_TREE_BRANCH_FORMAT,
      name: 'other',
      collections: {},
    });
    const badBranchCid = cidForBlock(badBranch, 0x71);
    const rootWithOther = encodeDagCbor({
      format: AUTHOR_TREE_FORMAT,
      branches: { drafts: { '/': badBranchCid } },
    });
    const rootWithOtherCid = cidForBlock(rootWithOther, 0x71);
    expect(() =>
      resolveAuthorTreeBranch(
        assembleCar(
          [rootWithOtherCid],
          [
            [rootWithOtherCid, rootWithOther],
            [badBranchCid, badBranch],
          ],
        ),
        'drafts',
      ),
    ).toThrow(/branch node name "other" does not match root entry "drafts"/);

    const badRootFormat = encodeDagCbor(
      {
        format: AUTHOR_TREE_FORMAT,
        branches: { drafts: { '/': 'not-a-cid' } },
      },
      { plainLinks: true },
    );
    const badRootFormatCid = cidForBlock(badRootFormat, 0x71);
    expect(() =>
      resolveAuthorTreeBranch(
        assembleCar([badRootFormatCid], [[badRootFormatCid, badRootFormat]]),
        'drafts',
      ),
    ).toThrow(/invalid author tree root branch "drafts" link .*malformed CID/);

    const badLinkShape = encodeDagCbor({
      format: AUTHOR_TREE_FORMAT,
      branches: { drafts: 'not-a-link' },
    });
    const badLinkShapeCid = cidForBlock(badLinkShape, 0x71);
    expect(() =>
      resolveAuthorTreeBranch(
        assembleCar([badLinkShapeCid], [[badLinkShapeCid, badLinkShape]]),
        'drafts',
      ),
    ).toThrow(/branch "drafts" is not a \{ '\/': cid \} link/);
  });

  it('refuses a wrong collection name and duplicate item keys', async () => {
    const fixture = await treeFixture();
    const wrongNameCollection = encodeDagCbor({
      format: AUTHOR_TREE_COLLECTION_FORMAT,
      name: 'pages',
      items: [],
    });
    const wrongNameCollectionCid = cidForBlock(wrongNameCollection, 0x71);
    const branch = encodeDagCbor({
      format: AUTHOR_TREE_BRANCH_FORMAT,
      name: 'drafts',
      collections: { posts: { '/': wrongNameCollectionCid } },
    });
    const branchCid = cidForBlock(branch, 0x71);
    expect(() =>
      resolveAuthorTreeBranch(
        assembleCar(
          [branchCid],
          [
            [branchCid, branch],
            [wrongNameCollectionCid, wrongNameCollection],
          ],
        ),
        'drafts',
      ),
    ).toThrow(/collection node name "pages" does not match branch "drafts" entry "posts"/);

    const duplicateCollection = encodeDagCbor({
      format: AUTHOR_TREE_COLLECTION_FORMAT,
      name: 'posts',
      items: [
        { key: 'same', genesis: '0x1', cid: { '/': fixture.leafCids.a } },
        { key: 'same', genesis: '0x2', cid: { '/': fixture.leafCids.b } },
      ],
    });
    const duplicateCollectionCid = cidForBlock(duplicateCollection, 0x71);
    const dupBranch = encodeDagCbor({
      format: AUTHOR_TREE_BRANCH_FORMAT,
      name: 'drafts',
      collections: { posts: { '/': duplicateCollectionCid } },
    });
    const dupBranchCid = cidForBlock(dupBranch, 0x71);
    expect(() =>
      resolveAuthorTreeBranch(
        assembleCar(
          [dupBranchCid],
          [
            [dupBranchCid, dupBranch],
            [duplicateCollectionCid, duplicateCollection],
          ],
        ),
        'drafts',
      ),
    ).toThrow(/duplicate item key "same" in collection "posts"/);
  });

  it('refuses a cycle along the resolved branch path', () => {
    const rootCid = cidForBlock(encodeDagCbor({ dummy: 1 }), 0x71);
    const branchCid = cidForBlock(encodeDagCbor({ dummy: 2 }), 0x71);
    const rootBytes = encodeDagCbor({
      format: AUTHOR_TREE_FORMAT,
      branches: { drafts: { '/': branchCid } },
    });
    const branchBytes = encodeDagCbor({
      format: AUTHOR_TREE_BRANCH_FORMAT,
      name: 'drafts',
      collections: { posts: { '/': rootCid } },
    });
    const parsedCar = {
      roots: [rootCid],
      blocks: new Map<string, Uint8Array>([
        [rootCid, rootBytes],
        [branchCid, branchBytes],
      ]),
    };
    expect(() => resolveAuthorTreeBranch(parsedCar, 'drafts')).toThrow(
      /cycle detected in author tree at "drafts\/posts"/,
    );
  });
});
