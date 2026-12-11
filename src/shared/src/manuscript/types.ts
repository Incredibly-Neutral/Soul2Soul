// ============================================================================
// Manuscript types — the authored thing and its proof.
//
// A manuscript is what an author signs: the public metadata (S2SPublicContent),
// the body (S2SContentBody, possibly encrypted), the digest that names it
// (objectId), and the signature over it (S2SProof). The author is the author
// Safe's bare address; the signature is EIP-712 over the canonical form in
// ./identity.
//
// Everything here is dependency-free — no zod, no viem, no ethers import — so
// the types can travel into a Lit Action bundle (INV-7) and into a browser
// plugin without dragging a validator along.
// ============================================================================

// ============================================================================
// Content-Item types (canonical — identity/provenance)
// Replaces the old Lens-era S2SBody/S2SPublicContent/S2SContentItem.
// Author identity: the author Safe's bare address. Signed via EIP-712.
// ============================================================================

/** An author address: the Safe that signs, as a bare 0x address. */
export type Address = `0x${string}`;

/** The PUBLIC, queryable, SIGNED metadata. Every field here is signed via EIP-712. */
export interface S2SPublicContent {
  specVersion: string; // envelope/format version, e.g. "1" — pins canonicalization + algos
  author: Address; // the author Safe
  postType: string; // S2S kind (post/page); NOT how to parse the body
  mediaType: string; // how to parse the body, e.g. "text/markdown" | "text/html"
  parent: string;
  position: string;
  publication: string;
  locale: string;
  createdAt: number; // unix seconds; this version's timestamp
  base?: string;
  tags: string[]; // public + queryable → MUST be signed
  attributes?: Record<string, unknown>; // public + queryable → MUST be signed
  plaintextHash: string; // keccak256 of the canonical secret JSON (computed before encryption)
}

/**
 * v2 of the signed public metadata. Same fields in the same order, except the
 * single `createdAt` becomes two signed dates:
 *   creationDate — signing time of the genesis version (the document's birth)
 *   modifiedDate — signing time of this version
 * Both unix seconds. The different struct name and shape give a different type
 * hash, so v1 items keep verifying under S2S_TYPES and v2 items under S2S_TYPES_V2.
 */
export interface S2SPublicContentV2 {
  specVersion: string;
  author: Address;
  postType: string;
  mediaType: string;
  parent: string;
  position: string;
  publication: string;
  locale: string;
  creationDate: number;
  modifiedDate: number;
  base?: string;
  tags: string[];
  attributes?: Record<string, unknown>;
  plaintextHash: string;
  /**
   * A short name/title for the manuscript, public but UNSIGNED.
   *
   * The real title sits inside the ciphertext, where a reader needs a key to
   * reach it. The label is what a listing shows instead: it rides on the stored
   * public part and is deliberately absent from S2S_TYPES_V2, so it is not
   * committed by the signature and an item's objectId is the same bytes with it
   * and without it. Absent means the genesis id, resolved by whoever displays
   * it and never stored here.
   */
  label?: string;
}

/** EIP-712 author signature over S2SPublicContent */
export interface S2SProof {
  type: 'eip712';
  signer: `0x${string}`; // eoa: the recovered EOA; erc1271: the Safe address
  signature: `0x${string}`; // eoa: the EIP-712 signature; erc1271: the packed Safe signature
  /** Absent means 'eoa' (items written before Safe signatures existed). */
  scheme?: 'eoa' | 'erc1271';
}

/** The stored object — one flat shape, no discriminated union */
export interface S2SContentItem {
  public: S2SPublicContent; // signed
  objectId: string; // = EIP-712 digest of `public` (available pre-upload, pre-CID)
  proof: S2SProof;
  encryption: boolean; // true → `body` is ciphertext; false → `body` is stringified JSON
  body: string; // ciphertext OR JSON.stringify({ title, slug, content, custom })
}

/** The stored object for a v2 envelope */
export interface S2SContentItemV2 {
  public: S2SPublicContentV2; // signed
  objectId: string;
  proof: S2SProof;
  encryption: boolean;
  body: string;
}

/**
 * The key the protocol's PKP holds; every item has this body.
 *
 * A body map is keyed by key holder name: `s2s` is the protocol key, and a
 * publication with its own key adds its own entry beside it. The name is the
 * key holder, not a CID or a fingerprint, so a reader asks for "the s2s body"
 * and a publication asks for "my body" without resolving anything first.
 */
export const S2S_BODIES_KEY = 's2s';

/**
 * The stored object, storage layout v3: one body per key holder, keyed by the
 * key holder's name (`s2s` today; a publication with its own key adds its own
 * entry). The envelope is unchanged — still specVersion 2 — so objectId,
 * plaintextHash and the EIP-712 type hash are the same bytes as the v2 item's.
 *
 * v3 storage pairs with the v2 envelope; a v1-envelope item is never rewritten.
 */
export interface S2SContentItemV3 {
  public: S2SPublicContentV2; // signed
  objectId: string;
  proof: S2SProof;
  encryption: boolean;
  bodies: Record<string, string>; // key holder name → ciphertext or stringified JSON
}

/**
 * Any stored item, over the three storage layouts. v1/v2 carry a single `body`;
 * v3 carries `bodies`. Discriminate on the presence of `bodies`, not on
 * public.specVersion: a v3 item is still an envelope v2 item.
 */
export type AnyS2SContentItem = S2SContentItem | S2SContentItemV2 | S2SContentItemV3;

/**
 * One member of a folder collection, as it sits inside the bundle's body.
 * Members are not signed individually: the bundle is signed once and the
 * press expands it into N page bodies after a single decrypt.
 */
export interface S2SCollectionItem {
  key: string;
  title: string;
  slug: string;
  content: string;
  postType?: string;
  position?: number;
  parent?: number;
  locale?: string;
  tags?: string[];
  custom?: Record<string, unknown>;
}

/** The collection half of a bundle body: a folder slug and its ordered members. */
export interface S2SCollectionDocument {
  slug: string;
  items: S2SCollectionItem[];
}

/** What goes into the body field of S2SContentItem (the content, optionally encrypted) */
export interface S2SContentBody {
  title: string;
  slug: string;
  content: string;
  custom?: Record<string, unknown>;
  collection?: S2SCollectionDocument;
}

// ============================================================================
// EIP-712 constants
// ============================================================================

export const S2S_DOMAIN = {
  name: 'S2S Content',
  version: '1',
  chainId: 8453, // Base
} as const;

export const S2S_TYPES = {
  S2SContent: [
    { name: 'specVersion', type: 'string' },
    { name: 'author', type: 'string' },
    { name: 'plaintextHash', type: 'bytes32' },
    { name: 'postType', type: 'string' },
    { name: 'mediaType', type: 'string' },
    { name: 'parent', type: 'string' },
    { name: 'position', type: 'string' },
    { name: 'publication', type: 'string' },
    { name: 'locale', type: 'string' },
    { name: 'createdAt', type: 'uint256' },
    { name: 'base', type: 'string' },
    { name: 'tagsHash', type: 'bytes32' },
    { name: 'attributesHash', type: 'bytes32' },
  ],
};

export const S2S_TYPES_V2 = {
  S2SContentV2: [
    { name: 'specVersion', type: 'string' },
    { name: 'author', type: 'string' },
    { name: 'plaintextHash', type: 'bytes32' },
    { name: 'postType', type: 'string' },
    { name: 'mediaType', type: 'string' },
    { name: 'parent', type: 'string' },
    { name: 'position', type: 'string' },
    { name: 'publication', type: 'string' },
    { name: 'locale', type: 'string' },
    { name: 'creationDate', type: 'uint256' },
    { name: 'modifiedDate', type: 'uint256' },
    { name: 'base', type: 'string' },
    { name: 'tagsHash', type: 'bytes32' },
    { name: 'attributesHash', type: 'bytes32' },
  ],
};

// ============================================================================
// Helpers
// ============================================================================

/**
 * True when a `bodies` value could actually hold a body map. A null,
 * undefined, array or primitive does not: it is a stray key on an item whose
 * layout is its single `body`.
 */
export function isBodyMap(value: unknown): value is Record<string, string> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The bodies of an item, whatever storage layout it was written in. v3 returns
 * its map; v1/v2 wrap their single `body` under the protocol's key.
 *
 * A `bodies` value that cannot hold a map (null, undefined, an array, any
 * non-object) is a stray key, not a layout: the item falls back to a string
 * `body` when it has one, because that is the body it has always rendered from.
 * Only an item with neither yields an empty map.
 */
export function itemBodies(item: AnyS2SContentItem): Record<string, string> {
  const bodies = 'bodies' in item ? (item as { bodies?: unknown }).bodies : undefined;
  if (isBodyMap(bodies)) return bodies;
  const legacy = (item as { body?: unknown }).body;
  return typeof legacy === 'string' ? { [S2S_BODIES_KEY]: legacy } : {};
}

/**
 * The body a given key holder can read. Defaults to the protocol's key, which
 * every item has; undefined when that holder has no entry.
 *
 * Only own keys count. `constructor`, `toString` and `__proto__` resolve
 * through the prototype chain on a plain object, so indexing without the own
 * check hands back the Object constructor or a function where a body belongs.
 */
export function bodyForKey(
  item: AnyS2SContentItem,
  key: string = S2S_BODIES_KEY,
): string | undefined {
  const bodies = itemBodies(item);
  if (!Object.hasOwn(bodies, key)) return undefined;
  const body = bodies[key];
  return typeof body === 'string' ? body : undefined;
}

// ============================================================================
// Body — discriminated union on encryption (LEGACY, keep for action compatibility)
// Superseded by the flat S2SContentItem above
// ============================================================================

export interface S2SBodyBase {
  id: string; // Lens post ID
  author: string; // Ethereum address
  locale: string;
  parent: string;
  position: string;
  postType: string;
  creationDate: string;
  modifiedDate: string;
  tags: string[];
  attributes?: any;
  publication?: string;
  base?: string;
}

export interface S2SBodyPlain extends S2SBodyBase {
  encryption: false;
  content: string;
  title: string;
  slug: string;
  custom?: any;
  collection?: S2SCollectionDocument;
}

export interface S2SBodyEncrypted extends S2SBodyBase {
  encryption: true;
}

export type S2SBody = S2SBodyPlain | S2SBodyEncrypted;
