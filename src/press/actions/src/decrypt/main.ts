/// <reference path="../action_globals.ts" />

import type { ActionResult, DecryptData, DecryptParams } from '@s2s/soul2soul-shared/lit-actions';
import { decryptAuthorDraft } from '../libs/author-draft';
import { authDigest, bindVerifyProof, canAuthorVerdict } from '../libs/gates';
import { evmChainId, evmRead } from '../libs/evm';
import { catFile } from '../libs/ipfs.factory';

const ACTION = 'decrypt';

/**
 * Decrypt (author draft) — GATES-1, opening a draft for the author Safe that
 * keeps it.
 *
 * The wrapper is only wiring: the modules, the pin and every refusal live in
 * ../libs/author-draft, which takes them as injected dependencies so they run in
 * a unit test. `gateway` arrives from `LitService`, which owns it; the action
 * cats the entry CID the pinned read returned.
 */
export async function main(
  input: DecryptParams & { gateway: string },
): Promise<ActionResult<DecryptData>> {
  const rpcs = input.rpcs?.L2;
  const chainId = await evmChainId(rpcs);
  const proof = {
    signer: input.authorSafe,
    signature: input.signature,
    scheme: input.signatureScheme ?? ('eoa' as const),
    chainId,
  };
  const digest = authDigest();
  const verifyProof = bindVerifyProof(rpcs, chainId);

  const outcome = await decryptAuthorDraft(
    {
      pkpId: input.pkpId,
      genesis: input.genesis,
      authorSafe: input.authorSafe,
      proof,
      digest,
    },
    {
      // One call for the whole author question: the Safe's modules, whose the
      // genesis is, the append block and the proof answer. The action reads the
      // entry from what the verdict carries, so nothing is resolved twice.
      canAuthorVerdict: (genesis, authorSafe, gateProof, gateDigest, verifier) =>
        canAuthorVerdict(genesis, authorSafe, gateProof, gateDigest, verifier, rpcs),
      verifyProof,
      read: (target, abi, fn, args, block) => evmRead('L2', target, abi, fn, args, rpcs, block),
      cat: (cid) => {
        if (!input.gateway) throw new Error('no gateway');
        return catFile(input.gateway, cid);
      },
      decrypt: (ciphertext) => Lit.Actions.Decrypt({ pkpId: input.pkpId, ciphertext }),
    },
  );

  return { ...outcome, action: ACTION };
}
