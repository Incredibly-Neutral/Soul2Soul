/**
 * decryptRaw/decrypt gate selection.
 *
 * Contract: `options.preview` is the only thing that moves the gate. A preview
 * asks `canPreview` — a listed reviewer, the manuscript's author, or an owner of
 * the publication Safe, each of them only while the genesis is under an agreement
 * or an offer. Every other run is the renderer (GATES-3) and asks
 * `hasAgreement(genesis)` on the normalised id, so every author's agreed item is
 * opened rather than only the caller's own. Neither path decrypts when the gate
 * refuses, and the renderer path fails closed on a throw or a non-`true` answer.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { canPreview, canRead, hasAgreement } from './gates';
import { decrypt, decryptRaw } from './decrypt';
import { toBytes32Id } from '@s2s/soul2soul-shared/lit-actions';

vi.mock('./gates', () => ({
  canRead: vi.fn(),
  canPreview: vi.fn(),
  hasAgreement: vi.fn(),
}));

const PKP = '0xpkp';
const AUTHOR_SAFE = '0xauthor';
const PUBLICATION_MODULE = '0xpublication';
const SIGNER = '0xsigner';
const RPCS = ['https://rpc.l2'];
const BODY = {
  id: '0x' + '11'.repeat(32),
  content: JSON.stringify({ ciphertext: '0xciphertext' }),
};
const PLAINTEXT = '{"title":"hello"}';

describe('decryptRaw — which gate admits the plaintext', () => {
  beforeEach(() => {
    vi.mocked(canRead).mockReset();
    vi.mocked(canPreview).mockReset();
    vi.mocked(hasAgreement).mockReset();
    (globalThis as any).Lit = {
      Actions: { Decrypt: vi.fn(async () => PLAINTEXT) },
    };
  });

  it('asks canPreview when the run is a preview', async () => {
    vi.mocked(canPreview).mockResolvedValue(true);

    const result = await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS, {
      preview: true,
    });

    expect(result?.raw).toBe(PLAINTEXT);
    expect(canPreview).toHaveBeenCalledWith(BODY.id, PUBLICATION_MODULE, SIGNER, RPCS);
    expect(hasAgreement).not.toHaveBeenCalled();
    expect(canRead).not.toHaveBeenCalled();
    expect((globalThis as any).Lit.Actions.Decrypt).toHaveBeenCalledTimes(1);
  });

  it('asks hasAgreement on the normalised genesis when the run is a publish', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(true);

    const result = await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS);

    expect(result?.raw).toBe(PLAINTEXT);
    expect(hasAgreement).toHaveBeenCalledWith(
      toBytes32Id(BODY.id),
      PUBLICATION_MODULE,
      RPCS,
    );
    expect(canPreview).not.toHaveBeenCalled();
  });

  it('normalises a non-bytes32 id before asking hasAgreement', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(true);
    const upper = { ...BODY, id: '0x' + 'AA'.repeat(32) };

    await decryptRaw(PKP, upper, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS);

    expect(hasAgreement).toHaveBeenCalledWith(
      '0x' + 'aa'.repeat(32),
      PUBLICATION_MODULE,
      RPCS,
    );
  });

  it('does not decrypt when the gate refuses, preview or not', async () => {
    vi.mocked(canPreview).mockResolvedValue(false);
    vi.mocked(hasAgreement).mockResolvedValue(false);

    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS, { preview: true }),
    ).toBeUndefined();
    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS),
    ).toBeUndefined();
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('refuses a publish when the hasAgreement read throws', async () => {
    vi.mocked(hasAgreement).mockRejectedValue(new Error('transport'));

    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS),
    ).toBeUndefined();
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('refuses a publish on any non-true answer', async () => {
    vi.mocked(hasAgreement).mockResolvedValue('true' as unknown as boolean);

    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS),
    ).toBeUndefined();
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('never asks canRead', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(true);

    await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS);
    await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS, { preview: true });

    expect(canRead).not.toHaveBeenCalled();
  });

  it('threads the options through decrypt', async () => {
    vi.mocked(canPreview).mockResolvedValue(true);

    expect(
      await decrypt(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS, { preview: true }),
    ).toEqual({ title: 'hello' });
    expect(canPreview).toHaveBeenCalledTimes(1);
    expect(hasAgreement).not.toHaveBeenCalled();
    expect(canRead).not.toHaveBeenCalled();
  });
});
