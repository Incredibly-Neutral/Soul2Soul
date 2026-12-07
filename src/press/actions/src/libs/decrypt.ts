import { toBytes32Id } from '@s2s/soul2soul-shared/lit-actions';
import { dealInForce, hasAgreement } from './gates';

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
 * A preview asks `dealInForce(genesis)`: an agreement or an open offer holds
 * the genesis, so a preview never outlives the deal. That is the module's own
 * `canRead(genesis, safe)` on the publication Safe, not the shared `canRead`
 * gate.
 */
export interface DecryptOptions {
  preview?: boolean;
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
 * decrypts while a deal is in force (an agreement or an open offer), so a
 * preview never outlives the deal.
 *
 * `authorSafeAddress` is no longer consulted on the publish path (GATES-3 asks
 * only whether an agreement covers the genesis); it is kept for call-site
 * stability.
 *
 * Returns undefined when the caller is not allowed to read the body or when
 * decryption failed (same truthiness contract the callers already rely on).
 * A gate read that throws propagates: it must fail the job, not be reported as
 * a refusal.
 */
export const decryptRaw = async (
  pkpId: string,
  body: any,
  authorSafeAddress: string,
  publicationModule: string,
  signerAddress: string,
  rpcs?: string[],
  options: DecryptOptions = {},
): Promise<DecryptedPlaintext | undefined> => {
  const ciphertext = JSON.parse(body.content);

  const admitted = options.preview
    ? await dealInForce(toBytes32Id(body.id), publicationModule, rpcs ?? [])
    : await renderAdmits(body.id, publicationModule, rpcs ?? []);

  // Only a literal `true` admits. `dealInForce` already answers a boolean, and
  // `renderAdmits` normalises; this keeps the rule explicit at the decrypt.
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
  signerAddress: string,
  rpcs?: string[],
  options: DecryptOptions = {},
): Promise<any> => {
  const decrypted = await decryptRaw(
    pkpId,
    body,
    authorSafeAddress,
    publicationModule,
    signerAddress,
    rpcs,
    options,
  );
  return decrypted?.parsed;
};
