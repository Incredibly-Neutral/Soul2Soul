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
import { isOffered, hasPublicationRecord, hasAgreement } from './gates';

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

describe('isOffered', () => {
  beforeEach(() => {
    vi.mocked(evmRead).mockReset();
  });

  it('asks safe() then the module canRead with that Safe as the reader', async () => {
    vi.mocked(evmRead)
      .mockResolvedValueOnce(PUBLICATION_SAFE)
      .mockResolvedValueOnce(true);

    expect(await isOffered(GENESIS, PUBLICATION_MODULE, RPCS)).toBe(true);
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

      expect(await isOffered(GENESIS, PUBLICATION_MODULE, RPCS)).toBe(false);
      expect(evmRead).toHaveBeenCalledTimes(2);
    }
  });

  it('lets a failed safe() read throw and does not ask canRead', async () => {
    vi.mocked(evmRead).mockRejectedValue(new Error('transport'));

    await expect(isOffered(GENESIS, PUBLICATION_MODULE, RPCS)).rejects.toThrow('transport');
    expect(evmRead).toHaveBeenCalledTimes(1);
  });

  it('lets a failed canRead read throw', async () => {
    vi.mocked(evmRead)
      .mockResolvedValueOnce(PUBLICATION_SAFE)
      .mockRejectedValueOnce(new Error('transport'));

    await expect(isOffered(GENESIS, PUBLICATION_MODULE, RPCS)).rejects.toThrow('transport');
  });
});

const IS_GENESIS_ABI = ['function isGenesis(bytes32 genesis) view returns (bool)'];

describe('hasPublicationRecord', () => {
  beforeEach(() => {
    vi.mocked(evmRead).mockReset();
  });

  it('asks the publication isGenesis for the bytes32 genesis', async () => {
    vi.mocked(evmRead).mockResolvedValue(true);

    expect(await hasPublicationRecord(GENESIS, PUBLICATION_MODULE, RPCS)).toBe(true);
    expect(evmRead).toHaveBeenCalledWith(
      'L2',
      PUBLICATION_MODULE,
      IS_GENESIS_ABI,
      'isGenesis',
      [GENESIS],
      RPCS,
    );
  });

  it('treats only a literal true as recorded', async () => {
    for (const answer of [false, 1, 'true']) {
      vi.mocked(evmRead).mockReset();
      vi.mocked(evmRead).mockResolvedValue(answer as unknown as boolean);
      expect(await hasPublicationRecord(GENESIS, PUBLICATION_MODULE, RPCS)).toBe(false);
    }
  });

  it('lets a failed read throw', async () => {
    vi.mocked(evmRead).mockRejectedValue(new Error('transport'));

    await expect(hasPublicationRecord(GENESIS, PUBLICATION_MODULE, RPCS)).rejects.toThrow(
      'transport',
    );
  });
});

// ============================================================================
// Proof verification — the host's answer to "did this identity sign this?"
// ============================================================================

import * as ethers from 'ethers5';
import { IS_VALID_SIGNATURE_ABI, SAFE_1271_MAGIC } from '@s2s/soul2soul-shared/signature';
import { bindVerifyProof, canPublish } from './gates';

(globalThis as unknown as { ethers: unknown }).ethers = ethers;

const SIGNER = '0x' + 'aa'.repeat(20);
const OTHER = '0x' + 'bb'.repeat(20);
const DIGEST = ethers.utils.hashMessage('lit actions auth');
const CHAIN_ID = 8453;

describe('bindVerifyProof — ERC-1271', () => {
  beforeEach(() => {
    vi.mocked(evmRead).mockReset();
  });

  it('asks the Safe itself, with the auth digest not a re-hash', async () => {
    vi.mocked(evmRead).mockResolvedValue(SAFE_1271_MAGIC);
    const verify = bindVerifyProof(RPCS, CHAIN_ID);

    const ok = await verify(
      { signer: SIGNER, signature: '0x' + '12'.repeat(65), scheme: 'erc1271', chainId: CHAIN_ID },
      DIGEST,
    );

    expect(ok).toBe(true);
    expect(evmRead).toHaveBeenCalledWith(
      'L2',
      SIGNER,
      IS_VALID_SIGNATURE_ABI,
      'isValidSignature',
      [DIGEST, '0x' + '12'.repeat(65)],
      RPCS,
    );
  });

  it('refuses any answer that is not the magic value, without recovering an EOA', async () => {
    vi.mocked(evmRead).mockResolvedValue('0xffffffff');
    const verify = bindVerifyProof(RPCS, CHAIN_ID);

    await expect(
      verify(
        {
          signer: SIGNER,
          signature: '0x' + '12'.repeat(65),
          scheme: 'erc1271',
          chainId: CHAIN_ID,
        },
        DIGEST,
      ),
    ).resolves.toBe(false);
  });
});

describe('bindVerifyProof — EOA recovery', () => {
  const key = new ethers.Wallet('0x' + '01'.repeat(32));
  const signature = ethers.utils.joinSignature(
    new ethers.utils.SigningKey(key.privateKey).signDigest(DIGEST),
  );

  it('admits a signature that recovers to the named signer', async () => {
    const verify = bindVerifyProof(RPCS, CHAIN_ID);
    await expect(
      verify({ signer: key.address, signature, scheme: 'eoa', chainId: CHAIN_ID }, DIGEST),
    ).resolves.toBe(true);
  });

  it('refuses a proof whose signature recovers to a different address', async () => {
    const verify = bindVerifyProof(RPCS, CHAIN_ID);
    await expect(
      verify({ signer: OTHER, signature, scheme: 'eoa', chainId: CHAIN_ID }, DIGEST),
    ).resolves.toBe(false);
  });

  it('refuses a malformed signature instead of throwing', async () => {
    const verify = bindVerifyProof(RPCS, CHAIN_ID);
    await expect(
      verify({ signer: key.address, signature: '0xdead', scheme: 'eoa', chainId: CHAIN_ID }, DIGEST),
    ).resolves.toBe(false);
  });
});

describe('canPublish — identity is checked before the proof', () => {
  beforeEach(() => {
    vi.mocked(evmRead).mockReset();
  });

  it('refuses a proof for another signer before asking isValidSignature', async () => {
    // The publication says this author Safe may publish; the proof names a
    // different signer, so the gate refuses without spending the Safe read.
    vi.mocked(evmRead).mockResolvedValue(true);
    const verify = bindVerifyProof(RPCS, CHAIN_ID);

    const admitted = await canPublish(
      SIGNER,
      PUBLICATION_MODULE,
      { signer: OTHER, signature: '0x' + '12'.repeat(65), scheme: 'erc1271', chainId: CHAIN_ID },
      DIGEST,
      verify,
      RPCS,
    );

    expect(admitted).toBe(false);
    expect(evmRead).toHaveBeenCalledTimes(1);
    expect(evmRead).toHaveBeenCalledWith(
      'L2',
      PUBLICATION_MODULE,
      expect.any(Array),
      'canPublish',
      [SIGNER],
      RPCS,
    );
  });

  it('refuses when the publication admits the Safe but its proof does not verify', async () => {
    vi.mocked(evmRead).mockResolvedValue(true);
    const verify = vi.fn(async () => false);

    const admitted = await canPublish(
      SIGNER,
      PUBLICATION_MODULE,
      { signer: SIGNER, signature: '0x' + '12'.repeat(65), scheme: 'erc1271', chainId: CHAIN_ID },
      DIGEST,
      verify,
      RPCS,
    );

    expect(admitted).toBe(false);
    expect(verify).toHaveBeenCalledWith(
      { signer: SIGNER, signature: '0x' + '12'.repeat(65), scheme: 'erc1271', chainId: CHAIN_ID },
      DIGEST,
    );
  });
});
