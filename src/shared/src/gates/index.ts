// ============================================================================
// Gates — the protocol's answer to "may this happen?".
//
// These predicates are the rules, not the plumbing: each one asks the chain a
// fixed set of questions and combines the answers. The chain reads are
// injected as a `GateRead`, because the EVM interface belongs to the caller —
// a Lit Action reads through its own action-scoped provider, a browser reads
// through a wallet's RPC, a CLI through whatever it was configured with. This
// module never imports a provider, never holds a key, and never writes.
//
// A request carries a `GateProof`: the identity it speaks for, the signature,
// the scheme, and the chain it was signed on. The gates never read a key and
// never ask who owns a Safe. They hand the proof and the digest to the host's
// `ProofVerifier`, which answers ERC-1271 for a Safe (the Safe's own threshold
// is the ownership rule) and recovery for an EOA. An identity signs for itself;
// there is no block-pinned owner set to consult, and no `isOwner` read.
//
// The append block of a version's last entry is still reported — it is
// provenance a caller may use — but no gate judges ownership at it.
//
// `digest` is the thing that was signed: the S2S EIP-712 digest for a
// manuscript, or the auth digest (`hashMessage('lit actions auth')`) for an
// action request. The gate takes it as an argument; it does not compute it.
//
// GATES-4 is an OBLIGATION, not a prohibition: canPublish answers "would the
// publication accept this author?", and the full admission also requires the
// author Safe's own proof. canPublish asks the contract and verifies that
// proof, so the two together are what the protocol requires of anyone
// admitting a write. canPublicationAuthor is the revocation-path question: the
// publication's recorded `authorOf` must name the proof's signer and that proof
// must verify, with no drafts-log or Safe-module read.
//
// V3 splits the takedown in two. `retract` is the genesis author's verb and
// terminal: it ends the genesis, so `makeOffer` and `admit` revert `Ended()`
// afterwards. `reject` is the publication's verb and reversible: an agreement
// returns to the pending offer set and the safe may admit it again. Nothing in
// this module writes; `canReset` is the publication Safe's authority to reject.
//
// Known gap (GATES-4, implementation shortfall): `retract` tests `genesisAuthor`
// only, so an author who has been removed from the whitelist can always end
// their own earlier work — "or has carried" is not yet enforced on-chain.
//
// `canAuthor` is the author-side gate: it asks the whole GATES-1 question about
// one genesis — the Safe's modules, the drafts log's `authorOf`, and the proof —
// and its verdict form reports what it read. A caller that needs the module
// answers and the append block as well as yes or no asks `canAuthorVerdict`: the
// decrypt action reads the draft entry from the module the verdict names.
//
// `canRead` asks the publication's own `canRead` for the proving identity — the
// contract decides which agreements, offers and reviewer sets count — and then
// either asks the author verdict or accepts the proof directly, because a
// reviewer and the publication Safe sign for themselves.
//
// `canPreview` is the gate for opening a manuscript before the offer is
// accepted. All three admitted paths require the genesis to sit under an
// agreement or an offer, so a preview never outlives the deal: a genesis the
// publication never recorded, or whose offer is over, is refused even to its
// author. The identities are the reader who may review (the contract's
// `canReview`, which already requires agreement or offer), the manuscript's
// author (the publication's recorded `authorOf` names the author Safe, the
// drafts log must then name the same Safe, and that Safe's proof is verified),
// and the publication Safe itself (the module's `safe()`, matched to the proof's
// signer).
//
// Runtime note: the Lit Action runtime supplies ethers (an action's `require`
// resolves it, and a bare global is also present), which is what the default
// genesis normaliser uses. A host without ethers — a browser plugin, the
// safe-app, a CLI — must pass its own normaliser to canRead, or hand it an
// already-bytes32 id.
// ============================================================================

import { toBytes32Id } from '../manuscript/identity/contract-id';
import { resolveAuthorModules, type AuthorModulesError } from './modules';
/**
 * Normalises a content reference into the bytes32 genesis the contract keys
 * deals by. The default hashes through ethers, which the Lit Action runtime
 * provides; other hosts pass their own.
 */
export type IdNormaliser = (ref: string) => string;

/**
 * A read against the EVM, as the caller implements it.
 * Returns the decoded boolean result of a view function.
 */
export type GateRead = (
  target: string,
  abi: string[],
  fn: string,
  args: unknown[],
) => Promise<boolean>;

/**
 * A read whose answer is not a boolean: an address, a block number, a list. The
 * caller decodes it; the gates narrow it. Module resolution uses this; a
 * boolean read uses {@link GateRead}.
 */
export type GateValueRead = (
  target: string,
  abi: string[],
  fn: string,
  args: unknown[],
) => Promise<unknown>;

/**
 * What a request carries: an identity, a signature by that identity, and the
 * chain it was signed for.
 *
 * `signer` is the identity the request speaks for. For an `erc1271` proof that
 * is a Safe address, and the Safe's own threshold decides whether the packed
 * owners' signatures count. For an `eoa` proof it is the recovered address.
 * `scheme` is a hint for the host's verifier; omitted, the host decides from
 * the shape.
 */
export interface GateProof {
  signer: string;
  signature: string;
  scheme?: 'eoa' | 'erc1271';
  chainId: number;
}

/**
 * The host's answer to "did this identity sign this digest?".
 *
 * Built by the host, never by a gate: for `erc1271` it calls
 * {@link verifySafeSignature} from `../signature` with the chain reads and the
 * proof's `chainId`; for `eoa` it recovers the signer and compares. A rejection
 * or a throw is a refusal.
 */
export type ProofVerifier = (proof: GateProof, digest: string) => Promise<boolean>;

/**
 * Options shared by the gates that normalise a content reference. Supplying
 * `toId` replaces the ethers default for a host that has no ethers global.
 */
export interface CanReadOptions {
  /** Normaliser for a raw content reference. Defaults to the ethers one. */
  toId?: IdNormaliser;
}

const CAN_PUBLISH_ABI = ['function canPublish(address _author) view returns (bool)'];
const CAN_READ_ABI = ['function canRead(bytes32 genesis, address reader) view returns (bool)'];
const CAN_REVIEW_ABI = ['function canReview(bytes32 genesis, address who) view returns (bool)'];
/**
 * DraftsModuleV1 and S2SPublicationModuleV0_1 — the recorded author of a
 * genesis. Both expose the same getter; `canPreview` and
 * `canPublicationAuthor` ask the publication, where the first `makeOffer` writes
 * it, and `canAuthor` asks the author Safe's drafts log.
 */
const AUTHOR_OF_ABI = ['function authorOf(bytes32 genesis) view returns (address)'];
/** DraftsModuleV1 — the block behind each version, index for index with history(). */
const BLOCKS_OF_ABI = ['function blocksOf(bytes32 genesis) view returns (uint64[] blocks)'];
/** S2SPublicationModuleV0_1 — whether an agreement on this genesis is in force. */
const HAS_AGREEMENT_ABI = ['function hasAgreement(bytes32 genesis) view returns (bool)'];
/** S2SPublicationModuleV0_1 — whether an offer on this genesis is still open. */
const HAS_OFFER_ABI = ['function hasOffer(bytes32 genesis) view returns (bool)'];
/** S2SPublicationModuleV0_1 — the publication Safe this module serves. */
const SAFE_ABI = ['function safe() view returns (address)'];

const ZERO_ADDRESS = /^0x0{40}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;

const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** A boolean answer read defensively: a throw or any non-`true` refuses. */
const answeredTrue = async (question: () => Promise<boolean>): Promise<boolean> => {
  try {
    return ((await question()) as unknown) === true;
  } catch {
    return false;
  }
};

/**
 * The proof's identity is `identity`, and the verifier accepts the proof over
 * `digest`. A proof for another identity is false without a verify call: the
 * verifier would only be asked about a signer the gate did not want.
 */
const provesIdentity = async (
  proof: GateProof,
  identity: string,
  digest: string,
  verifyProof: ProofVerifier,
): Promise<boolean> =>
  sameAddress(proof.signer, identity) && (await answeredTrue(() => verifyProof(proof, digest)));

/**
 * The block number of the last version of a genesis, or `undefined` when the
 * answer is not a block list at all. `uint64` answers arrive as numbers, decimal
 * strings or BigNumbers depending on the caller's decoder.
 *
 * Reported as provenance only. No gate decides anything from it.
 */
export const lastVersionBlock = (blocks: unknown): number | undefined => {
  if (!Array.isArray(blocks) || blocks.length === 0) return undefined;
  const last = blocks[blocks.length - 1] as unknown;
  if (typeof last === 'number') return last;
  if (typeof last === 'string') {
    const parsed = Number(last);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (last && typeof (last as { toNumber?: unknown }).toNumber === 'function') {
    try {
      return (last as { toNumber: () => number }).toNumber();
    } catch {
      return undefined;
    }
  }
  return undefined;
};

/**
 * May this author Safe write to this publication, on behalf of this proof?
 *
 * Two questions, both required:
 *   - the publication admits the author Safe (`canPublish`)
 *   - the proof's signer is that author Safe, and verifies over the digest
 *
 * The signer is the author Safe itself, not an owner of it: the Safe's own
 * threshold is the ownership rule, answered inside the verifier.
 */
export const canPublish = async (
  read: GateRead,
  authorSafeAddress: string,
  publicationModule: string,
  proof: GateProof,
  digest: string,
  verifyProof: ProofVerifier,
): Promise<boolean> => {
  const [admitted, proved] = await Promise.all([
    answeredTrue(() =>
      read(publicationModule, CAN_PUBLISH_ABI, 'canPublish', [authorSafeAddress]),
    ),
    provesIdentity(proof, authorSafeAddress, digest, verifyProof),
  ]);

  return admitted && proved;
};

/**
 * Is this proof the publication's recorded author of this genesis?
 *
 * The revocation-side admission of GATES-4 (AUTHOR-3): the publication's own
 * `authorOf(genesis)` names the manuscript's author, and the proof must be that
 * identity and verify. It reads only the publication module — no drafts log and
 * no Safe module list — so the publication's record is the whole author
 * question.
 *
 * Fail-closed: a read that throws, an answer that is not an address, and the
 * zero address all refuse. `contentId` is normalised as {@link canRead}
 * normalises it; pass `toId` when your host has no ethers.
 */
export const canPublicationAuthor = async (
  readValue: GateValueRead,
  contentId: string,
  publicationModule: string,
  proof: GateProof,
  digest: string,
  verifyProof: ProofVerifier,
  options: CanReadOptions = {},
): Promise<boolean> => {
  const genesis = (options.toId ?? toBytes32Id)(contentId);
  let author: unknown;
  try {
    author = await readValue(publicationModule, AUTHOR_OF_ABI, 'authorOf', [genesis]);
  } catch {
    return false;
  }
  if (typeof author !== 'string' || !ADDRESS.test(author) || ZERO_ADDRESS.test(author)) {
    return false;
  }
  return provesIdentity(proof, author, digest, verifyProof);
};

/**
 * Options for {@link canAuthor}. Both are optional; the gate answers without
 * either.
 */
export interface CanAuthorOptions {
  /**
   * `AuthorContractsFactory`. Supplied only to order the module probes; the
   * Safe's own enabled-module list remains the proof. See ./modules.ts.
   */
  factory?: string;
  /** Normaliser for a raw content reference. Defaults to the ethers one. */
  toId?: IdNormaliser;
}

/**
 * May this proof open this manuscript because it is the author's?
 *
 * The author branch of GATES-1, and the author-side half of {@link canRead}:
 * `canRead` asks the publication to admit the reader and then asks this
 * question; `canAuthor` asks only this one, because a draft was never offered
 * to anyone and no agreement is involved. It takes the author Safe, not a
 * module, because the Safe is the identity the drafts log is about.
 *
 * Three reads:
 *
 *   1. Resolve the Safe's two modules: the drafts log and, if the Safe runs
 *      one, the owner history. Both are proven by the Safe's own
 *      `getModulesPaginated` and by each module's `supportsInterface`. Two
 *      modules answering one role is a refusal, and so is a list that cannot be
 *      read: without the drafts log there is no `authorOf`, so an unresolvable
 *      Safe is refused rather than answered from an assumption. The owner
 *      history is optional and its presence changes no decision; it is
 *      reported because module resolution found it.
 *   2. `authorOf(genesis)` on the drafts log must name the Safe it was given.
 *      A genesis another Safe kept is refused, and so is an unknown one (the
 *      module answers the zero address rather than reverting).
 *   3. The proof's signer must be that Safe and the verifier must accept the
 *      proof over the digest. A proof for another signer is refused without a
 *      verify call. Ownership at a block is never asked.
 *
 * One question, one answer: {@link CanAuthorVerdict} carries what the gate read,
 * so a caller that needs the modules, the entry author or the append block takes
 * them from the answer instead of reading them again.
 *
 * No publication is involved, so a draft that was never offered to anyone still
 * opens, and the fact survives the publication de-listing its author.
 *
 * A caller MUST also check the item it decrypted: `append` is `onlySafe`, but a
 * Safe can log any genesis with any ciphertext CID, so a genesis in the log only
 * says "this Safe kept this document here" — see
 * docs/specs/author/SPEC-author-drafts.md. Bind the blob by requiring
 * `public.author` to equal `authorSafe` before treating the ciphertext as that
 * author's.
 */
export const canAuthor = async (
  read: GateRead,
  readValue: GateValueRead,
  genesis: string,
  authorSafe: string,
  proof: GateProof,
  digest: string,
  verifyProof: ProofVerifier,
  options: CanAuthorOptions = {},
): Promise<boolean> =>
  (
    await canAuthorVerdict(
      read,
      readValue,
      genesis,
      authorSafe,
      proof,
      digest,
      verifyProof,
      options,
    )
  ).ok;

/**
 * What {@link canAuthor} decided, and what it decided it from.
 *
 * `block` is the append block of the genesis's last version, reported wherever
 * the log answered one. It is provenance: the proof was verified against the
 * Safe's current threshold, and no owner set is read at the block. It is
 * reported as 0 when the log recorded 0 (a version older than the block field,
 * or one carried in by an import) and is absent when the log answered no usable
 * list. It is also reported on a refusal that got as far as `blocksOf`.
 *
 * It is NOT reported on the refusals that never reach `blocksOf`: a module list
 * that cannot be resolved or is ambiguous, a genesis the drafts log does not
 * name (zeroed `authorOf`), and a genesis the log names for another Safe.
 *
 * `modules` and `author` are what the gate had already read when it decided, so
 * a caller that needs the same two answers does not resolve them again — a
 * second lookup would spend chain calls and, if the Safe's module set rotated
 * in between, judge the entry against a different log. `modules` is absent
 * exactly when the lookup answered nothing, and `modulesError` then says why.
 * `modules.ownerHistory` is absent when the Safe runs no owner-history module,
 * which is no reason to refuse: nothing here judges ownership at a block.
 * `author` is absent when the drafts log names no author for the genesis, and
 * present (as the log's own answer) whenever it named one, including another
 * Safe's.
 */
export interface CanAuthorVerdict {
  ok: boolean;
  block?: number;
  /** `ownerHistory` is absent when the Safe runs no owner-history module. */
  modules?: { drafts: string; ownerHistory?: string };
  modulesError?: AuthorModulesError;
  author?: string;
}

/**
 * The reads of {@link canAuthor}, reporting the block they observed and the
 * module answers they were judged from.
 *
 * The block is reported so a caller can read the entry at the same version the
 * verdict saw; a version appended since then would be read at the head instead.
 * It is reported on a refusal too, so a caller that was refused can still say
 * which version the log recorded. See {@link CanAuthorVerdict} for the exact
 * paths.
 */
export const canAuthorVerdict = async (
  read: GateRead,
  readValue: GateValueRead,
  genesis: string,
  authorSafe: string,
  proof: GateProof,
  digest: string,
  verifyProof: ProofVerifier,
  options: CanAuthorOptions = {},
): Promise<CanAuthorVerdict> =>
  authorVerdict(
    read,
    readValue,
    (options.toId ?? toBytes32Id)(genesis),
    authorSafe,
    proof,
    digest,
    verifyProof,
    options.factory,
  );

/**
 * The reads themselves, over a genesis already normalised to bytes32. Callers
 * that normalise on their own — `canRead`, which answers its publication
 * question about the same id — come here directly, so no id is hashed twice.
 */
const authorVerdict = async (
  read: GateRead,
  readValue: GateValueRead,
  genesisId: string,
  authorSafe: string,
  proof: GateProof,
  digest: string,
  verifyProof: ProofVerifier,
  factory?: string,
): Promise<CanAuthorVerdict> => {
  const modules = await resolveAuthorModules(read, readValue, authorSafe, {
    factory,
    // The history module is reported when it exists, never required: no gate
    // judges ownership at the append block any more.
    ownerHistoryOptional: true,
  });
  if (!modules.ok) return { ok: false, modulesError: modules.error };

  const resolved = {
    drafts: modules.drafts,
    ...(modules.ownerHistory ? { ownerHistory: modules.ownerHistory } : {}),
  };
  const author = await readValue(modules.drafts, AUTHOR_OF_ABI, 'authorOf', [genesisId]);

  // Unknown genesis: DraftsModuleV1 returns a zeroed Entry rather than
  // reverting, so this is the "no such draft" case, not a broken read.
  if (typeof author !== 'string' || author === '' || ZERO_ADDRESS.test(author)) {
    return { ok: false, modules: resolved };
  }

  // The module must name the Safe this gate was asked about. A genesis kept in
  // another Safe's log is not this Safe's, however the caller labelled it.
  if (!sameAddress(author, authorSafe)) return { ok: false, modules: resolved, author };

  const block = lastVersionBlock(
    await readValue(modules.drafts, BLOCKS_OF_ABI, 'blocksOf', [genesisId]),
  );

  // The proof is the whole ownership question: the signer is the author Safe and
  // the Safe's own threshold decides whether its signature counts.
  const ok = await provesIdentity(proof, authorSafe, digest, verifyProof);

  return {
    ok,
    ...(block === undefined ? {} : { block }),
    modules: resolved,
    author,
  };
};

/**
 * May this proof read this content item?
 *
 * The publication's own `canRead(genesis, proof.signer)` decides which
 * agreements, offers and reviewer lists admit the identity. Then:
 *
 *   - If the genesis's drafts log, asked of the proving Safe, names that Safe
 *     and the proof verifies, it is the author and is admitted. If the log names
 *     that Safe but the proof does not verify, it is refused: the author path
 *     does not fall through to a generic proof.
 *   - Otherwise the proof is admitted on its own. A reviewer and the publication
 *     Safe sign for themselves, and the publication already admitted the
 *     identity it named.
 *
 * The author's right outlives a key rotation because the Safe's threshold at ask
 * time is the rule. A reviewer no longer needs to own a Safe the contract named;
 * the reviewer's own signature is the proof.
 *
 * `contentId` is normalised to bytes32 the same way the writes normalise it: an
 * already-hashed 0x+64hex id passes through, anything else (a raw CID, an
 * objectId) is keccak256-hashed. Pass `toId` when your host has no ethers. The
 * one normalised id answers every question.
 */
export const canRead = async (
  read: GateRead,
  readValue: GateValueRead,
  contentId: string,
  publicationModule: string,
  proof: GateProof,
  digest: string,
  verifyProof: ProofVerifier,
  options: CanReadOptions = {},
): Promise<boolean> => {
  const genesis = (options.toId ?? toBytes32Id)(contentId);

  const admitted = await answeredTrue(() =>
    read(publicationModule, CAN_READ_ABI, 'canRead', [genesis, proof.signer]),
  );
  if (!admitted) return false;

  const isAuthor = await authorVerdict(
    read,
    readValue,
    genesis,
    proof.signer,
    proof,
    digest,
    verifyProof,
  );
  if (isAuthor.ok) return true;

  // The verdict named the genesis for the proving Safe: that Safe is the
  // author's, so its answer is the whole answer. A failed author proof is a
  // refusal, not an invitation to prove some other identity.
  if (isAuthor.author && sameAddress(isAuthor.author, proof.signer)) return false;

  // Any other admitted identity — the publication Safe or a reviewer — signs for
  // itself, and the publication's `canRead` already admitted it.
  return answeredTrue(() => verifyProof(proof, digest));
};

/**
 * May this signer read this content item as a reviewer?
 *
 * The contract answers this itself: `who` is in the publication's reviewer set
 * and the genesis sits under an agreement or an offer. No ownership read — a
 * reviewer is an address on the publication, and the caller verifies the
 * reviewer's proof.
 */
export const canReview = async (
  read: GateRead,
  contentId: string,
  publicationModule: string,
  signerAddress: string,
  toId: IdNormaliser = toBytes32Id,
): Promise<boolean> => {
  const genesis = toId(contentId);
  return read(publicationModule, CAN_REVIEW_ABI, 'canReview', [genesis, signerAddress]);
};

/**
 * May this proof open this manuscript as a preview, before the offer is
 * accepted?
 *
 * A preview is the step between an offer and an agreement: the reader wants to
 * see the manuscript, and the author has not accepted yet. Every path requires
 * the genesis to sit under an agreement or an offer, because a preview must not
 * outlive the deal. A genesis the publication never recorded, or whose offer is
 * over, is refused to everyone.
 *
 * Three identities are admitted, and they are asked in this order:
 *
 *   - A listed reviewer. The contract's `canReview(genesis, who)` answers this,
 *     and it already requires the genesis to sit under an agreement or an
 *     offer. The reviewer's own proof must also verify; a reviewer signs for
 *     themselves.
 *   - The manuscript's author. The publication's `authorOf(genesis)` names its
 *     recorded author of the genesis, not the writer of any particular append.
 *     The drafts log must then name that same Safe, and the proof's signer must
 *     be that Safe and verify. An `authorOf` that answers nothing usable (a
 *     missing answer, a non-address, the zero address) refuses this path only,
 *     and so does a drafts log that names another Safe.
 *   - The publication Safe. The module names that Safe in its own `safe()`
 *     getter; the proof's signer must be that Safe and must verify.
 *
 * The agreement and offer reads come first, together with the reviewer
 * question: when neither is true, the preview is refused before any author or
 * Safe read is spent. A failed agreement or offer read is a refusal, not a
 * fall-open. A reviewer yes still short-circuits the author and owner paths,
 * because the contract's condition already implies agreement-or-offer.
 *
 * The difference from {@link canRead}: `canRead` admits the author through the
 * drafts log and every other reader through the publication contract alone.
 *
 * The reads are ordered: `canReview`, `hasAgreement` and `hasOffer` in
 * parallel; `authorOf` and `safe()` in parallel only when one of the two holds;
 * the author Safe's module reads only when `authorOf` named a usable Safe, and
 * the publication Safe's proof only when the author path answered false. A read
 * failure is never a way in: a throw or a non-boolean answer refuses the path
 * it was asked on, and an `authorOf` or `safe()` that is not a usable address
 * (or is the zero address) refuses its path.
 *
 * `contentId` is normalised as {@link canRead} normalises it; pass `toId` when
 * your host has no ethers.
 */
export const canPreview = async (
  read: GateRead,
  readValue: GateValueRead,
  contentId: string,
  publicationModule: string,
  proof: GateProof,
  digest: string,
  verifyProof: ProofVerifier,
  options: CanReadOptions = {},
): Promise<boolean> => {
  const genesis = (options.toId ?? toBytes32Id)(contentId);

  // The deal question, asked with the reviewer's. Every path needs an
  // agreement or an offer, so neither answer true refuses before any other read
  // is spent. A failed read answers false here: a refusal, not a fall-open.
  const [reviewerAnswer, agreementAnswer, offerAnswer] = await Promise.allSettled([
    read(publicationModule, CAN_REVIEW_ABI, 'canReview', [genesis, proof.signer]),
    read(publicationModule, HAS_AGREEMENT_ABI, 'hasAgreement', [genesis]),
    read(publicationModule, HAS_OFFER_ABI, 'hasOffer', [genesis]),
  ]);

  // A reviewer yes short-circuits the author and owner paths, and the reviewer's
  // own proof is the admission. The contract's condition already requires an
  // agreement or an offer, so the two reads alongside it must not undo it.
  if (reviewerAnswer.status === 'fulfilled' && (reviewerAnswer.value as unknown) === true) {
    return answeredTrue(() => verifyProof(proof, digest));
  }

  const held =
    (agreementAnswer.status === 'fulfilled' && (agreementAnswer.value as unknown) === true) ||
    (offerAnswer.status === 'fulfilled' && (offerAnswer.value as unknown) === true);
  if (!held) return false;

  // The author and owner paths, asked together: `authorOf` is the publication's
  // recorded author of the genesis, `safe()` is the publication Safe.
  const [authorAnswer, safeAnswer] = await Promise.allSettled([
    readValue(publicationModule, AUTHOR_OF_ABI, 'authorOf', [genesis]),
    readValue(publicationModule, SAFE_ABI, 'safe', []),
  ]);

  // The author path. `authorOf` names the publication's recorded author, not the
  // writer of an append; a missing, malformed or zeroed answer refuses this path
  // only, because the owner path below may still admit. `authorVerdict` is
  // `canAuthor` over the id already normalised, so the id is not hashed twice,
  // and it asks the drafts log to name the same Safe and verifies the proof.
  const authorSafe = authorAnswer.status === 'fulfilled' ? authorAnswer.value : undefined;
  if (typeof authorSafe === 'string' && ADDRESS.test(authorSafe) && !ZERO_ADDRESS.test(authorSafe)) {
    const isAuthor = await answeredTrue(
      async () =>
        (
          await authorVerdict(
            read,
            readValue,
            genesis,
            authorSafe,
            proof,
            digest,
            verifyProof,
          )
        ).ok,
    );
    if (isAuthor) return true;
  }

  // The owner path, reached only when the author path did not admit. It needs a
  // real Safe to ask. A module that answers nothing or whose read failed, a
  // non-address, or the zero address cannot make its answer the publication's.
  const publicationSafe = safeAnswer.status === 'fulfilled' ? safeAnswer.value : undefined;
  if (typeof publicationSafe !== 'string' || !ADDRESS.test(publicationSafe)) return false;
  if (ZERO_ADDRESS.test(publicationSafe)) return false;

  return provesIdentity(proof, publicationSafe, digest, verifyProof);
};

export * from './modules';

/**
 * May this proof reset the publication's tree?
 *
 * A reset is STRICTER than a publish: only the PUBLICATION Safe itself may nuke
 * the tree — not an author Safe the publication whitelists. The proof's signer
 * must be that Safe and must verify; the Safe's own threshold decides who
 * counts.
 *
 * `read` is kept in the signature so callers bind the same read bundle as the
 * other gates; a reset asks the chain nothing here.
 *
 * Note this is an ADDITION (see docs/specs/gates/SPEC-gates.md): the protocol
 * text requires the publication's owner to be able to reject an author's
 * work — the reversible takedown, since `retract` belongs to the author — and
 * does not say who may rebuild the whole tree.
 */
export const canReset = async (
  _read: GateRead,
  multisig: string,
  proof: GateProof,
  digest: string,
  verifyProof: ProofVerifier,
): Promise<boolean> => provesIdentity(proof, multisig, digest, verifyProof);

/**
 * Is this genesis out of force on this publication?
 *
 * The subtractive side of the tree rules. The published tree is built from the
 * agreements in force, so a page whose genesis is out of force must not be on
 * it, and removing that page is a repair rather than an exercise of authority —
 * which is why it needs no permission. GATES-4 is what makes the repair
 * reachable: an author's page can be out of force while the press still carries
 * it (`has carried`), so the author is asked for a build of a site that no
 * longer holds their manuscript.
 *
 * `genesis` is already bytes32. The caller normalises a content reference with
 * `toBytes32Id`; this gate hashes nothing.
 *
 * True only on a definitive `false` from `hasAgreement`. A read that throws
 * answers false: a transport error must never make a live page look removable.
 *
 * The deployed publication exposes `hasAgreement`, not `hasDeal`, which reverts
 * and would read as in force. The name `isOutOfForce` stays because the press
 * re-exports it under that name.
 */
export const isOutOfForce = async (
  read: GateRead,
  genesis: string,
  publicationModule: string,
): Promise<boolean> => {
  try {
    return (await read(publicationModule, HAS_AGREEMENT_ABI, 'hasAgreement', [genesis])) === false;
  } catch {
    return false;
  }
};
