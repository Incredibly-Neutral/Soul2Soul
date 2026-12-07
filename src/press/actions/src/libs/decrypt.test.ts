/**
 * decryptRaw/decrypt gate selection.
 *
 * Contract: `options.preview` is the only thing that moves the gate. A preview
 * asks `dealInForce` — the genesis sits under an agreement or an open offer, so
 * a preview never outlives the deal. Every other run is the renderer (GATES-3)
 * and asks `hasAgreement(genesis)` on the normalised id, so every author's
 * agreed item is opened rather than only the caller's own. Neither path decrypts
 * when the gate refuses: only a literal `true` admits, and a read that throws
 * propagates to fail the job.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { canRead, dealInForce, hasAgreement } from './gates';
import { decrypt, decryptRaw } from './decrypt';

vi.mock('./gates', () => ({
  canRead: vi.fn(),
  dealInForce: vi.fn(),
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
    vi.mocked(dealInForce).mockReset();
    vi.mocked(hasAgreement).mockReset();
    (globalThis as any).Lit = {
      Actions: { Decrypt: vi.fn(async () => PLAINTEXT) },
    };
  });

  it('asks dealInForce when the run is a preview', async () => {
    vi.mocked(dealInForce).mockResolvedValue(true);

    const result = await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS, {
      preview: true,
    });

    expect(result?.raw).toBe(PLAINTEXT);
    expect(dealInForce).toHaveBeenCalledWith(BODY.id, PUBLICATION_MODULE, RPCS);
    expect(hasAgreement).not.toHaveBeenCalled();
    expect(canRead).not.toHaveBeenCalled();
    expect((globalThis as any).Lit.Actions.Decrypt).toHaveBeenCalledTimes(1);
  });

  it('asks hasAgreement on the genesis when the run is a publish', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(true);

    const result = await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS);

    expect(result?.raw).toBe(PLAINTEXT);
    expect(hasAgreement).toHaveBeenCalledWith(BODY.id, PUBLICATION_MODULE, RPCS);
    expect(dealInForce).not.toHaveBeenCalled();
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
    vi.mocked(dealInForce).mockResolvedValue(false);
    vi.mocked(hasAgreement).mockResolvedValue(false);

    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS, { preview: true }),
    ).toBeUndefined();
    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS),
    ).toBeUndefined();
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('lets a publish hasAgreement read throw instead of refusing silently', async () => {
    vi.mocked(hasAgreement).mockRejectedValue(new Error('transport'));

    await expect(
      decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS),
    ).rejects.toThrow('transport');
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('lets a preview dealInForce read throw instead of refusing silently', async () => {
    vi.mocked(dealInForce).mockRejectedValue(new Error('transport'));

    await expect(
      decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS, { preview: true }),
    ).rejects.toThrow('transport');
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('refuses a publish on any non-true answer', async () => {
    vi.mocked(hasAgreement).mockResolvedValue('true' as unknown as boolean);

    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS),
    ).toBeUndefined();
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('refuses a preview on any non-true answer', async () => {
    vi.mocked(dealInForce).mockResolvedValue(1 as unknown as boolean);

    expect(
      await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS, { preview: true }),
    ).toBeUndefined();
    expect((globalThis as any).Lit.Actions.Decrypt).not.toHaveBeenCalled();
  });

  it('never asks canRead', async () => {
    vi.mocked(hasAgreement).mockResolvedValue(true);
    vi.mocked(dealInForce).mockResolvedValue(true);

    await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS);
    await decryptRaw(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS, { preview: true });

    expect(canRead).not.toHaveBeenCalled();
  });

  it('threads the options through decrypt', async () => {
    vi.mocked(dealInForce).mockResolvedValue(true);

    expect(
      await decrypt(PKP, BODY, AUTHOR_SAFE, PUBLICATION_MODULE, SIGNER, RPCS, { preview: true }),
    ).toEqual({ title: 'hello' });
    expect(dealInForce).toHaveBeenCalledTimes(1);
    expect(hasAgreement).not.toHaveBeenCalled();
    expect(canRead).not.toHaveBeenCalled();
  });
});
