// Gates — the RULES live in @s2s/soul2soul-shared/gates; this file is the
// adapter that binds them to this action runtime's EVM interface.
//
// Two things are Lit-specific and therefore stay here:
//   - `evmRead` (./evm) — the action-scoped chain interface, including the RPC
//     list handling and the L1/L2 split
//   - `extractSignerAddress` — uses the `ethers` v5 global that the Lit Action
//     runtime injects; it is a signature utility, not a gate
//
// Call signatures are unchanged so existing callers and their mocks keep
// working; what moved is the decision logic.
//
// Note userAddress is added as a parameter since :userAddress was a Lit placeholder for the connected wallet — you'll need to pass that explicitly now.

import { evmRead } from './evm';
import {
    canPublish as gateCanPublish,
    canPreview as gateCanPreview,
    canRead as gateCanRead,
    canReset as gateCanReset,
    canReview as gateCanReview,
    isOutOfForce as gateIsOutOfForce,
    canAuthorVerdict as gateCanAuthorVerdict,
    type CanAuthorOptions,
    type CanAuthorVerdict,
    type GateRead,
    type GateValueRead,
} from '@s2s/soul2soul-shared/gates';

export const extractSignerAddress = (messageHash: string, signature: string): string => {
    return ethers.utils.recoverAddress(messageHash, signature);
};

/** Bind the injected GateRead to this runtime's evmRead (L2 + optional RPC list). */
const bindRead = (rpcs?: string[]): GateRead => (target, abi, fn, args) =>
    evmRead('L2', target, abi, fn, args, rpcs);

/**
 * The same binding for the gate's value reads. `evmRead` answers `unknown`
 * (contract tuples and uints come back as ethers shapes the gate narrows), so
 * the declared return is what the gate expects, not what the runtime knows.
 */
const bindValueRead = (rpcs?: string[]): GateValueRead => (target, abi, fn, args) =>
    evmRead('L2', target, abi, fn, args, rpcs);

export const canRead = (
    contentId: string,
    safeAddress: string,
    publicationModule: string,
    signerAddress: string,
    rpcs: string[],
): Promise<boolean> =>
    gateCanRead(
        bindRead(rpcs),
        bindValueRead(rpcs),
        contentId,
        safeAddress,
        publicationModule,
        signerAddress,
    );

export const canPublish = (
    authorSafeAddress: string,
    publicationModule: string,
    signerAddress: string,
    rpcs?: string[],
): Promise<boolean> =>
    gateCanPublish(bindRead(rpcs), authorSafeAddress, publicationModule, signerAddress);

export const canReview = (
    contentId: string,
    publicationModule: string,
    signerAddress: string,
    rpcs?: string[],
): Promise<boolean> =>
    gateCanReview(bindRead(rpcs), contentId, publicationModule, signerAddress);

/**
 * May this signer open this manuscript before the offer is accepted? Admits a
 * listed reviewer, the manuscript's author recorded by the publication and
 * named by its drafts log, or an owner of the publication Safe. Every path
 * requires the genesis to sit under an agreement or an offer. See `canPreview`
 * in the shared gates.
 */
export const canPreview = (
    contentId: string,
    publicationModule: string,
    signerAddress: string,
    rpcs?: string[],
): Promise<boolean> =>
    gateCanPreview(
        bindRead(rpcs),
        bindValueRead(rpcs),
        contentId,
        publicationModule,
        signerAddress,
    );

export const canReset = (
    multisig: string,
    signerAddress: string,
    rpcs?: string[],
): Promise<boolean> =>
    gateCanReset(bindRead(rpcs), multisig, signerAddress);

const HAS_AGREEMENT_ABI = ['function hasAgreement(bytes32 genesis) view returns (bool)'];

/**
 * Is an agreement on this genesis in force on this publication? The renderer's
 * decrypt gate (GATES-3): the press opens every item the publication approved,
 * which is not the question `canRead` asks (whether one reader may open one
 * genesis). `genesis` is already bytes32 — the caller normalises with
 * `toBytes32Id`, this read hashes nothing.
 */
export const hasAgreement = async (
    genesis: string,
    publicationModule: string,
    rpcs?: string[],
): Promise<boolean> =>
    (await evmRead('L2', publicationModule, HAS_AGREEMENT_ABI, 'hasAgreement', [genesis], rpcs)) ===
    true;

const SAFE_ABI = ['function safe() view returns (address)'];
const CAN_READ_ABI = ['function canRead(bytes32 genesis, address reader) view returns (bool)'];

/**
 * Does this genesis sit under an agreement or an open offer on this publication?
 *
 * This is the render preview path's question: a preview may open a manuscript
 * while a deal holds it, so a preview never outlives the deal. It asks the
 * module's `safe()` and then the module's own `canRead(genesis, safe)`, the
 * same view the preview revoke guard reads. `evmRead` caches read promises per
 * invocation, so `safe()` is one read per run however many items ask.
 *
 * It uses raw `evmRead` on purpose rather than the shared `canRead` gate, which
 * also asks whether the reader owns their Safe — a question the press does not
 * need to answer for itself. `genesis` is already bytes32; this helper hashes
 * nothing. Only a literal `true` admits, and a failed read throws: no catch.
 */
export const dealInForce = async (
    genesis: string,
    publicationModule: string,
    rpcs?: string[],
): Promise<boolean> => {
    const safe = await evmRead('L2', publicationModule, SAFE_ABI, 'safe', [], rpcs);
    return (
        (await evmRead(
            'L2',
            publicationModule,
            CAN_READ_ABI,
            'canRead',
            [genesis, safe],
            rpcs,
        )) === true
    );
};

/**
 * Is this genesis out of force on this publication? `genesis` is already
 * bytes32 — the caller normalises, this gate hashes nothing.
 */
export const isOutOfForce = (
    genesis: string,
    publicationModule: string,
    rpcs?: string[],
): Promise<boolean> =>
    gateIsOutOfForce(bindRead(rpcs), genesis, publicationModule);

/**
 * May this signer open this draft because it is theirs, and what did the gate
 * decide that from?
 *
 * The whole author question in one call: the Safe's modules, the drafts log's
 * `authorOf`, the append block and the owner answer. The decrypt action takes
 * the verdict rather than composing the reads itself, so nothing is resolved
 * twice in one execution and the entry is read from the module and at the block
 * the answer was judged from.
 */
export const canAuthorVerdict = (
    genesis: string,
    authorSafe: string,
    signerAddress: string,
    rpcs?: string[],
    options?: CanAuthorOptions,
): Promise<CanAuthorVerdict> =>
    gateCanAuthorVerdict(
        bindRead(rpcs),
        bindValueRead(rpcs),
        genesis,
        authorSafe,
        signerAddress,
        options,
    );
