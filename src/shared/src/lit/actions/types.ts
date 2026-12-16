import { S2SJob } from '../../rendering/types';

export type ActionResult<T> =
  | { ok: true; action: string; data: T; trace: any[] }
  | { ok: false; action: string; error: string; trace: any[] };

/**
 * Structured data-availability entry produced by the render action.
 * Every data-fetch failure is classified as exactly one kind:
 *   - "config"   — publication config fetch/parse failure (FATAL)
 *   - "template" — render template fetch/parse failure (FATAL)
 *   - "data"     — content/data-source fetch failure, e.g. IPFS cat of a
 *                  content CID or a decrypt failure (NON-FATAL, skip-and-continue)
 */
export interface DataAvailabilityEntry {
  kind: 'config' | 'template' | 'data';
  /** bytes32 genesis id (present for "data" entries) */
  genesis?: string;
  /** IPFS CID of the unavailable resource (present when known) */
  cid?: string;
  /** Human-readable failure reason */
  reason: string;
  /** Whether this failure prevents the render from completing */
  fatal: boolean;
}

/**
 * A caller-named revocation. `id` is the genesis; the rest is the item's
 * identity, because a retracted item's stored body keeps its public part but
 * loses its slug (the version log tombstones it), and the page path needs one.
 */
export interface RevokeTarget {
  id: string;
  slug?: string;
  locale?: string;
  postType?: string;
}

/**
 * How the caller proved the identity it names. An EOA recovers to its address;
 * a Safe answers ERC-1271 for its own threshold. The identity is always
 * `authorSafeAddress` (or the publication Safe where the gate is stricter), and
 * `signature` is the proof over `hashMessage('lit actions auth')`.
 */
export type SignatureScheme = 'eoa' | 'erc1271';

export interface PrepInput {
  publication: string;
  contentIds: string[];
  configCid?: string;
  prevRootCid?: string;
  /** Ids the caller is revoking; prep derives each page path and removes it. */
  revoke?: RevokeTarget[];
  endpoints: {
    ipfsGateway?: string;
    ipfsGatewayAuth?: string;
    rpcs: { L1: string[]; L2: string[] };
  };
}
export interface PrepData {
  jobs: S2SJob[];
  remove?: { path: string; replacedBy?: string }[];
}

export interface SingleInput {
  job: S2SJob;
  /** Signature over `hashMessage('lit actions auth')` by the identity named below. */
  signature: string;
  /** `eoa` (default) or a Safe answering ERC-1271. */
  signatureScheme?: SignatureScheme;
  authorSafeAddress: string;
  publication: string;
  configCid?: string;
  preview?: boolean;
  /**
   * True when the render is unsigned: no PKP signature, no on-chain write.
   * Dev and preview set it; publish does not. Optional because the deployed
   * render actions predate it.
   */
  unsigned?: boolean;
  maintainCache?: boolean;
  // The id(s) the caller rendered (the orchestrator's contentIds). The render
  // action scopes its on-chain hasAgreement revoke check to these ids ONLY — a
  // cascade/ripple destination (e.g. home) is never hasAgreement-checked, because
  // a destination pinned via query.genesis may never have been under an agreement.
  renderedContentIds?: string[];
  endpoints: {
    ipfsGateway?: string;
    ipfsGatewayAuth?: string;
    rpcs: { L1: string[]; L2: string[] };
  };
}
export interface SingleData {
  job: S2SJob;
  html?: string;
  timestamp: string;
  // True on a successful render that observed archive drift (cache write-back
  // would fire / did fire). The orchestrator uses this as the signal to fire
  // the dedicated maintain-cache action in its own fresh session. Optional for
  // backward compatibility with existing render callers/envelopes.
  maintainCache?: boolean;
  /** Structured availability report: every data-fetch failure classified by kind. */
  availability?: DataAvailabilityEntry[];
  /** Stale paths to remove, e.g. a slug change; optional for older render actions. */
  remove?: { path: string; replacedBy?: string }[];
}

// ============================================================================
// EVM Update (merged/evm) — updates IPFS root CID on-chain
// ============================================================================
export interface EvmUpdateInput {
  publication: string;
  jobs: S2SJob[];
  /** Signature over `hashMessage('lit actions auth')` by the identity named below. */
  signature: string;
  /** `eoa` (default) or a Safe answering ERC-1271. */
  signatureScheme?: SignatureScheme;
  authorSafeAddress: string;
  preview?: boolean;
  // The CID a batch expects the published record to name before it writes.
  baseCid?: string;
  // Reset drops the existing MFS tree (incl. home index.html), keeps assets,
  // and rewrites contenthash_wrapped. Publication-owner gated (canReset).
  reset?: boolean;
  remove?: { path: string; replacedBy?: string }[];
  endpoints: {
    ipfsGateway?: string;
    ipfsGatewayAuth?: string;
    rpcs: { L1: string[]; L2: string[] };
  };
}

export interface EvmUpdateData {
  cid: string;
  trace?: any[];
}

// ============================================================================
// Maintain-Cache (parallel per-publication archive pointer write)
// ============================================================================
// Fired by the orchestrator after a successful render whose envelope flagged
// pending cache drift. Runs in its OWN fresh Lit session (own 50-request budget,
// young provider) mirroring the conditions under which the update action's
// setText is provably reliable — versus the render inline write-back firing at
// the tail of a heavy session. See press/actions/src/maintain-cache/main.ts.
export interface MaintainCacheInput {
  publication: string;
  /** Signature over `hashMessage('lit actions auth')` by the identity named below. */
  signature: string;
  /** `eoa` (default) or a Safe answering ERC-1271. */
  signatureScheme?: SignatureScheme;
  authorSafeAddress: string;
  preview?: boolean;
  endpoints: {
    ipfsGateway?: string;
    ipfsGatewayAuth?: string;
    rpcs: { L1: string[]; L2: string[] };
  };
}

export interface MaintainCacheData {
  cid: string;
  wrote: boolean;
}

// One-shot cache-pointer repoint for a publication (recovery action). Given a
// caller-provided prebuilt archive CID it validates the archive (cat + parse +
// reconcile must cover every on-chain deal) then writes
// `content_cache_<publication>` via the PKP. Gated by canReset (publication
// Safe owner — stricter than canPublish). See
// press/actions/src/repoint-archive/main.ts.
export interface RepointArchiveInput {
  publication: string;
  /** Signature over `hashMessage('lit actions auth')` by the identity named below. */
  signature: string;
  /** `eoa` (default) or a Safe answering ERC-1271. */
  signatureScheme?: SignatureScheme;
  authorSafeAddress: string;
  // Prebuilt archive CID to point the cache at (e.g. from the off-chain
  // rebuild — press/scripts/lit/rebuild-archive.ts).
  archiveCid: string;
  preview?: boolean;
  endpoints: {
    ipfsGateway?: string;
    ipfsGatewayAuth?: string;
    rpcs: { L1: string[]; L2: string[] };
  };
}

export interface RepointArchiveData {
  cid: string;
  wrote: boolean;
}

// Decrypt (author draft) — opens a draft the author Safe keeps, and refuses
// unless the caller proves that Safe's identity by its own signature. The caller
// names the Safe, never a module: one `canAuthorVerdict` call resolves the Safe's
// drafts log and owner-history module from its own enabled-module list, requires
// the drafts log to name that Safe for the genesis, and verifies the proof, so
// the action reads nothing twice. Only then is the blob cat'd, and the plaintext
// is released only if it hashes to the signed `public.plaintextHash`. The action itself lives in
// `src/press/actions`; `LitService` adds its own `gateway` to these params before
// the action is executed.
export interface DecryptParams {
  /** Lit PKP id that holds the decryption key. */
  pkpId: string;
  /** The draft: a raw CID/objectId (keccak256-normalised) or a bytes32 0x+64hex id. */
  genesis: string;
  /** The author Safe whose drafts log holds the genesis, and whose ownership is tested. */
  authorSafe: string;
  /** Signature over `hashMessage('lit actions auth')` from the caller's wallet. */
  signature: string;
  /** `eoa` (default) or a Safe answering ERC-1271. */
  signatureScheme?: SignatureScheme;
  rpcs: { L2: string[] };
}

export interface DecryptData {
  /** The string the author signed, exactly as decrypted — the hash input. */
  plaintext: string;
  /** The Safe the drafts log names as this genesis's author (the Safe the caller passed). */
  author: string;
  /** CID of the version `fetch` returned (the latest append). */
  cid: string;
}
