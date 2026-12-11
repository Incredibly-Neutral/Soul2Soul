import { toBytes32Id } from '@s2s/soul2soul-shared/lit-actions';
import type { GateProof, ProofVerifier } from '@s2s/soul2soul-shared/gates';
import { canPreview, hasAgreement } from './gates';

/**
 * Plaintext as produced by the decryptor — the RAW STRING is kept because it is
 * the only thing that can be hashed against the author's `plaintextHash`.
 * Re-serialising the parsed object is not equivalent (JCS orders integer-like
 * keys lexically, JSON.stringify emits them numerically; whitespace and escapes
 * differ too), so it can both false-fail and false-pass.
 */
export interface DecryptedPlaintext {
  /** Bytes to hash: the string the author signed over, exactly as received. */
  raw: string;
  /** `raw` parsed — what mergeDecrypted consumes. */
  parsed: unknown;
  /**
   * False when the decryptor returned an object instead of a string, so `raw`
   * is a re-serialisation (best effort only). True in the normal string case.
   */
  rawFromDecryptor: boolean;
}

/**
 * Which gate admits this decryption.
 *
 * Both paths run after the run-level caller admission in `render/main.ts`.
 *
 * A publish is the renderer (GATES-3): it asks `hasAgreement(genesis)` on the
 * publication, because a render opens every item the publication approved, for
 * every author. It does not ask `canRead`, which is the reader gate for one
 * genesis and would drop every other author's agreed post from a whitelisted
 * author's re-render.
 *
 * A preview asks `hasAgreement(genesis)` first: an agreed genesis is public and
 * lists for everyone (GATES-3), so every author sees every agreed item in a
 * collection. Only when no agreement covers the genesis does it ask the shared
 * `canPreview(genesis, signer)` — an open offer needs the caller's own preview
 * right (GATES-2), so a preview shows an author their agreed posts but never
 * another author's offer. The caller proves the identity it names with its own
 * signature; there is no recovered address here. Asking the agreement first
 * keeps the common listing at one read; `canPreview` is paid only for offers.
 */
export interface DecryptOptions {
  preview?: boolean;
}

/**
 * The caller's proof, the digest it signs and the verifier that answers it.
 * Passed together because the preview gate needs all three and none of them
 * means anything alone.
 */
export interface DecryptAuth {
  proof: GateProof;
  digest: string;
  verifyProof: ProofVerifier;
}

/**
 * The renderer's gate: decrypt while an agreement covers the genesis. The
 * publication's `hasAgreement` takes bytes32, so the id is normalised first.
 * A definitive non-`true` answer refuses; a read that throws propagates so the
 * job fails instead of reporting a live page as revoked.
 */
const renderAdmits = async (
  contentId: string,
  publicationModule: string,
  rpcs: string[],
): Promise<boolean> =>
  (await hasAgreement(toBytes32Id(contentId), publicationModule, rpcs)) === true;

/**
 * Decrypt a gated body, keeping the plaintext bytes.
 *
 * Both gates run after the run-level caller admission in `render/main.ts`.
 * Publish decrypts through `hasAgreement` (the renderer gate, GATES-3); preview
 * admits an agreed genesis for everyone, and an offered genesis only for the
 * caller `canPreview` admits. `dealInForce` stays the start gate's question
 * (whether the trigger is held at all), not the item gate.
 *
 * `authorSafeAddress` is no longer consulted on the publish path (GATES-3 asks
 * only whether an agreement covers the genesis); it is kept for call-site
 * stability.
 *
 * Returns undefined when the caller is not allowed to read the body or when
 * decryption failed (same truthiness contract the callers already rely on).
 * A gate read that throws propagates to the caller, which decides: the page job
 * fails, while a collection item is recorded as an availability entry and
 * skipped.
 */
export const decryptRaw = async (
  pkpId: string,
  body: any,
  authorSafeAddress: string,
  publicationModule: string,
  auth: DecryptAuth,
  rpcs?: string[],
  options: DecryptOptions = {},
): Promise<DecryptedPlaintext | undefined> => {
  const ciphertext = JSON.parse(body.content);

  let admitted: boolean;
  if (options.preview) {
    // Agreement first: the public listing costs one read. An offer falls
    // through to the caller's own preview right, so an author cannot open
    // another author's offered body.
    admitted =
      (await renderAdmits(body.id, publicationModule, rpcs ?? [])) ||
      (await canPreview(
        body.id,
        publicationModule,
        auth.proof,
        auth.digest,
        auth.verifyProof,
        rpcs ?? [],
      ));
  } else {
    admitted = await renderAdmits(body.id, publicationModule, rpcs ?? []);
  }

  // Only a literal `true` admits. `renderAdmits` normalises and compares to
  // `true`; `canPreview` answers a boolean. This keeps the rule explicit at
  // the decrypt.
  if (admitted !== true) return undefined;

  let res;

  try {
    res = await Lit.Actions.Decrypt({ pkpId, ciphertext });
  } catch {
    console.log('failed to decrypt', body.id);
    res = false;
  }

  if (!res) return undefined;

  if (typeof res === 'string') {
    return { raw: res, parsed: JSON.parse(res), rawFromDecryptor: true };
  }

  const decrypted = (res as { decrypted?: unknown }).decrypted;
  if (typeof decrypted === 'string') {
    return { raw: decrypted, parsed: JSON.parse(decrypted), rawFromDecryptor: true };
  }

  // Last resort: the decryptor handed back a parsed object. Nothing better to
  // hash than its re-serialisation, so callers must treat this as best-effort.
  const raw = JSON.stringify(res);
  return { raw, parsed: JSON.parse(raw), rawFromDecryptor: false };
};

/** Decrypt and parse only. Kept for callers that do not verify (they should). */
export const decrypt = async (
  pkpId: string,
  body: any,
  authorSafeAddress: string,
  publicationModule: string,
  auth: DecryptAuth,
  rpcs?: string[],
  options: DecryptOptions = {},
): Promise<any> => {
  const decrypted = await decryptRaw(
    pkpId,
    body,
    authorSafeAddress,
    publicationModule,
    auth,
    rpcs,
    options,
  );
  return decrypted?.parsed;
};
