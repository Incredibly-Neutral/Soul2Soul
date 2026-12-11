/**
 * decryptRaw/decrypt gate selection.
 *
 * Contract: `options.preview` chooses the preview rule. A preview asks
 * `hasAgreement(genesis)` first: an agreed genesis is public and lists for
 * everyone (GATES-3), so an author sees every agreed item in a collection
 * (the original bug: asking only the deal dropped them). Only an offer falls
 * through to `canPreview(genesis, signer)` (GATES-2), so an author cannot open
 * another author's offered body while a listed reviewer can. Every publish run
 * is the renderer (GATES-3) and asks `hasAgreement` alone. Neither path decrypts
 * when the gate refuses; only a literal `true` admits, and a read that throws
 * propagates to fail the job.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { GateProof, ProofVerifier } from '@s2s/soul2soul-shared/gates';
import { canPreview, hasAgreement } from './gates';
import { decrypt, decryptRaw } from './decrypt';

vi.mock('./gates', () => ({
  canPreview: vi.fn(),
  hasAgreement: vi.fn(),
}));

const PKP = '0xpkp';
const AUTHOR_SAFE = '0xauthor';
const PUBLICATION_MODULE = '0xpublication';
const SIGNER = '0xsigner';
const RPCS = ['https://rpc.l2'];
const PROOF: GateProof = {
  signer: SIGNER,
  signature: '0xsig',
  scheme: 'eoa',
  chainId: 8453,
};
const DIGEST = '0xdigest';
const VERIFY_PROOF: ProofVerifier = async () => true;
const AUTH = { proof: PROOF, digest: DIGEST, verifyProof: VERIFY_PROOF };
const BODY = {
  id: '0x' + '11'.repeat(32),
  content: JSON.stringify({ ciphertext: '0xciphertext' }),
};
const PLAINTEXT = '{"title":"hello"}';

describe('decryptRaw — which gate admits the plaintext', () => {
  beforeEach(() => {
    vi.mocked(canPreview).mockReset();
    vi.mocked(hasAgreement).mockReset();
    (globalThis as any).Lit = {
      Actions: { Decrypt: vi.fn(async () => PLAINTEXT) },
    };
  });

  it('decrypts an agreed item in a preview without asking canPreview', async () => {
    // Agreement is public (GATES-3): the author who triggered the render sees
    // every agreed item in the collection, not only the items they own.
    vi.mocked(hasAgreement).mockResolvedValue(true);

    const result = await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS, {
      preview: true,
    });

    expect(result?.raw).toBe(PLAINTEXT);
    expect(hasAgreement).toHaveBeenCalledWith(BODY.id, PUBLICATION_MODULE, RPCS);
    expect(canPreview).not.toHaveBeenCalled();
    expect((globalThis as any).Lit.Actions.Decrypt).toHaveBeenCalledTimes(1);
  });

  it('drops an offered item in a preview for an author canPreview refuses', async () => {
    // GATES-2: an open offer needs the caller's own preview right. The author
    // admitted on their manuscript does not thereby open another's offer.
    vi.mocked(hasAgreement).mockResolvedValue(false);
    vi.mocked(canPreview).mockResolvedValue(false);

    const result = await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS, {
      preview: true,
    });

    expect(result).toBeUndefined();
    expect(hasAgreement).toHaveBeenCalledWith(BODY.id, PUBLICATION_MODULE, RPCS);
    expect(canPreview).toHaveBeenCalledWith(
      BODY.id,
      PUBLICATION_MODULE,
      PROOF,
      DIGEST,
      VERIFY_PROOF,
      RPCS,
    );
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('decrypts an offered item in a preview for a reviewer canPreview admits', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(false);
    vi.mocked(canPreview).mockResolvedValue(true);

    const result = await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS, {
      preview: true,
    });

    expect(result?.raw).toBe(PLAINTEXT);
    expect(canPreview).toHaveBeenCalledWith(
      BODY.id,
      PUBLICATION_MODULE,
      PROOF,
      DIGEST,
      VERIFY_PROOF,
      RPCS,
    );
    expect((globalThis as any).Lit.Actions.Decrypt).toHaveBeenCalledTimes(1);
  });

  it('asks hasAgreement alone when the run is a publish', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(true);
    vi.mocked(canPreview).mockResolvedValue(false);

    const result = await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS);

    expect(result?.raw).toBe(PLAINTEXT);
    expect(hasAgreement).toHaveBeenCalledWith(BODY.id, PUBLICATION_MODULE, RPCS);
    expect(canPreview).not.toHaveBeenCalled();
  });

  it('normalises a non-bytes32 id before asking hasAgreement', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(true);
    const upper = { ...BODY, id: '0x' + 'AA'.repeat(32) };

    await decryptRaw(PKP, upper, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS);

    expect(hasAgreement).toHaveBeenCalledWith('0x' + 'aa'.repeat(32), PUBLICATION_MODULE, RPCS);
  });

  it('does not decrypt when the gate refuses, preview or not', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(false);
    vi.mocked(canPreview).mockResolvedValue(false);

    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS, { preview: true }),
    ).toBeUndefined();
    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS),
    ).toBeUndefined();
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('lets a publish hasAgreement read throw instead of refusing silently', async () => {
    vi.mocked(hasAgreement).mockRejectedValue(new Error('transport'));

    await expect(
      decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS),
    ).rejects.toThrow('transport');
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('lets a preview hasAgreement read throw instead of refusing silently', async () => {
    vi.mocked(hasAgreement).mockRejectedValue(new Error('transport'));

    await expect(
      decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS, { preview: true }),
    ).rejects.toThrow('transport');
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('lets a preview canPreview read throw instead of refusing silently', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(false);
    vi.mocked(canPreview).mockRejectedValue(new Error('transport'));

    await expect(
      decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS, { preview: true }),
    ).rejects.toThrow('transport');
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('refuses a publish on any non-true answer', async () => {
    vi.mocked(hasAgreement).mockResolvedValue('true' as unknown as boolean);

    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS),
    ).toBeUndefined();
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('refuses a preview when neither an agreement nor a preview right admits it', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(1 as unknown as boolean);
    vi.mocked(canPreview).mockResolvedValue(false);

    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS, { preview: true }),
    ).toBeUndefined();
    expect(canPreview).toHaveBeenCalledTimes(1);
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('threads the options through decrypt', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(true);

    expect(
      await decrypt(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, AUTH, RPCS, { preview: true }),
    ).toEqual({ title: 'hello' });
    expect(hasAgreement).toHaveBeenCalledTimes(1);
    expect(canPreview).not.toHaveBeenCalled();
  });
});
