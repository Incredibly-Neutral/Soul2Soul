# GATES — who may decrypt, and who may ask for a build

Read against: `~/code/polyphony/whitepaper/gates.md` (2026-10-29).

No branch: the gates are small enough to read at `src/shared/src/gates`.
Pictures: [publish](../../prototype/diagrams/press-publish.md) and [preview](../../prototype/diagrams/press-preview.md)
— each gate where it runs; [gates to methods](../../diagrams/press-gate-map.md) — the contract calls
behind each gate.

A gate is a condition fixed in advance. What it reads from the ledger may change — whether an
agreement is in force, who is a holder — but the gate itself may not. It is checked at the moment
someone asks, before anything is decrypted, and it decides only whether a decryption happens,
never what is done with the plaintext afterwards.

A manuscript is opened in four places: to the author (GATES-1), to a publication's reviewers
(GATES-2), to the renderer (GATES-3), and to readers behind monetization (GATES-7, GATES-8). The
renderer's own right to run is settled separately, by who may ask it (GATES-4). GATES-5 and
GATES-6 are constraints on all of them: gates do not move, and ledger state is read at ask time.

---

## GATES-1 — the author, unconditionally

The author MUST be able to decrypt their own manuscript at any time. No agreement, whitelist or
gate result MAY be required for it.

Note (this implementation): a caller proves its identity by a signature, not by an owner lookup.
Every gate that proves a caller takes a `GateProof` — `{ signer, signature, scheme?, chainId }` —
the digest that was signed, and the host's `ProofVerifier`. `canReview` answers a membership
question for a bare address and leaves the proof to its caller. The verifier answers "did this
identity sign this digest?": for a Safe (`scheme: 'erc1271'`) it asks the Safe's own
`isValidSignature`, so the Safe's threshold is the ownership rule; for an EOA it recovers the
signer and compares. A proof whose `signer` is not the identity the gate wanted is refused before
the verifier is called. The gates in `src/shared/src/gates` never read a key and never ask who owns
a Safe.

The author's own read is `canAuthor`, which takes the author, resolves its drafts log from the
Safe's own enabled-module list, requires the drafts log to name that Safe for the genesis, and
requires the proof to verify over the digest.
`canAuthor` is the author-side half of `canRead`: `canRead` asks the publication's own
`canRead(genesis, proof.signer)`, then admits the proof when the drafts log names the signer and the
proof verifies; a genesis the log names for that Safe but a proof that does not verify is a refusal,
not a fall through to a generic proof. Every other admitted identity — an author that is not a Safe,
the publication, and a reviewer — signs for itself, and the publication already admitted it.
`canPublish` requires the proof's signer to be the author Safe and the proof to verify, because a
write is being admitted now; `canReset` requires the publication the same way. A holder may
ask for a build of manuscripts they do not own (GATES-4).

The preview gate is `canPreview`, beside `canRead` and `canReview`. Every path requires
the genesis to sit under an agreement or an offer: `hasAgreement` and `hasOffer` are read with the
reviewer question. A reviewer's yes returns first, on the contract's own agreement-or-offer
condition; when neither deal answer is true, the author and publication-Safe paths are refused
before any author or Safe read. It then admits three identities, in this order. A listed reviewer,
by the contract's `canReview(genesis, who)`, which already requires an agreement or an offer; a
reviewer's yes settles that path, and the reviewer's proof must verify. The manuscript's author.
The publication module's `authorOf(genesis)` is the publication's recorded author of the genesis,
written by the first `makeOffer`, not the writer of any append; the author's drafts log must
then name that same Safe, which is what proves the writer, and the proof must verify for that Safe.
The publication Safe itself, taken from the module's own `safe()` getter, must be the proof's
signer and the proof must verify, under the same agreement-or-offer condition. The author path is
reached before the publication-Safe path, and an `authorOf` that answers nothing usable, or a
drafts log that names another Safe, refuses the author path alone. No failed read admits: a throw
or a non-`true` answer refuses the question it was asked, and a `safe()` that fails or is not a
usable address refuses the publication-Safe path alone, since a listed reviewer's yes stands
without it.

What that admits: a preview lasts exactly as long as the deal it rests on. An author previews a
genesis that is under an agreement or an offer, including the offer they made that is still open. A
genesis whose offer was declined or retracted, or that the publication never recorded, is refused to
everyone, the author included, and the render's preview revoke guard would drop the page anyway. A
listed reviewer of the publication, or the publication, reads a manuscript between the offer
and the agreement. A publish decrypts through `hasAgreement` (GATES-3), not `canRead`.

`canAuthorVerdict` returns the answer with what it read: the modules, the entry author and the
append block. The block is provenance only. It is reported wherever the drafts log's
`blocksOf(genesis)` answered a usable list, including on a refusal that got that far; it is absent
when the list was unreadable. The proof is verified against the Safe's current threshold, never
against an owner set at that block. The Safe's current owners therefore read what an earlier key
wrote, because the Safe is still the same Safe; a key rotated out no longer signs for it. A version
the log records with no block — older than the block field, or carried in by `absorb()` — opens on
the same proof as any other. A Safe whose modules cannot be resolved is a refusal: without the
drafts log there is no `authorOf`.

The drafts decrypt path calls `canAuthorVerdict` rather than composing the reads, so nothing is
resolved twice in one execution. It reads the entry at the block the verdict reports when that block
is above 0, from the drafts module the verdict carries, and at the head when the log recorded no
usable block. The pin keeps the entry and the verdict on one version; it is not an ownership
judgment. It then requires the blob's own signed `public.author` to equal the Safe: `append` is
`onlySafe`, so anyone may log another author's genesis and ciphertext CID in their own module, and
only the blob's signed author refuses that.

## GATES-2 — reviewers, until the offer ends

The reviewers of a publication MUST be able to decrypt a manuscript offered to it, until the
publication declines it or the author withdraws it, and MUST be refused any new decryption after
that.

Note: what was decrypted before the end stays decrypted. The gate governs future decryption, not
memory.

Note (this implementation): that window is what the preview gate opens, to a listed reviewer through
the contract's `canReview` and to the publication itself, each with a proof that must verify.
Both readings end when the offer or the agreement does. The manuscript's author is admitted on the
same condition, not outside it: `canPreview` requires an agreement or an offer for every path, so a
genesis the publication declined is refused to its author too. GATES-1's unconditional read is the
separate draft path, which asks `canAuthor` alone.

## GATES-3 — the renderer, under an agreement, on the approved version

The renderer MUST be able to decrypt a manuscript only while an agreement covering it is in force,
and only for the version the publication approved.

Note: a revision does not extend an approval (AUTHOR-4), so a newer version is unreadable to the
renderer until a new agreement names it.

## GATES-4 — who may ask for a build

The renderer MUST build and publish a site when asked by: the author of a manuscript the site
carries **or has carried**; a holder of the publication; or someone the holders have authorised.

Note: three callers, and the first survives the end of the agreement — "has carried" is what makes
a withdrawn manuscript still removable by its author. The author is the publication's recorded
`genesisAuthor` (`authorOf(genesis)`), set by the first append and unchanged by `retract`. The
requirement as stated is an obligation to serve these callers; it does not by itself exclude
others, which is a prose claim in the paper rather than a numbered one. A request MUST NOT be able
to put anything on the site: the renderer builds only from the agreements in force.

## GATES-5 — gates do not move

A manuscript's gates MUST be immutable once it is encrypted. No party MAY change them. Only the
implementation's governance, by publishing new code, MAY alter what the gates are.

## GATES-6 — the ledger is read when asked

Every gate MUST be checked against the ledger at the moment it is asked, so that an ending or a
withdrawal counts from the moment it is recorded.

## GATES-7 — the reader gate releases text, nothing else

When an agreement includes monetization, the manuscript's text MUST be released only once the
agreed check passes on the ledger. The check answers yes or no and MUST NOT hold the money.

## GATES-8 — the reader-gate terms last as long as the agreement

Whether, and for how long, a manuscript sits behind the reader gate MUST stay unchanged for the
life of the agreement. Changing it MUST require a new agreement.

---

# This implementation

## Additions

Things this implementation does that the protocol does not require. Recorded here; deliberately
absent from the public docs.

- **Publication-owned tree reset.** A holder of the publication, and only a holder, may clear the
  entire site — a rebuild from an empty rather than from the agreements in force. The protocol
  grants no such power: its only removal is an author withdrawing their own work, and GATES-4
  forbids a request from putting anything on the site, not from emptying it. This is a property
  right over the publication's own site, not a protocol guarantee, and it should never be
  presented as one. It also means "a publication cannot keep showing the old site" is a matter of
  what the press will build, not of what a holder can do.

## The update gate, page by page

The update action is gated per page rather than per request. Adding a page, meaning writing a
genesis to a destination path that does not already carry it, requires `canPublish`, which admits
the author Safe and requires the proof's signer to be that Safe and the proof to verify. A preview
writes only a temporary tree and asks no publish gate; a reset is gated by `canReset` and its
rebuilt pages are not asked about again. Refreshing a page, meaning the destination path already
carries that genesis, is ungated. Removing a revoke path on a run that is not a preview is ungated
and allowed only while the page's genesis is out of force, read through the shared `isOutOfForce`.
A preview removes a revoke path without that check. A `replacedBy` removal is checked against the
incoming job set in either case.

The tree is the render of the agreements in force; anything on it that is not that render is drift.
Drift is repaired by the press, not authorised by a caller, so the repair carries no gate.
GATES-4's "has carried" is why an author's own page can be out of force while the press still
carries it, and nothing but a rebuild takes it off.

The effect on a de-listed author: one request completes the takedown, their own page removed and
every page listing it refreshed. A render admits its caller once, after the publication's modules
resolve and before any page's body is fetched: a publish asks `canPublish` first, and only when
that is false admits the author path, which judges the requested id, `renderedContentIds[0]`
falling back to the body id, reads the publication module's `authorOf(genesis)` on that id, and
admits the caller when it names the proof's signer and the proof verifies (GATES-4). The author
path needs no `isOutOfForce`, reads no drafts log, and resolves no Safe modules. An init job is
admitted by `canPublish`; when that is false the same author check is made against
`renderedContentIds[0]`. An init job has no id of its own, so a bare init request has no
`renderedContentIds[0]` and is refused, while `renderedContentIds[0]` = `init` hashes to an id
whose `authorOf` is zero (`authorOf(init) = 0`) and is refused. A caller admitted by neither is
refused before the render. Refreshes are unmetered, so a refresh stays open to the callers
GATES-4 admits, and the output is unchanged because the render is a function of the ledger.

A preview admits its caller against the id it was asked to render, the first of
`renderedContentIds`, falling back to the body id. It asks `isOffered` on that id first. A genesis
the publication has never recorded (`isGenesis` false) is a draft: only its author may open it,
which `isCallerAuthor` decides from the caller's own drafts log and the author's proof. An id the
publication has recorded whose offer has ended by retraction or rejection is refused before the
body is fetched: there is nothing to preview. An offered genesis, under an agreement or an open
offer, needs `canPreview`. A note the publication has never seen reaches the render only as a
direct job, since prep cannot fetch a version.

Each collection item then faces its own genesis at the decrypt. An agreement admits it for every
caller, because an agreed manuscript is public and lists for everyone (GATES-3). Only a genesis
under an open offer needs the caller's own `canPreview` right (GATES-2). An author therefore sees
every agreed item in a collection but never another author's offer, and a listed reviewer opens
the offer. `isOffered` is the start gate's question only; it is not the item gate.

## Not yet established

- **GATES-5's mechanism.** Whether a manuscript's gates are fixed by the access conditions bound
  into its ciphertext at encryption, or by the version of the action code at build time, is not
  settled here. The distinction decides what happens when governance publishes new gate code: if
  the conditions sit in the ciphertext, old manuscripts keep their old gates and the two mechanisms are
  independent; if the code decides, every manuscript's gates move with the code. GATES-5 says gates
  do not move — the implementation has to say which of the two it means.
