// Gates — the RULES live in @s2s/soul2soul-shared/gates; this file is the
// adapter that binds them to this action runtime's EVM interface.
//
// Two things are Lit-specific and therefore stay here:
//   - `evmRead` (./evm) — the action-scoped chain interface, including the RPC
//     list handling and the L1/L2 split
//   - `bindVerifyProof` — uses the `ethers` v5 global that the Lit Action
//     runtime injects for the EOA branch, and `verifySafeSignature` for the
//     ERC-1271 branch
//
// Every gate takes a `GateProof`: the identity the request speaks for, its
// signature, the scheme and the chain. The gates never read a key and never ask
// who owns a Safe; they hand the proof and the digest to the verifier built
// here. `authDigest()` is the digest every action request is signed over.

import { evmRead } from './evm';
import { verifySafeSignature } from '@s2s/soul2soul-shared/signature';
import {
    canPublish as gateCanPublish,
    canPreview as gateCanPreview,
    canRead as gateCanRead,
    canReset as gateCanReset,
    canReview as gateCanReview,
    canPublicationAuthor as gateCanPublicationAuthor,
    isOutOfForce as gateIsOutOfForce,
    canAuthorVerdict as gateCanAuthorVerdict,
    type CanAuthorOptions,
    type CanAuthorVerdict,
    type GateProof,
    type GateRead,
    type GateValueRead,
    type ProofVerifier,
} from '@s2s/soul2soul-shared/gates';

/** The message a caller signs to prove the identity it names is its own. */
export const AUTH_MESSAGE = 'lit actions auth';

/** The digest of {@link AUTH_MESSAGE} — what every action gate is asked about. */
export const authDigest = (): string => ethers.utils.hashMessage(AUTH_MESSAGE);

const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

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

/**
 * The host's answer to "did this identity sign this digest?".
 *
 * `erc1271` asks the Safe itself: its own threshold decides whether the packed
 * owners' signatures count, and the chain id is part of the SafeMessage domain.
 * Anything else recovers the EOA and compares; a signature that does not
 * recover is false, never a throw.
 */
export const bindVerifyProof = (rpcs: string[] | undefined, chainId: number): ProofVerifier => {
    return async (proof: GateProof, digest: string): Promise<boolean> => {
        if (proof.scheme === 'erc1271') {
            return verifySafeSignature({
                read: bindValueRead(rpcs),
                chainId,
                safe: proof.signer,
                digest,
                signature: proof.signature,
            });
        }
        try {
            return sameAddress(extractSignerAddress(digest, proof.signature), proof.signer);
        } catch {
            return false;
        }
    };
};

export const canRead = (
    contentId: string,
    publicationModule: string,
    proof: GateProof,
    digest: string,
    verifyProof: ProofVerifier,
    rpcs?: string[],
): Promise<boolean> =>
    gateCanRead(
        bindRead(rpcs),
        bindValueRead(rpcs),
        contentId,
        publicationModule,
        proof,
        digest,
        verifyProof,
    );

export const canPublish = (
    authorSafeAddress: string,
    publicationModule: string,
    proof: GateProof,
    digest: string,
    verifyProof: ProofVerifier,
    rpcs?: string[],
): Promise<boolean> =>
    gateCanPublish(
        bindRead(rpcs),
        authorSafeAddress,
        publicationModule,
        proof,
        digest,
        verifyProof,
    );

/**
 * Is this proof the publication's recorded author of this genesis? The render
 * asks this on the revocation path: the publication's own `authorOf` must name
 * the proof's signer and that proof must verify, without consulting the author
 * Safe's drafts log or modules.
 */
export const canPublicationAuthor = (
    genesis: string,
    publicationModule: string,
    proof: GateProof,
    digest: string,
    verifyProof: ProofVerifier,
    rpcs?: string[],
): Promise<boolean> =>
    gateCanPublicationAuthor(
        bindValueRead(rpcs),
        genesis,
        publicationModule,
        proof,
        digest,
        verifyProof,
    );

export const canReview = (
    contentId: string,
    publicationModule: string,
    signerAddress: string,
    rpcs?: string[],
): Promise<boolean> =>
    gateCanReview(bindRead(rpcs), contentId, publicationModule, signerAddress);

/**
 * May this proof open this manuscript before the offer is accepted? Admits a
 * listed reviewer, the manuscript's author recorded by the publication and
 * named by its drafts log, or the publication Safe itself. Every path requires
 * the genesis to sit under an agreement or an offer. See `canPreview` in the
 * shared gates.
 */
export const canPreview = (
    contentId: string,
    publicationModule: string,
    proof: GateProof,
    digest: string,
    verifyProof: ProofVerifier,
    rpcs?: string[],
): Promise<boolean> =>
    gateCanPreview(
        bindRead(rpcs),
        bindValueRead(rpcs),
        contentId,
        publicationModule,
        proof,
        digest,
        verifyProof,
    );

export const canReset = (
    multisig: string,
    proof: GateProof,
    digest: string,
    verifyProof: ProofVerifier,
    rpcs?: string[],
): Promise<boolean> =>
    gateCanReset(bindRead(rpcs), multisig, proof, digest, verifyProof);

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
 * Has this genesis been offered to this publication and not taken back: is it
 * an open offer or an agreement?
 *
 * This is the render preview path's question. A preview may open a manuscript
 * while the offer stands, and once the offer is accepted the agreement keeps
 * the answer true, so a preview never outlives the manuscript's standing. It asks the
 * module's `safe()` and then the module's own `canRead(genesis, safe)`, the
 * same view the preview revoke guard reads. `evmRead` caches read promises per
 * invocation, so `safe()` is one read per run however many items ask.
 *
 * It uses raw `evmRead` on purpose rather than the shared `canRead` gate, which
 * also asks whether the reader owns their Safe — a question the press does not
 * need to answer for itself. `genesis` is already bytes32; this helper hashes
 * nothing. Only a literal `true` admits, and a failed read throws: no catch.
 */
export const isOffered = async (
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

const IS_GENESIS_ABI = ['function isGenesis(bytes32 genesis) view returns (bool)'];

/**
 * Has this publication ever recorded this genesis? True means the genesis was
 * offered to it at some point, whether or not an agreement or offer is in force
 * now. `isOffered` answers the narrower current-standing question; this helper
 * separates a draft the publication never saw from an offer that has ended.
 * `genesis` is already bytes32; only a literal `true` counts and a failed read
 * throws.
 */
export const hasPublicationRecord = async (
    genesis: string,
    publicationModule: string,
    rpcs?: string[],
): Promise<boolean> =>
    (await evmRead('L2', publicationModule, IS_GENESIS_ABI, 'isGenesis', [genesis], rpcs)) ===
    true;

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
 * May this proof open this draft because it is the author Safe's, and what did
 * the gate decide that from?
 *
 * The whole author question in one call: the Safe's modules, the drafts log's
 * `authorOf`, the append block and the proof answer. The decrypt action takes
 * the verdict rather than composing the reads itself, so nothing is resolved
 * twice in one execution and the entry is read from the module and at the block
 * the answer was judged from.
 */
export const canAuthorVerdict = (
    genesis: string,
    authorSafe: string,
    proof: GateProof,
    digest: string,
    verifyProof: ProofVerifier,
    rpcs?: string[],
    options?: CanAuthorOptions,
): Promise<CanAuthorVerdict> =>
    gateCanAuthorVerdict(
        bindRead(rpcs),
        bindValueRead(rpcs),
        genesis,
        authorSafe,
        proof,
        digest,
        verifyProof,
        options,
    );

/**
 * Is this caller the author of this genesis? The caller's own drafts log must
 * record the genesis and the proof must verify for the caller.
 *
 * The render asks this for a preview of a manuscript no publication was
 * offered. A publish whose canPublish refuses asks `canPublicationAuthor`
 * instead, because the publication's recorded author is the question there. It
 * is `canAuthorVerdict` where the caller only needs the yes.
 */
export const isCallerAuthor = async (
    genesis: string,
    authorSafe: string,
    proof: GateProof,
    digest: string,
    verifyProof: ProofVerifier,
    rpcs?: string[],
    options?: CanAuthorOptions,
): Promise<boolean> =>
    (
        await canAuthorVerdict(
            genesis,
            authorSafe,
            proof,
            digest,
            verifyProof,
            rpcs,
            options,
        )
    ).ok;
