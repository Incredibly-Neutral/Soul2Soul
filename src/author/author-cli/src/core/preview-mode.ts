// ============================================================================
// Preview render mode — the decision, made before the renderer is called.
//
// The mode is a function of facts and nothing else: is this a publish, what is
// the encryption state of the version the renderer will read, and does the
// publication's PINNED manifest advertise an unsigned render. Keeping it pure
// means the cases are asserted without a chain, and the CLI asks no gate: the
// action's decrypt gate is the only admission.
//
// Every fallback to the cheap runner says why. A ciphertext page that looks
// merely broken is the failure this module exists to prevent.
// ============================================================================

import type { RenderMode } from '@s2s/soul2soul-shared';

/** The version the renderer will read, when it could be read at all. */
export interface PublishedVersion {
  encrypted: boolean;
}

/**
 * Why the version the renderer would read is unavailable.
 *
 * `absent` is a fact about the publication: no entry exists for this genesis,
 * so a plaintext note has nothing of its own on chain to decrypt. `failed` is
 * a read that did not answer, so the version may exist and may be ciphertext.
 */
export type UnreadableVersion =
  | { kind: 'absent' }
  | { kind: 'failed'; reason: string };

/**
 * What is known about encryption before the mode is chosen.
 *
 * `noteEncrypted` is the local note's flag. It does not choose the mode: a
 * preview renders the published version, so `published` does. It decides the
 * wording when the version is unreadable: a plaintext note over a failed read
 * still needs the failure named, while an absent version of a plaintext note
 * has nothing to decrypt.
 */
export interface RenderEncryption {
  /** The local note's encryption flag. */
  noteEncrypted: boolean;
  /** The version the renderer reads, when the publication's entry was readable. */
  published?: PublishedVersion;
  /** Set when the version the renderer would read could not be read. */
  unreadable?: UnreadableVersion;
}

export interface PreviewModeInputs extends RenderEncryption {
  /** `publish` names its own mode; the other facts are then unused. */
  publish: boolean;
  /** Does the PINNED manifest advertise `capabilities.unsignedRender`? */
  unsignedRender: boolean;
}

export interface PreviewModeChoice {
  mode: RenderMode;
  /** The one line to print when the preview falls back to `dev`. */
  notice?: string;
}

/**
 * A publication whose pinned render action predates the `unsigned` input would
 * sign its own preview page, so shared's renderer refuses `preview` there. The
 * fix is a pin. The number is not named because 0.1.4 is still unfiled: the
 * release notes describe it, but no pin records it yet.
 */
export const UNSIGNED_PREVIEW_NOTICE =
  'the publication pins a render action that predates unsigned previews — pin a newer release to decrypt on Lit';

/**
 * No entry exists for this genesis. A ciphertext note says nothing was
 * decrypted; a plaintext note prints nothing at all, because it has no
 * published version of its own to decrypt.
 */
export function absentVersionNotice(): string {
  return 'the publication records no version for this genesis yet, so nothing was decrypted';
}

/**
 * A read or a fetch failed, so the version may exist and may be ciphertext. The
 * failure is named whether or not the note is plaintext: a plaintext preview of
 * a ciphertext version renders ciphertext on the dev runner and comes back
 * revoked. The decryption clause is added only when the note is ciphertext,
 * because only then is the missing key the reason nothing opened.
 */
export function failedVersionNotice(reason: string, noteEncrypted: boolean): string {
  const head = `the version this preview would render could not be read (${reason})`;
  return noteEncrypted ? `${head}, so nothing was decrypted` : head;
}

/**
 * Choose the render mode for this run.
 *
 *   - publish                                  → `publish`
 *   - no version exists, note plaintext        → `dev`, silently: nothing of
 *     this note is published yet, so nothing was decrypted
 *   - no version exists, note ciphertext       → `dev` + the absent line
 *   - the read or fetch failed                 → `dev` + a line naming the
 *     failure (with the decryption clause when the note is ciphertext)
 *   - the published version is plaintext       → `dev` (the cheap runner stays)
 *   - the published version is ciphertext,
 *     unsigned render advertised               → `preview` (decrypt on Lit)
 *   - the published version is ciphertext,
 *     no unsigned render                       → `dev` + the pin line
 *
 * A refusal is not decided here: the action's decrypt gate answers that, and
 * a refusal surfaces from the render result.
 */
export function choosePreviewMode(inputs: PreviewModeInputs): PreviewModeChoice {
  if (inputs.publish) return { mode: 'publish' };
  if (inputs.unreadable) {
    if (inputs.unreadable.kind === 'absent') {
      if (!inputs.noteEncrypted) return { mode: 'dev' };
      return { mode: 'dev', notice: absentVersionNotice() };
    }
    return {
      mode: 'dev',
      notice: failedVersionNotice(inputs.unreadable.reason, inputs.noteEncrypted),
    };
  }
  if (!inputs.published?.encrypted) return { mode: 'dev' };
  if (inputs.unsignedRender) return { mode: 'preview' };
  return { mode: 'dev', notice: UNSIGNED_PREVIEW_NOTICE };
}
