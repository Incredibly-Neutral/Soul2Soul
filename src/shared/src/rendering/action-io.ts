import { z } from 'zod';
import { jobSchema } from './schemas';
import { isBodyMap } from '../manuscript/types';
import type { EvmUpdateInput, MaintainCacheInput, SingleInput } from '../lit/actions/types';

// ============================================================================
// Author address schema
// ============================================================================

export const authorAddressSchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, 'Author must be a 0x address');

// ============================================================================
// S2SPublicContent (digested public metadata)
//
// One union of two shapes, keyed on specVersion. v1 carries the single
// createdAt; v2 carries creationDate (genesis record time) and modifiedDate
// (this version's record time). The v2 branch pins specVersion to the literal
// "2", and the v1 branch refuses that literal, so a v2 item cannot fall back
// to the v1 branch when a date is misspelled or missing.
// ============================================================================

/**
 * `label` — the public, UNSIGNED short name of a manuscript (v2 only).
 *
 * It is not a field of the S2SContentV2 struct, so the signature and the
 * objectId are the same with it and without it; that is also why it must never
 * be the reason an item fails this schema. The field is therefore typed on
 * `unknown` and normalised rather than validated: a producer writing a non-string
 * (null, a number, an object, an array) or a blank leaves the item parseable and
 * the name resolves to absent, which a displayer reads as "use the genesis id".
 * Rejecting instead would turn one cosmetic unsigned field into a
 * `malformed-item` and drop a manuscript whose signature verifies.
 *
 * A label that normalises to absent loses the KEY, not just the value: `jcs`
 * throws on an own key holding `undefined`, so a public part that kept one would
 * poison any later canonicalisation.
 *
 * A v1 public part has no such field and strips a stray one: v1 bytes are frozen,
 * so a label there is unsigned noise with nothing to attach it to.
 */
const v2PublicShape = z.object({
  specVersion: z.literal('2'),
  author: authorAddressSchema,
  postType: z.string().min(1, 'postType is required'),
  mediaType: z.string().min(1, 'mediaType is required'),
  parent: z.string(),
  position: z.string(),
  publication: z.string().min(1, 'publication is required'),
  locale: z.string().min(1, 'locale is required'),
  creationDate: z.number().int('creationDate must be a unix timestamp (integer)'),
  modifiedDate: z.number().int('modifiedDate must be a unix timestamp (integer)'),
  base: z.string().optional(),
  tags: z.array(z.string()),
  attributes: z.record(z.unknown()).optional(),
  plaintextHash: z.string().min(1, 'plaintextHash is required'),
  label: z.unknown().optional(),
});

type V2PublicShape = Omit<z.infer<typeof v2PublicShape>, 'label'> & { label?: string };

/**
 * Normalise the label and drop the key when there is none. Destructuring is what
 * removes it: `{ ...pub, label: undefined }` would keep an own key holding
 * `undefined`, and `jcs` throws on that.
 */
export const s2sPublicContentSchemaV2 = v2PublicShape.transform((pub): V2PublicShape => {
  const { label, ...rest } = pub;
  return typeof label === 'string' && label.trim() !== ''
    ? { ...rest, label: label.trim() }
    : rest;
});

export const s2sPublicContentSchemaV1 = z.object({
  specVersion: z
    .string()
    .min(1, 'specVersion is required')
    .refine((v) => v !== '2', 'specVersion "2" requires creationDate and modifiedDate'),
  author: authorAddressSchema,
  postType: z.string().min(1, 'postType is required'),
  mediaType: z.string().min(1, 'mediaType is required'),
  parent: z.string(),
  position: z.string(),
  publication: z.string().min(1, 'publication is required'),
  locale: z.string().min(1, 'locale is required'),
  createdAt: z.number().int('createdAt must be a unix timestamp (integer)'),
  base: z.string().optional(),
  tags: z.array(z.string()),
  attributes: z.record(z.unknown()).optional(),
  plaintextHash: z.string().min(1, 'plaintextHash is required'),
});

export const s2sPublicContentSchema = z.union([
  s2sPublicContentSchemaV2,
  s2sPublicContentSchemaV1,
]);

// ============================================================================
// S2SContentItem — three storage layouts
//
// The v1/v2 layout holds one `body` string. The v3 layout holds one body per
// key holder under `bodies`, keyed by the key holder's name (`s2s`, plus a
// publication's own key when it has one). The two are told apart by which key
// is present, not by public.specVersion: a v3 item still carries the v2
// envelope. Acceptance of the v1/v2 shape is unchanged.
// ============================================================================

const s2sContentItemSchemaWithBody = z.object({
  public: s2sPublicContentSchema,
  objectId: z.string().min(1, 'objectId is required'),
  encryption: z.boolean(),
  body: z.string(),
});

export const s2sContentItemSchemaV3 = z.object({
  public: s2sPublicContentSchemaV2,
  objectId: z.string().min(1, 'objectId is required'),
  encryption: z.boolean(),
  bodies: z.record(z.string(), z.string()),
});

// ============================================================================
// An item that carries both layouts is ambiguous. The body branch strips
// unknown keys, so parsing it would silently drop `bodies` and lose a
// ciphertext; no producer writes both, so refuse the input rather than pick a
// layout. Only a `bodies` that could hold a map counts as the other layout: a
// null, undefined, array or primitive `bodies` beside a `body` is a stray key,
// parses as the legacy item it is, and reads through itemBodies as that body.
const rejectBothLayouts = z.any().superRefine((raw: unknown, ctx) => {
  if (raw === null || typeof raw !== 'object') return;
  const { body, bodies } = raw as { body?: unknown; bodies?: unknown };
  if (typeof body !== 'string' || !isBodyMap(bodies)) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: 'item carries both `body` and `bodies`; the storage layout is one or the other',
  });
});

export const s2sContentItemSchema = rejectBothLayouts.pipe(
  z.union([s2sContentItemSchemaV3, s2sContentItemSchemaWithBody]),
);

// ============================================================================
// S2SContentBody (what goes into .body)
// ============================================================================

export const s2sContentBodySchema = z.object({
  title: z.string().min(1, 'title is required'),
  slug: z.string().min(1, 'slug is required'),
  content: z.string().min(1, 'content is required'),
  custom: z.record(z.unknown()).optional(),
});

// ============================================================================
// Shared ActionResult shape — used by every Lit action
// ============================================================================
const ActionResultSchema = <T extends z.ZodTypeAny>(dataSchema: T) =>
  z.discriminatedUnion('ok', [
    z.object({
      ok: z.literal(true),
      action: z.string(),
      data: dataSchema,
      trace: z.array(z.any()),
    }),
    z.object({
      ok: z.literal(false),
      action: z.string(),
      error: z.string(),
      trace: z.array(z.any()),
    }),
  ]);

// ============================================================================
// Prep Action I/O
// ============================================================================

export const PrepActionInputSchema = z.object({
  publication: z.string().min(1, 'publication ENS name is required'),
  contentIds: z.array(z.string()).min(1, 'contentIds must have at least one item'),
  configCid: z.string().optional(),
  prevRootCid: z.string().optional(),
  revoke: z
    .array(
      z.object({
        id: z.string().min(1),
        slug: z.string().optional(),
        locale: z.string().optional(),
        postType: z.string().optional(),
      }),
    )
    .optional(),
  endpoints: z.object({
    ipfsGateway: z.string().optional(),
    ipfsGatewayAuth: z.string().optional(),
    rpcs: z.object({
      L1: z.array(z.string()).min(1, 'L1 rpcs required'),
      L2: z.array(z.string()).min(1, 'L2 rpcs required'),
    }),
  }),
});

export type PrepActionInput = z.infer<typeof PrepActionInputSchema>;

export const PrepActionOutputSchema = ActionResultSchema(
  z.object({
    jobs: z.array(jobSchema),
    remove: z
      .array(
        z.object({
          path: z.string(),
          replacedBy: z.string().optional(),
        }),
      )
      .optional(),
  }),
);

export type PrepActionOutput = z.infer<typeof PrepActionOutputSchema>;

// ============================================================================
// Validation helpers
// ============================================================================

export function validatePrepInput(input: unknown): PrepActionInput {
  const result = PrepActionInputSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Prep action input validation failed:\n${issues}`);
  }
  return result.data;
}

export function validatePrepOutput(output: unknown): PrepActionOutput {
  const result = PrepActionOutputSchema.safeParse(output);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Prep action output validation failed:\n${issues}`);
  }
  return result.data;
}

// ============================================================================
// Single Action I/O
// ============================================================================

/**
 * How the caller signed: `eoa` (absent) by recovery, `erc1271` by the Safe
 * itself. In the schema, not only in the interface: the validator strips keys
 * it does not know, so a field the action reads but the schema omits reaches
 * the gate as `eoa` and an ERC-1271 proof fails the signature check.
 */
const signatureSchemeSchema = z.enum(['eoa', 'erc1271']);

export const SingleActionInputSchema = z.object({
  job: jobSchema,
  signature: z.string().min(1, 'signature is required'),
  signatureScheme: signatureSchemeSchema.optional(),
  authorSafeAddress: z.string().min(1, 'authorSafeAddress is required'),
  publication: z.string().min(1, 'publication ENS name is required'),
  configCid: z.string().optional(),
  preview: z.boolean().optional(),
  // Whether the render action runs unsigned (no PKP signature, no on-chain
  // write). True for dev and preview, false for publish. Optional because the
  // deployed render actions predate it; the render action released in 0.1.4
  // reads it.
  unsigned: z.boolean().optional(),
  maintainCache: z.boolean().optional(),
  // The id(s) the caller rendered — the render action scopes its on-chain
  // hasAgreement revoke check to these ids ONLY. A cascade/ripple destination is
  // never hasAgreement-checked (a destination pinned via query.genesis may never
  // have been under an agreement; hasAgreement=false there must not
  // revoke-and-remove a live page). Optional for backward compatibility with
  // direct callers that do not drive a revoke-driven render.
  renderedContentIds: z.array(z.string()).optional(),
  endpoints: z.object({
    ipfsGateway: z.string().optional(),
    ipfsGatewayAuth: z.string().optional(),
    rpcs: z.object({
      L1: z.array(z.string()).min(1, 'L1 rpcs required'),
      L2: z.array(z.string()).min(1, 'L2 rpcs required'),
    }),
  }),
});

export type SingleActionInput = z.infer<typeof SingleActionInputSchema>;

export const DataAvailabilityEntrySchema = z.object({
  kind: z.enum(['config', 'template', 'data']),
  genesis: z.string().optional(),
  cid: z.string().optional(),
  reason: z.string(),
  fatal: z.boolean(),
});

export const RenderRemoveEntrySchema = z.object({
  path: z.string().min(1, 'path is required'),
  replacedBy: z.string().optional(),
});

export type RenderRemoveEntry = z.infer<typeof RenderRemoveEntrySchema>;

/**
 * Parse a render action's `data.remove`. Malformed entries are dropped with a
 * warning rather than aborting the run; only successful render envelopes reach
 * the orchestrator's remove merge.
 */
export function sanitizeRenderRemove(raw: unknown): RenderRemoveEntry[] {
  if (!Array.isArray(raw)) {
    if (raw !== undefined && raw !== null) {
      console.warn('drop malformed render remove: expected an array');
    }
    return [];
  }
  const out: RenderRemoveEntry[] = [];
  for (const item of raw) {
    const parsed = RenderRemoveEntrySchema.safeParse(item);
    if (parsed.success) out.push(parsed.data);
    else console.warn(`drop malformed render remove: ${JSON.stringify(item)}`);
  }
  return out;
}

export const SingleActionOutputSchema = ActionResultSchema(
  z.object({
    job: jobSchema,
    html: z.string().optional(),
    timestamp: z.string(),
    // Cache-drift signal (see SingleData.maintainCache): the orchestrator fires
    // the parallel maintain-cache action when true.
    maintainCache: z.boolean().optional(),
    // Structured availability report: every data-fetch failure classified.
    availability: z.array(DataAvailabilityEntrySchema).optional(),
    // Stale paths the render action asks the orchestrator to remove.
    remove: z.array(RenderRemoveEntrySchema).optional(),
  }),
);

export type SingleActionOutput = z.infer<typeof SingleActionOutputSchema>;

// ============================================================================
// Compile-time sentinel: interface ↔ schema must match
// ============================================================================

type _AssertSingleInputMatches = SingleInput extends SingleActionInput ? true : never;

// ============================================================================
// Validation helpers
// ============================================================================

export function validateSingleInput(input: unknown): SingleActionInput {
  const result = SingleActionInputSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Single action input validation failed:\n${issues}`);
  }
  return result.data;
}

export function validateSingleOutput(output: unknown): SingleActionOutput {
  const result = SingleActionOutputSchema.safeParse(output);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Single action output validation failed:\n${issues}`);
  }
  return result.data;
}

// ============================================================================
// EvmUpdate Action I/O
// ============================================================================

export const EvmUpdateActionInputSchema = z
  .object({
    publication: z.string().min(1, 'publication ENS name is required'),
    // `jobs` may be empty ONLY when remove entries are present (a revoke with
    // no matching ripple renders zero active jobs but still removes the revoked
    // path) OR when `reset` is true (a reset-only run skips rendering entirely
    // and rebuilds the tree fresh from assets). The refine below enforces that
    // invariant.
    jobs: z.array(jobSchema),
    signature: z.string().min(1, 'signature is required'),
    signatureScheme: signatureSchemeSchema.optional(),
    authorSafeAddress: z.string().min(1, 'authorSafeAddress is required'),
    preview: z.boolean().optional(),
    // The CID a batch expects the published record to name before it writes.
    // Later batches pass the root the previous batch returned; the action
    // aborts before copying or writing when the record names anything else, so
    // a node that is behind cannot drop an earlier batch's pages. Publish only:
    // a dev/preview batch writes no contenthash, so its record cannot carry one.
    baseCid: z.string().min(1, 'baseCid must be a non-empty string').optional(),
    // A reset drops the existing MFS tree (including root index.html), keeps
    // assets, and rewrites contenthash_wrapped. See RFC-reset-tree-button.md.
    reset: z.boolean().optional(),
    remove: z
      .array(
        z.object({
          path: z.string(),
          replacedBy: z.string().optional(),
        }),
      )
      .optional(),
    endpoints: z.object({
      ipfsGateway: z.string().optional(),
      ipfsGatewayAuth: z.string().optional(),
      rpcs: z.object({
        L1: z.array(z.string()).min(1, 'L1 rpcs required'),
        L2: z.array(z.string()).min(1, 'L2 rpcs required'),
      }),
    }),
  })
  .refine(
    (data) =>
      data.jobs.length > 0 ||
      (data.remove != null && data.remove.length > 0) ||
      data.reset === true,
    {
      message:
        'jobs must have at least one item, or remove entries must be provided (revoke path), or reset must be true (reset path)',
      path: ['jobs'],
    },
  );

export type EvmUpdateActionInput = z.infer<typeof EvmUpdateActionInputSchema>;

export const EvmUpdateActionOutputSchema = ActionResultSchema(
  z.object({
    cid: z.string().min(1, 'cid is required'),
  }),
);

export type EvmUpdateActionOutput = z.infer<typeof EvmUpdateActionOutputSchema>;

// ============================================================================
// Compile-time sentinel: interface ↔ schema must match
// ============================================================================

type _AssertEvmUpdateInputMatches = EvmUpdateInput extends EvmUpdateActionInput ? true : never;

// ============================================================================
// Validation helpers
// ============================================================================

export function validateEvmUpdateInput(input: unknown): EvmUpdateActionInput {
  const result = EvmUpdateActionInputSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`EvmUpdate action input validation failed:\n${issues}`);
  }
  return result.data;
}

export function validateEvmUpdateOutput(output: unknown): EvmUpdateActionOutput {
  const result = EvmUpdateActionOutputSchema.safeParse(output);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`EvmUpdate action output validation failed:\n${issues}`);
  }
  return result.data;
}

// ============================================================================
// Maintain-Cache Action I/O
// ============================================================================

export const MaintainCacheActionInputSchema = z.object({
  publication: z.string().min(1, 'publication ENS name is required'),
  signature: z.string().min(1, 'signature is required'),
  signatureScheme: signatureSchemeSchema.optional(),
  authorSafeAddress: z.string().min(1, 'authorSafeAddress is required'),
  preview: z.boolean().optional(),
  endpoints: z.object({
    ipfsGateway: z.string().optional(),
    ipfsGatewayAuth: z.string().optional(),
    rpcs: z.object({
      L1: z.array(z.string()).min(1, 'L1 rpcs required'),
      L2: z.array(z.string()).min(1, 'L2 rpcs required'),
    }),
  }),
});

export type MaintainCacheActionInput = z.infer<typeof MaintainCacheActionInputSchema>;

export const MaintainCacheActionOutputSchema = ActionResultSchema(
  z.object({
    // cid may be EMPTY (''): steady state (no drift to merge) returns
    // { cid: '', wrote: false } — zero writes. Required-but-may-be-empty,
    // matching MaintainCacheData.cid: string. "missing" (undefined) still
    // fails validation.
    cid: z.string(),
    wrote: z.boolean().optional(),
  }),
);

export type MaintainCacheActionOutput = z.infer<typeof MaintainCacheActionOutputSchema>;

// ============================================================================
// Compile-time sentinel: interface ↔ schema must match
// ============================================================================

type _AssertMaintainCacheInputMatches = MaintainCacheInput extends MaintainCacheActionInput
  ? true
  : never;

// ============================================================================
// Validation helpers
// ============================================================================

export function validateMaintainCacheInput(input: unknown): MaintainCacheActionInput {
  const result = MaintainCacheActionInputSchema.safeParse(input);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`MaintainCache action input validation failed:\n${issues}`);
  }
  return result.data;
}

export function validateMaintainCacheOutput(output: unknown): MaintainCacheActionOutput {
  const result = MaintainCacheActionOutputSchema.safeParse(output);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`MaintainCache action output validation failed:\n${issues}`);
  }
  return result.data;
}
