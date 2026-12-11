/**
 * decrypt/main.ts — the wiring from an action input to the author gate.
 *
 * The decision logic and every refusal live in libs/author-draft (tested there).
 * What this harness pins is the proof the action builds: the identity is the
 * author Safe, the scheme is what the caller declared (ERC-1271 by default for
 * the new hosts), the chain id is what the RPC answered, and the digest is the
 * auth digest. The gate mock returns a verdict, so no chain read beyond the
 * entry is expected.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as ethers from 'ethers5';

(globalThis as unknown as { ethers: unknown }).ethers = ethers;

const SAFE = '0x' + '11'.repeat(20);
const DRAFTS = '0x' + '44'.repeat(20);
const HISTORY = '0x' + '55'.repeat(20);
const GENESIS = '0x' + 'ab'.repeat(32);
const ERC1271_SIG = '0x' + '12'.repeat(65);
const PLAINTEXT = '{"title":"A draft"}';
const PLAINTEXT_HASH = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(PLAINTEXT));
const ENTRY = { genesis: GENESIS, author: SAFE, cid: 'bafyDraft', timestamp: 1, versionCount: 1 };
const ITEM = {
  encryption: true,
  bodies: { s2s: '{"ciphertext":"wrapped"}' },
  public: { author: SAFE, plaintextHash: PLAINTEXT_HASH },
};

vi.mock('../libs/evm', () => ({
  evmChainId: vi.fn(async () => 8453),
  evmRead: vi.fn(async (_chain, target, _abi, fn, args, _rpcs, block) => {
    if (fn === 'fetch') return { ...ENTRY, block };
    throw new Error('unexpected read: ' + String(fn));
  }),
}));

vi.mock('../libs/ipfs.factory', () => ({ catFile: vi.fn(async () => JSON.stringify(ITEM)) }));

const VERDICT = {
  ok: true,
  block: 880,
  modules: { drafts: DRAFTS, ownerHistory: HISTORY },
  author: SAFE,
};

vi.mock('../libs/gates', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../libs/gates')>();
  return {
    ...actual,
    canAuthorVerdict: vi.fn(async () => ({ ...VERDICT })),
    bindVerifyProof: vi.fn(() => async () => true),
  };
});

import { main } from './main';
import { canAuthorVerdict, authDigest } from '../libs/gates';
import { evmChainId } from '../libs/evm';

const input = {
  pkpId: '0x1',
  genesis: GENESIS,
  authorSafe: SAFE,
  signature: ERC1271_SIG,
  signatureScheme: 'erc1271' as const,
  gateway: 'https://ipfs.example',
  rpcs: { L2: ['https://rpc.l2'] },
};

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as any).Lit = {
    Actions: { Decrypt: vi.fn(async () => ({ decrypted: PLAINTEXT })) },
  };
});

describe('decrypt action — the proof it builds', () => {
  it('hands the gate an ERC-1271 proof for the author Safe and the auth digest', async () => {
    const out = await main(input);

    expect(out.ok).toBe(true);
    expect(evmChainId).toHaveBeenCalledWith(['https://rpc.l2']);
    expect(canAuthorVerdict).toHaveBeenCalledWith(
      GENESIS,
      SAFE,
      { signer: SAFE, signature: ERC1271_SIG, scheme: 'erc1271', chainId: 8453 },
      authDigest(),
      expect.any(Function),
      ['https://rpc.l2'],
    );
  });

  it('reports the judged block and no owner set in the trace', async () => {
    const out = await main(input);
    if (!out.ok) throw new Error(out.error);

    const append = out.trace.find((step: any) => step.step === 'appendBlock');
    expect(append).toEqual({ step: 'appendBlock', block: 880, modules: VERDICT.modules });
    expect(append).not.toHaveProperty('ownerSet');
  });
});
