/**
 * The press's `hasAgreement` adapter.
 *
 * GATES-3: the renderer decrypts while an agreement covers the genesis. The
 * adapter binds the shared read to this action runtime's `evmRead`, so the
 * assertion is the exact L2 call: chain, publication, ABI, method, bytes32
 * argument and the RPC list.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { evmRead } from './evm';
import { hasAgreement } from './gates';

vi.mock('./evm', () => ({
  evmRead: vi.fn(),
}));

const PUBLICATION_MODULE = '0xpublication';
const GENESIS = '0x' + '11'.repeat(32);
const RPCS = ['https://rpc.l2'];
const HAS_AGREEMENT_ABI = ['function hasAgreement(bytes32 genesis) view returns (bool)'];

describe('hasAgreement', () => {
  beforeEach(() => {
    vi.mocked(evmRead).mockReset();
  });

  it('asks the publication hasAgreement for the bytes32 genesis', async () => {
    vi.mocked(evmRead).mockResolvedValue(true);

    expect(await hasAgreement(GENESIS, PUBLICATION_MODULE, RPCS)).toBe(true);
    expect(evmRead).toHaveBeenCalledWith(
      'L2',
      PUBLICATION_MODULE,
      HAS_AGREEMENT_ABI,
      'hasAgreement',
      [GENESIS],
      RPCS,
    );
  });

  it('treats only a literal true as admission', async () => {
    vi.mocked(evmRead).mockResolvedValue(1);
    expect(await hasAgreement(GENESIS, PUBLICATION_MODULE, RPCS)).toBe(false);

    vi.mocked(evmRead).mockResolvedValue(false);
    expect(await hasAgreement(GENESIS, PUBLICATION_MODULE, RPCS)).toBe(false);
  });

  it('lets a failed read throw', async () => {
    vi.mocked(evmRead).mockRejectedValue(new Error('transport'));

    await expect(hasAgreement(GENESIS, PUBLICATION_MODULE, RPCS)).rejects.toThrow('transport');
  });
});
