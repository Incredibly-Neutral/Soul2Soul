import { describe, it, expect } from 'vitest';
import {
  validatePrepInput,
  validatePrepOutput,
  validateSingleInput,
  validateSingleOutput,
  validateEvmUpdateInput,
  validateEvmUpdateOutput,
  validateMaintainCacheInput,
  validateMaintainCacheOutput,
  s2sPublicContentSchema,
  s2sPublicContentSchemaV1,
} from './action-io';

// ============================================================================
// requireFields — tested inline to avoid cross-package module resolution issues
// with nodenext. Mirrors press/actions/src/libs/helpers.ts exactly.
// ============================================================================
function requireFields<T extends object>(obj: T, fields: (keyof T)[]): void {
  const missing = fields.filter((f) => obj[f] === undefined || obj[f] === null || obj[f] === '');
  if (missing.length) throw `missing required field(s): ${missing.join(', ')}`;
}

import { validPrepInput, validSingleInput, validEvmUpdateInput } from './fixtures/inputs';
import {
  validPrepOutput,
  validSingleOutput,
  validEvmUpdateOutput,
  failedPrepOutput,
  failedSingleOutput,
  failedEvmUpdateOutput,
  makeMalformedPrepOutput,
  makeMalformedSingleOutput,
  makeMalformedEvmUpdateOutput,
} from './fixtures/outputs';
import {
  prepMissingPublication,
  prepNonArrayContentIds,
  prepEmptyContentIds,
  prepMissingConfigCid,
  singleMissingSignature,
  singleWrongTypeJob,
  singleMissingAuthorSafe,
  singleMissingConfigCid,
  evmMissingSignature,
  evmNonArrayJobs,
  evmEmptyJobs,
  evmEmptyJobsWithRemove,
  evmMissingPreview,
} from './fixtures/broken-inputs';

// ============================================================================
// Helpers
// ============================================================================

/** Assert that calling fn() throws with a message containing the field name. */
function assertFieldNamed(fn: () => unknown, field: string): void {
  expect(fn).toThrow(field);
}

// ============================================================================
// requireFields (pure, no network)
// ============================================================================

describe('requireFields', () => {
  it('throws listing missing fields', () => {
    const obj = { a: 1, b: undefined };
    expect(() => requireFields(obj, ['a', 'b'])).toThrow('b');
  });

  it('passes 0', () => {
    expect(() => requireFields({ a: 0 }, ['a'])).not.toThrow();
  });

  it('passes false', () => {
    expect(() => requireFields({ a: false }, ['a'])).not.toThrow();
  });

  it('passes empty array', () => {
    expect(() => requireFields({ a: [] }, ['a'])).not.toThrow();
  });

  it('throws on undefined', () => {
    expect(() => requireFields({ a: undefined }, ['a'])).toThrow('a');
  });

  it('throws on null', () => {
    expect(() => requireFields({ a: null }, ['a'])).toThrow('a');
  });

  it('throws on empty string', () => {
    expect(() => requireFields({ a: '' }, ['a'])).toThrow('a');
  });

  it('throws a string, not an Error (Lit convention)', () => {
    try {
      requireFields({ a: undefined }, ['a']);
      expect.unreachable('should have thrown');
    } catch (e) {
      // requireFields throws a bare string, not a thrown Error
      expect(typeof e).toBe('string');
    }
  });
});

// ============================================================================
// Prep Action
// ============================================================================

describe('validatePrepInput', () => {
  it('parses a valid prep input', () => {
    const result = validatePrepInput(validPrepInput);
    expect(result.publication).toBe('alice.soul2soul.eth');
    expect(result.contentIds).toEqual(['lens-post-1']);
  });

  it('rejects missing publication', () => {
    assertFieldNamed(() => validatePrepInput(prepMissingPublication()), 'publication');
  });

  it('rejects contentIds as wrong type', () => {
    assertFieldNamed(() => validatePrepInput(prepNonArrayContentIds()), 'contentIds');
  });

  it('rejects empty contentIds array', () => {
    assertFieldNamed(() => validatePrepInput(prepEmptyContentIds()), 'contentIds');
  });

  it('accepts missing configCid (optional)', () => {
    const result = validatePrepInput(prepMissingConfigCid());
    expect(result.contentIds).toEqual(['lens-post-1']);
  });
});

describe('validatePrepOutput', () => {
  it('parses a valid ok:true prep output', () => {
    const result: any = validatePrepOutput(validPrepOutput);
    expect(result.ok).toBe(true);
    expect(result.data.jobs).toHaveLength(1);
  });

  it('parses an ok:false envelope', () => {
    const result: any = validatePrepOutput(failedPrepOutput);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('no modules found');
  });

  it('includes trace on both branches', () => {
    const ok = validatePrepOutput(validPrepOutput);
    expect(ok.trace).toEqual([]);

    const fail = validatePrepOutput(failedPrepOutput);
    expect(fail.trace).toHaveLength(1);
  });

  it('rejects malformed data (missing jobs[0].id)', () => {
    assertFieldNamed(() => validatePrepOutput(makeMalformedPrepOutput()), 'id');
  });
});

// ============================================================================
// Single Action
// ============================================================================

describe('validateSingleInput', () => {
  it('parses a valid single input', () => {
    const result = validateSingleInput(validSingleInput);
    expect(result.job.id).toBe(
      '0x9a1600a648241726b0470d0b0b85df1d166e0aa74b88789b5f569294baa5a063',
    );
    expect(result.signature).toBeTruthy();
  });

  it('rejects missing signature', () => {
    assertFieldNamed(() => validateSingleInput(singleMissingSignature()), 'signature');
  });

  it('rejects job as wrong type', () => {
    assertFieldNamed(() => validateSingleInput(singleWrongTypeJob()), 'job');
  });

  it('rejects missing authorSafeAddress', () => {
    assertFieldNamed(() => validateSingleInput(singleMissingAuthorSafe()), 'authorSafeAddress');
  });

  it('accepts missing configCid (optional)', () => {
    const result = validateSingleInput(singleMissingConfigCid());
    expect(result.job.id).toBe(
      '0x9a1600a648241726b0470d0b0b85df1d166e0aa74b88789b5f569294baa5a063',
    );
  });

  it('accepts renderedContentIds (optional) — scopes the hasAgreement revoke check to the rendered content', () => {
    const rendered = ['0x9a1600a648241726b0470d0b0b85df1d166e0aa74b88789b5f569294baa5a063'];
    const result = validateSingleInput({ ...validSingleInput, renderedContentIds: rendered });
    expect(result.renderedContentIds).toEqual(rendered);
  });

  it('omits renderedContentIds when absent (optional)', () => {
    const result = validateSingleInput(validSingleInput);
    expect(result.renderedContentIds).toBeUndefined();
  });
});

describe('validateSingleOutput', () => {
  it('parses a valid ok:true single output', () => {
    const result: any = validateSingleOutput(validSingleOutput);
    expect(result.ok).toBe(true);
    expect(result.data.job.html).toBe('QmRenderedHtml');
  });

  it('parses an ok:false envelope', () => {
    const result: any = validateSingleOutput(failedSingleOutput);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('signer not authorised');
  });

  it('includes trace on both branches', () => {
    const ok = validateSingleOutput(validSingleOutput);
    expect(Array.isArray(ok.trace)).toBe(true);

    const fail = validateSingleOutput(failedSingleOutput);
    expect(fail.trace).toHaveLength(1);
  });

  it('rejects malformed data (missing data.job.html on S2SJob)', () => {
    assertFieldNamed(() => validateSingleOutput(makeMalformedSingleOutput()), 'html');
  });
});

// ============================================================================
// EvmUpdate Action
// ============================================================================

describe('validateEvmUpdateInput', () => {
  it('parses a valid evm-update input', () => {
    const result = validateEvmUpdateInput(validEvmUpdateInput);
    expect(result.publication).toBe('alice.soul2soul.eth');
    expect(result.jobs).toHaveLength(1);
  });

  it('rejects missing signature', () => {
    assertFieldNamed(() => validateEvmUpdateInput(evmMissingSignature()), 'signature');
  });

  it('rejects jobs as wrong type', () => {
    assertFieldNamed(() => validateEvmUpdateInput(evmNonArrayJobs()), 'jobs');
  });

  it('rejects empty jobs array WITHOUT remove entries', () => {
    assertFieldNamed(() => validateEvmUpdateInput(evmEmptyJobs()), 'jobs');
  });

  it('accepts empty jobs array when remove entries are present (revoke path)', () => {
    const result = validateEvmUpdateInput(evmEmptyJobsWithRemove());
    expect(result.jobs).toHaveLength(0);
    expect(result.remove).toHaveLength(1);
  });

  it('accepts empty jobs array when reset is true (reset-only path)', () => {
    const result = validateEvmUpdateInput({ ...validEvmUpdateInput, jobs: [], reset: true });
    expect(result.jobs).toHaveLength(0);
    expect(result.reset).toBe(true);
  });

  it('threads reset through when present (optional)', () => {
    const result = validateEvmUpdateInput({ ...validEvmUpdateInput, reset: true });
    expect(result.reset).toBe(true);
  });

  it('omits reset when absent (optional)', () => {
    const result = validateEvmUpdateInput(validEvmUpdateInput);
    expect(result.reset).toBeUndefined();
  });

  it('accepts missing preview (optional)', () => {
    const result = validateEvmUpdateInput(evmMissingPreview());
    expect(result.jobs).toHaveLength(1);
  });
});

describe('validateEvmUpdateOutput', () => {
  it('parses a valid ok:true evm-update output', () => {
    const result: any = validateEvmUpdateOutput(validEvmUpdateOutput);
    expect(result.ok).toBe(true);
    expect(result.data.cid).toBe('QmNewSiteRoot');
  });

  it('parses an ok:false envelope', () => {
    const result: any = validateEvmUpdateOutput(failedEvmUpdateOutput);
    expect(result.ok).toBe(false);
    expect(result.error).toBe('canPublish returned false');
  });

  it('includes trace on both branches', () => {
    const ok = validateEvmUpdateOutput(validEvmUpdateOutput);
    expect(Array.isArray(ok.trace)).toBe(true);

    const fail = validateEvmUpdateOutput(failedEvmUpdateOutput);
    expect(fail.trace).toHaveLength(1);
  });

  it('rejects malformed data (missing data.cid)', () => {
    assertFieldNamed(() => validateEvmUpdateOutput(makeMalformedEvmUpdateOutput()), 'cid');
  });
});

// ============================================================================
// Maintain-Cache action I/O (parallel per-publication cache pointer write)
// ============================================================================

const validMaintainCacheInput = {
  publication: 'test.soul2soul.eth',
  signature:
    '0x0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  authorSafeAddress: '0x0000000000000000000000000000000000000001',
  endpoints: {
    ipfsGateway: 'https://ipfs.transport-union.dev',
    rpcs: {
      L1: ['https://lb.drpc.live/ethereum/key'],
      L2: ['https://lb.drpc.live/base/key'],
    },
  },
};

describe('validateMaintainCacheInput', () => {
  it('parses a valid maintain-cache input', () => {
    const result = validateMaintainCacheInput(validMaintainCacheInput);
    expect(result.publication).toBe('test.soul2soul.eth');
    expect(result.endpoints.rpcs.L2).toHaveLength(1);
  });

  it('accepts missing preview (optional)', () => {
    const result = validateMaintainCacheInput(validMaintainCacheInput);
    expect(result.preview).toBeUndefined();
  });

  it('rejects missing publication', () => {
    const { publication, ...rest } = validMaintainCacheInput;
    expect(() => validateMaintainCacheInput(rest)).toThrow('publication');
  });

  it('rejects missing signature', () => {
    const { signature, ...rest } = validMaintainCacheInput;
    expect(() => validateMaintainCacheInput(rest)).toThrow('signature');
  });

  it('rejects missing endpoints.rpcs.L2', () => {
    const input = {
      ...validMaintainCacheInput,
      endpoints: { ipfsGateway: 'x', rpcs: { L1: ['a'], L2: [] } },
    };
    expect(() => validateMaintainCacheInput(input)).toThrow('L2');
  });
});

describe('validateMaintainCacheOutput', () => {
  it('parses an ok:true wrote result', () => {
    const result: any = validateMaintainCacheOutput({
      ok: true,
      action: 'maintain-cache',
      data: { cid: 'bafy...', wrote: true },
      trace: [],
    });
    expect(result.ok).toBe(true);
    expect(result.data.cid).toBe('bafy...');
    expect(result.data.wrote).toBe(true);
  });

  it('parses a steady-state (wrote:false) result', () => {
    const result: any = validateMaintainCacheOutput({
      ok: true,
      action: 'maintain-cache',
      data: { cid: '', wrote: false },
      trace: [],
    });
    expect(result.data.wrote).toBe(false);
  });

  it('rejects an ok:true envelope missing data.cid', () => {
    expect(() =>
      validateMaintainCacheOutput({
        ok: true,
        action: 'maintain-cache',
        data: { wrote: true },
        trace: [],
      }),
    ).toThrow('cid');
  });

  it('parses an ok:false envelope (loud failure)', () => {
    const result: any = validateMaintainCacheOutput({
      ok: false,
      action: 'maintain-cache',
      error: 'content_cache_test.soul2soul.eth pointer write failed: reverted',
      trace: [],
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('pointer write failed');
  });
});

// ============================================================================
// Single render output — new maintainCache drift signal
// ============================================================================

describe('validateSingleOutput — maintainCache drift signal', () => {
  it('accepts data.maintainCache:true (cache drift flagged)', () => {
    const base: any = validSingleOutput;
    const result: any = validateSingleOutput({
      ...base,
      data: { ...(base as any).data, maintainCache: true },
    } as any);
    expect(result.ok).toBe(true);
    expect(result.data.maintainCache).toBe(true);
  });

  it('accepts data.maintainCache omitted (backward compatible)', () => {
    const result: any = validateSingleOutput(validSingleOutput);
    expect(result.data.maintainCache).toBeUndefined();
  });
});

// ============================================================================
// Single render output — optional slug-change removals
// ============================================================================

describe('validateSingleOutput — optional remove', () => {
  it('accepts data.remove entries with path and replacedBy', () => {
    const base: any = validSingleOutput;
    const remove = [{ path: '/posts/old-slug', replacedBy: 'lens-post-1' }];
    const result: any = validateSingleOutput({
      ...base,
      data: { ...base.data, remove },
    } as any);
    expect(result.ok).toBe(true);
    expect(result.data.remove).toEqual(remove);
  });

  it('accepts data.remove omitted (backward compatible)', () => {
    const result: any = validateSingleOutput(validSingleOutput);
    expect(result.data.remove).toBeUndefined();
  });

  it('rejects a remove entry without path', () => {
    const base: any = validSingleOutput;
    assertFieldNamed(
      () =>
        validateSingleOutput({
          ...base,
          data: { ...base.data, remove: [{ replacedBy: 'lens-post-1' }] },
        } as any),
      'path',
    );
  });
});

// ============================================================================
// s2sPublicContentSchema — one union, two envelope versions
// ============================================================================

describe('s2sPublicContentSchema', () => {
  const v1 = {
    specVersion: '1',
    author: '0x1111111111111111111111111111111111111111',
    postType: 'post',
    mediaType: 'text/markdown',
    parent: '',
    position: '',
    publication: 'example.eth',
    locale: 'en',
    createdAt: 1700000000,
    tags: ['a', 'b'],
    plaintextHash: '0x' + 'ab'.repeat(32),
  };

  const v2 = {
    specVersion: '2',
    author: '0x1111111111111111111111111111111111111111',
    postType: 'post',
    mediaType: 'text/markdown',
    parent: '',
    position: '',
    publication: 'example.eth',
    locale: 'en',
    creationDate: 1700000000,
    modifiedDate: 1700000100,
    tags: ['a', 'b'],
    plaintextHash: '0x' + 'ab'.repeat(32),
  };

  it('accepts a v1 item', () => {
    expect(s2sPublicContentSchema.safeParse(v1).success).toBe(true);
  });

  it('accepts a v2 item', () => {
    const parsed = s2sPublicContentSchema.safeParse(v2) as { success: boolean; data?: any };
    expect(parsed.success).toBe(true);
    expect(parsed.data.creationDate).toBe(1700000000);
    expect(parsed.data.modifiedDate).toBe(1700000100);
  });

  it('rejects a v2 item missing modifiedDate', () => {
    const { modifiedDate, ...missing } = v2;
    expect(s2sPublicContentSchema.safeParse(missing).success).toBe(false);
  });

  it('rejects a v2 item missing creationDate', () => {
    const { creationDate, ...missing } = v2;
    expect(s2sPublicContentSchema.safeParse(missing).success).toBe(false);
  });

  it('rejects a v1 item missing createdAt', () => {
    const { createdAt, ...missing } = v1;
    expect(s2sPublicContentSchema.safeParse(missing).success).toBe(false);
  });

  it('rejects a v2 specVersion carrying createdAt instead of the two dates', () => {
    const { creationDate, modifiedDate, ...rest } = v2;
    const asV1Shape = { ...rest, createdAt: 1700000000 };

    expect(s2sPublicContentSchema.safeParse(asV1Shape).success).toBe(false);
    // Rejected by the v1 branch's specVersion guard, not by a missing field.
    expect(s2sPublicContentSchemaV1.safeParse(asV1Shape).success).toBe(false);
  });
});
