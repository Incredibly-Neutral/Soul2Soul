/**
 * The press's gate adapters.
 *
 * GATES-3: the renderer decrypts while an agreement covers the genesis. A
 * preview decrypts while a deal is in force: an agreement or an open offer,
 * which the module's own `canRead(genesis, safe)` answers. Both adapters bind
 * to this action runtime's `evmRead`, so the assertions are the exact L2 calls:
 * chain, publication, ABI, method, arguments and the RPC list.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { evmRead } from './evm';
import { dealInForce, hasAgreement } from './gates';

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

const SAFE_ABI = ['function safe() view returns (address)'];
const CAN_READ_ABI = ['function canRead(bytes32 genesis, address reader) view returns (bool)'];
const PUBLICATION_SAFE = '0xpublicationsafe';

describe('dealInForce', () => {
  beforeEach(() => {
    vi.mocked(evmRead).mockReset();
  });

  it('asks safe() then the module canRead with that Safe as the reader', async () => {
    vi.mocked(evmRead)
      .mockResolvedValueOnce(PUBLICATION_SAFE)
      .mockResolvedValueOnce(true);

    expect(await dealInForce(GENESIS, PUBLICATION_MODULE, RPCS)).toBe(true);
    expect(evmRead).toHaveBeenNthCalledWith(
      1,
      'L2',
      PUBLICATION_MODULE,
      SAFE_ABI,
      'safe',
      [],
      RPCS,
    );
    expect(evmRead).toHaveBeenNthCalledWith(
      2,
      'L2',
      PUBLICATION_MODULE,
      CAN_READ_ABI,
      'canRead',
      [GENESIS, PUBLICATION_SAFE],
      RPCS,
    );
  });

  it('treats only a literal true as admission', async () => {
    for (const answer of [false, 1, 'true']) {
      vi.mocked(evmRead).mockReset();
      vi.mocked(evmRead)
        .mockResolvedValueOnce(PUBLICATION_SAFE)
        .mockResolvedValueOnce(answer as unknown as boolean);

      expect(await dealInForce(GENESIS, PUBLICATION_MODULE, RPCS)).toBe(false);
      expect(evmRead).toHaveBeenCalledTimes(2);
    }
  });

  it('lets a failed safe() read throw and does not ask canRead', async () => {
    vi.mocked(evmRead).mockRejectedValue(new Error('transport'));

    await expect(dealInForce(GENESIS, PUBLICATION_MODULE, RPCS)).rejects.toThrow('transport');
    expect(evmRead).toHaveBeenCalledTimes(1);
  });

  it('lets a failed canRead read throw', async () => {
    vi.mocked(evmRead)
      .mockResolvedValueOnce(PUBLICATION_SAFE)
      .mockRejectedValueOnce(new Error('transport'));

    await expect(dealInForce(GENESIS, PUBLICATION_MODULE, RPCS)).rejects.toThrow('transport');
  });
});
