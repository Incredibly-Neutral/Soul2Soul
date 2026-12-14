// ============================================================================
// Proof canonicalisation — single source of truth for the bytes that get
// signed by the renderer (render/metadata.ts) and re-derived by the update
// gate (update/verify.ts). Keeping both on this helper is what stops the two
// from drifting: a mismatch here silently invalidates every published page.
//
// One scheme: RFC 8785 (JCS). The renderer signs JCS of the schema-without-
// proof concatenated with JCS of the proof options, and records the marker
// `proof.canonicalization = "JCS-RFC8785"` on the page. A page without the
// marker is refused by the update gate; there is no fallback.
// ============================================================================

import { jcs } from '../manuscript/identity/jcs';

/** Marker stored on the proof so verifiers know which canonicalisation was used. */
export const PROOF_CANONICALIZATION_JCS = 'JCS-RFC8785';

/**
 * Canonical signing payload: RFC 8785 (JCS) of the schema-without-proof,
 * concatenated with JCS of the proof options (everything except proofValue).
 *
 * Concatenation (rather than a single object) mirrors the original W3C Data
 * Integrity implementation and keeps the payload length unambiguous: JCS
 * output is always a single JSON value, so the boundary is well defined.
 */
export function canonicalizeProofPayload(schemaWithoutProof: object, proofOptions: object): string {
  return jcs(schemaWithoutProof) + jcs(proofOptions);
}
