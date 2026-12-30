import { describe, expect, it } from 'vitest';

import * as litActions from '../lit-actions';

describe('lit-actions author tree exports', () => {
  it('exports the pure author tree model, CAR reader, DAG-CBOR decoder and resolver', () => {
    for (const name of [
      'AUTHOR_TREE_FORMAT',
      'AUTHOR_TREE_BRANCH_FORMAT',
      'AUTHOR_TREE_COLLECTION_FORMAT',
      'authorTreePath',
      'treeLink',
      'linkCid',
      'parseAuthorTreeRoot',
      'parseAuthorTreeBranch',
      'parseAuthorTreeCollection',
      'buildAuthorTree',
      'readAuthorTree',
      'parseCarV1',
      'parseAuthorTreeCar',
      'decodeDagCbor',
      'resolveAuthorTreeBranch',
      'resolveAuthorTreeBranchFromCar',
    ] as const) {
      expect(litActions[name], `lit-actions exports ${name}`).toBeDefined();
    }
    expect(litActions.AUTHOR_TREE_FORMAT).toBe('s2s-author-tree/1');
  });
});
