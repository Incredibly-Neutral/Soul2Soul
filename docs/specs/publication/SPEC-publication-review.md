# SPEC-publication-review — what a publication can let a reviewer read before deciding

> **Parent:** [SPEC-publication](SPEC-publication.md) — the publication front door.
> **Siblings:** [SPEC-publication-agreements](SPEC-publication-agreements.md) (the state being decided),
> [SPEC-publication-admin-app](SPEC-publication-admin-app.md) (the surface that proposes the decision).
>
> **Type:** component spec, small on purpose. It owns one question: **between "offered" and "decided",
> who may read the work?** Today the answer is the press's preview gate: a listed reviewer, the
> manuscript's author, or the publication Safe itself, may open an offered manuscript. The
> gates themselves, and what makes each of them impossible to weaken, are in
> [SPEC-publication-must-not](SPEC-publication-must-not.md).
>
> **Audited against live code:** 2026-12-14 for the module gate lines and the press gate order
> (2026-11-10 in part, 2026-11-24 for the preview gate). Verified:
> `src/shared/src/gates/index.ts`, `src/press/actions/src/libs/gates.ts`,
> `src/press/actions/src/libs/decrypt.ts`, and the module's `canRead`/`canReview` at
> `src/publication/contracts/src/S2SPublicationModuleV0_1.sol:386-400` (`canReview` at
> `:398-400`). Not re-audited: the `shared/src/cid-view` consumers, which still carry the
> 2026-10-30 reading. The admin app's surface is
> [SPEC-publication-admin-app](SPEC-publication-admin-app.md#key-flows).

---

## Responsibility

Not the decision (agreements) and not the decryption machinery (the press, a sibling:
[SPEC-protocol-actions](../press/SPEC-protocol-actions.md)). This spec owns the **composition** of the read
gate as it applies to a pending offer, and the consequences of that composition for review.

## The gate

Two predicates answer a render's item read — `hasAgreement(genesis)`, and on a preview `canPreview`
when no agreement covers the item. `isOffered(genesis)` answers the preview start gate's question
about the requested id, not the item read, and it is asked before `canPreview` admits an offered id.

**The publish gate.** `hasAgreement(genesis, publicationModule, rpcs)` in
`src/press/actions/src/libs/gates.ts` binds the module's own read to the action's `evmRead`. It asks
only whether an agreement covers the genesis, which is GATES-3: the renderer opens every item the
publication approved. It asks nothing about the signer.

**The reader gate.** `canRead(contentId, publicationModule, proof, digest, verifyProof, rpcs?)` in
`src/press/actions/src/libs/gates.ts` binds `src/shared/src/gates/index.ts` to the action's `evmRead`.
Two questions, in order:

| term | call | means |
|---|---|---|
| 1 | `publicationModule.canRead(genesis, proof.signer)` | the module admits this identity, agreement or offer |
| 2 | `canAuthor` over the proof, then `verifyProof` | the drafts log names the signer and the proof verifies, or the signer proves itself |

Term 2 first resolves the author Safe's modules and asks the drafts log for the genesis. When the
log names `proof.signer` and the proof verifies, the item is that Safe's and is admitted. When the
log names that Safe but the proof does not verify, it is refused: a named author does not fall
through to a generic proof. Otherwise the proof stands alone — a reviewer and the publication Safe
sign for themselves, and term 1 already admitted the identity it named.

**What the module answers.** The module exposes the per-genesis gates: `canRead(bytes32 genesis, address
reader)` and `canReview(bytes32 genesis, address who)`
(`src/publication/contracts/src/S2SPublicationModuleV0_1.sol:386-400`). Both admit an agreement
**or** an offer. `canRead` admits the safe, the genesis author, and any address in
the publication's reviewer set; `canReview` is the narrower one — a reviewer, and offered or agreed.

Neither replaces the other. `canRead(genesis, reader)` trusts the address it is handed: the module
cannot ask whether that reader holds the Safe it names. A caller pairs it with the proof, and the
proof is what makes the address the caller's: a Safe answers ERC-1271 over its own threshold, and a
reviewer's EOA answers by recovery. The composed reader gate does that in term 2, which is why the
composition exists at all.

**What the press runs for a preview.** `canPreview(contentId, publicationModule, proof, digest, verifyProof, rpcs?)` in
`src/press/actions/src/libs/gates.ts` binds the shared `canPreview`. `render/main.ts` asks
`isOffered` on the requested id once, before the fetch: an offered one then asks `canPreview`, and
one it was never offered is admitted only for its own author, through the drafts log and that
Safe's proof; a genesis whose offer has ended is refused. Each item decrypts through `hasAgreement`, which
admits an agreed item for every author, and falls through to `canPreview` for an offer. Three
paths, each behind one condition: `hasAgreement` or `hasOffer` must hold before any author or Safe
read. `canReview` is asked alongside them, and its yes admits alone.

| path | call | means |
|---|---|---|
| reviewer | `publicationModule.canReview(genesis, proof.signer)`, then `verifyProof` | the signer is in the reviewer set and the genesis is offered or agreed; the reviewer's own proof must verify, and a yes is the admission |
| author | `publicationModule.authorOf(genesis)`, then `canAuthor` | the drafts log names the Safe the publication records as the genesis author, and the proof verifies for that Safe; the append block is reported as provenance |
| publication Safe | `publicationModule.safe()`, then `provesIdentity` | read only when the reviewer answer and the author path both refuse: the proof's signer is the publication Safe and verifies |

`canPublish` is not asked, so a pending offer and an identity the publication knows both reach a
preview. Who may preview, and under what condition: a listed reviewer, the manuscript's author, or
the publication Safe itself, and only while the genesis sits under an agreement or an offer. A
reviewer's yes is the contract's own condition, and the reviewer's proof must also verify. On the
author path `authorOf` is the publication's recorded author of the genesis, written by the first
`makeOffer`, not the writer of any append; the drafts log naming that same Safe proves the Safe kept
the genesis, the blob's signed `public.author` proves the writer, and `canAuthor` proves the Safe
signed over its threshold. So an author previews a genesis under an agreement or an offer,
including an offer they made that is still open. A genesis
whose offer was declined or retracted, or that the publication never recorded, is refused to
everyone, the author included, because the render's preview revoke guard would drop the page anyway.
Every read is fail-closed: a throw or a non-`true` answer refuses the question it was asked. The
reviewer question and the agreement-or-offer reads settle together, and a reviewer's yes returns
alone, so a failed `authorOf` costs a listed reviewer nothing; `authorOf` and `safe()` are read only
when one of the two holds, and the publication Safe's proof only when the author path refuses, so a
failed or unusable `safe()` refuses that path alone. The author path's `canAuthor` reads are spent
only when `authorOf` names a usable Safe.

Three things follow, and each is load-bearing:

**The agreement closes the publish path to an offer.** A pending offer has `hasAgreement == false`, so
the publish gate refuses it. That is the composition a publish is meant to have: it builds only from
agreements.

**The reviewer path is the module's own condition.** `canPreview` asks the module's `canReview(genesis, signer)`
first, which answers yes for a listed reviewer while the genesis is offered or agreed. Its second path
is the author's, and its third is the publication Safe the module's own `safe()` getter
names, whose proof must verify, on the same offer-or-agreement condition. A failed read refuses. The reviewer set
is real — `setReviewer`, capped at 20, `onlySafe` — and the admin app's Preview is its surface.

**Term 2 is the reader's gate, not the renderer's.** The `canRead` composition makes the prover the
reader, not the author: a reader of one manuscript must prove the identity the module admitted, not
merely name it. The press's publish
decrypt asks only `hasAgreement`, so who may ask for a build is GATES-4's question, and the render
opens every agreed item for the request. The distinction still matters wherever `canRead` gates a
reader.

## What review looks like today

| step | what actually happens |
|---|---|
| the work is offered | `makeOffer` appends the version; the item is a pending offer |
| the publication learns of it | the app's deals tab lists it from `getOffers` |
| the publication reads it | from the deals row's Preview: one Lit render admitted on the requested id; an encrypted body decrypts through `hasAgreement`, or `canPreview` for an offer. A row is also listed from the cache without a key, so a plaintext item is readable without the press |
| a reviewer reads it | the same Preview. The gate is the module's `canReview` inside `canPreview`, so a listed reviewer reads while the genesis is offered or agreed. No scoped read, no expiry |
| the decision | `admit` or `reject` on the `S2SPublicationModuleV0_1` module, both Safe transactions |

An offer may still be uploaded in the clear, and the app lists it without a key; that is a choice on
the authoring side, not a limit of the press. An encrypted offer is no longer an object nobody can
open: it opens to the author who wrote it, to the reviewers the publication lists and to the
publication Safe itself.

**Review is now a right the module grants, and authorship is a right the module records.** The access
control on a pending offer is the module's answer: a listed reviewer, the manuscript's author and the
publication Safe itself prove it while the offer or agreement holds, and nobody else does. The author is not
an exception to that condition: `authorOf` records their Safe, but a preview still needs an agreement
or an offer. What is missing is the middle setting — the reviewer's read is unscoped and leaves no
trace.

## What a reviewer can see of an encrypted item

When the gate refuses, an encrypted item is still not opaque. The signed **public envelope** is in
the clear: `title` is body content (secret) but `attributes`, `tags`, `postType`, `locale`, `position`,
and `plaintextHash` are in the digested public part; authorship is the chain record. A review surface
could therefore show *who* offered *what kind of* thing *when*, and verify the signature, without
the gate opening the body. The app shows that envelope on the row and leaves it there.

## Unknowns this spec does not settle

Recorded here, decided elsewhere (an RFC, not a spec — per `docs/conventions.md`):

1. Whether a reviewer read should be **scoped** (this genesis, until this time) or unconditional for
   the publication's holders. The reviewer and owner paths are the latter: they ask the module each
   time, and the module answers while an agreement or an offer holds.
2. Whether a declined work becomes a **record** (`declined, by, at`) or stays an absence. Today decline
   removes the offer, leaves the log, leaves the bytes, and tells nobody.
3. Whether the author is **notified** of a decision, and through what — there is no event subscription,
   no webhook, no inbox anywhere in the system.

## Invariants this component preserves

- **A read never changes state.** The press's authorisation is an off-chain message
  (`extractSignerAddress` over `'lit actions auth'`); it costs nothing and writes nothing.
- **`canRead` and `canPreview` are fail-closed.** A read returning false refuses the question it
  answers; an RPC failure throws in `canRead` and answers false in `canPreview`, so neither defaults
  to allow.
- **A preview asks the agreement question and the reviewer first, then the author's own question, and the
  publication Safe's ownership last.** `canPreview` asks `canReview`, `hasAgreement` and `hasOffer`
  together, refuses before any further read when neither the agreement nor the offer holds, then asks
  `authorOf` and `safe()` together. It asks `canAuthor` when `authorOf` names a usable Safe, and asks
  ownership of the publication Safe only when the author path refuses. Every path needs an agreement
  or an offer: `authorOf` records the author's Safe, but a genesis under neither is refused to its
  author too.

## Safe-to-change vs do-not-touch

- 🟢 show the public envelope of an unreadable offer in the app (additive, no gate change).
- 🟢 add a `declined` record as a new genesis-keyed structure.
- 🔴 weaken term 3 without replacing it (decryption of offers is a gated act by construction);
  🔴 let a publication Safe decrypt an item it has never dealt with — that would make the offer set a
  read capability and turns every offer into a publication-visible draft.

## Test seams

- Gate truth table over {agreement, offer, unknown} × {listed reviewer, publication owner, the author,
  neither} × {hasAgreement, hasOffer}: an offer answers true for the reviewer, the owner and the
  author, and false for a signer the module lists nowhere and who wrote nothing. The unknown-genesis
  row is false on every path.
- An encrypted offer rendered through the press: a publish fails at the gate — term 1 or term 3 — and a
  preview renders it. The pair distinguishes "not allowed" from "broken".
- `canReview` against an offer: the module answers true for a listed reviewer, `canPreview` carries
  that answer, and no further read follows it.
- A failed `canReview`, `hasAgreement` or `hasOffer` read in a preview refuses only the question it was
  asked: a `canReview` yes still admits, and either agreement answer true still reaches the author and
  owner paths.
- An unencrypted offer: assert the app shows a title and no proof verification occurs on that path.
