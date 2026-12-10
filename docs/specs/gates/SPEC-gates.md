# GATES — who may decrypt, and who may ask for a build

Read against: `~/code/polyphony/whitepaper/gates.md` (2026-10-29).

No branch: the gates are small enough to read at `src/shared/src/gates`.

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

Note (this implementation): ownership is one primitive, `isOwnerAt`, in `src/shared/src/gates`:
it takes the author Safe, the signer and an optional block, and asks the Safe's owner-history module
at a block above 0, the Safe's live `isOwner` otherwise. `canPublish` and `canReset` ask the live
question, because a write is being admitted now. The author's own read is `canAuthor`, which takes the
author Safe, resolves its drafts log and owner-history module from the Safe's own enabled-module
list, requires the drafts log to name that Safe for the genesis, and answers ownership. `canAuthor`
is the author-side half of `canRead`: `canRead` asks the publication to admit the reader, then
admits on either `canAuthor` or live ownership of the reader Safe it named, since the publication
Safe and a reviewer Safe are holders, not authors, and a holder may ask for a build of manuscripts
they do not own (GATES-4). `canAuthor` asks only the ownership question, since a draft was never
offered and no agreement is involved.

The preview gate is `canPreview`, beside `canRead` and `canReview`. Every path requires the genesis
to sit under an agreement or an offer: `hasAgreement` and `hasOffer` are read first, and when neither
is true the preview is refused before any author or Safe read. It then admits three identities, in
this order. A listed reviewer, by the contract's `canReview(genesis, who)`, which already requires an
agreement or an offer; a reviewer's yes is the admission on its own. The manuscript's author. The
publication module's `authorOf(genesis)` is the publication's recorded author of the genesis, written
by the first `makeOffer`, not the writer of any append; the author Safe's drafts log must then name
that same Safe, which is what proves the writer, and `canAuthor` admits the signer as an owner at the
append block. An owner of the publication Safe, taken from the module's own `safe()` getter and asked
live through `isOwner`, under the same agreement-or-offer condition. The author path is reached
before the owner path, and an `authorOf` that answers nothing usable, or a drafts log that names
another Safe, refuses the author path alone. No failed read admits: a throw or a non-`true` answer
refuses the question it was asked, and a `safe()` that fails or is not a usable address refuses the
owner path alone, since a listed reviewer's yes stands without it.

What that admits: a preview lasts exactly as long as the deal it rests on. An author previews a
genesis that is under an agreement or an offer, including the offer they made that is still open. A
genesis whose offer was declined or retracted, or that the publication never recorded, is refused to
everyone, the author included, and the render's preview revoke guard would drop the page anyway. A
publication's owner or a listed reviewer reads a manuscript between the offer and the agreement. A
publish decrypts through `hasAgreement` (GATES-3), not `canRead`.

`canAuthor` answers at the append block. Where the drafts log's `blocksOf(genesis)` gives a finite
block above 0, the owner history answers `isOwnerAt` there: a key rotated out still reads what it
wrote, and a key added afterwards does not read what it did not. Where the log gives 0 — a version
older than the block field, or one carried in by `absorb()` — or no usable block list, there is no
height to judge at, and the gate answers with the Safe's live owner set, read inside the gate: a
missing height must not deny access. That is the only path on which the present tense answers, and
its answer moves with every rotation. `canAuthorVerdict` returns that answer with what it read: the
block it judged at, which set answered (`append-block` or `live`), the modules, and the entry author.
A Safe whose modules cannot be resolved is a refusal, not a live answer: without the drafts log there
is no `authorOf` and no height. The owner-history module is the other half of that refusal, but it
bites only where a block does: a Safe that runs none is refused at a positive append block, with the
missing module named, because nothing there says who owned the Safe then, while the missing-height
path still answers live, since the live owner set needs no history at all. The append block also
bounds the answer, since history starts at the Safe's era 0 and a rotation the guard missed stretches
the tenure it should have ended.

The drafts decrypt path calls `canAuthorVerdict` rather than composing the reads, so nothing is
resolved twice in one execution. On the append-block path it reads the entry at the block the verdict
names, from the drafts module the verdict carries, so the ciphertext it opens and the owner set it
was judged under are one version. On the live path there is no height to pin to and the entry is read
at the head, the same present the answer was given in. It then requires the blob's own signed
`public.author` to equal the Safe: `append` is `onlySafe`, so anyone may log another author's genesis
and ciphertext CID in their own module, and only the blob's signed author refuses that.

## GATES-2 — reviewers, until the offer ends

The reviewers of a publication MUST be able to decrypt a manuscript offered to it, until the
publication declines it or the author withdraws it, and MUST be refused any new decryption after
that.

Note: what was decrypted before the end stays decrypted. The gate governs future decryption, not
memory.

Note (this implementation): that window is what the preview gate opens, to a listed reviewer through
the contract's `canReview` and to an owner of the publication Safe through its live owner set. Both
readings end when the offer or the agreement does. The manuscript's author is admitted on the same
condition, not outside it: `canPreview` requires an agreement or an offer for every path, so a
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
a withdrawn manuscript still removable by its author. The requirement as stated is an obligation to
serve these callers; it does not by itself exclude others, which is a prose claim in the paper
rather than a numbered one. A request MUST NOT be able to put anything on the site: the renderer
builds only from the agreements in force.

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
the author Safe and asks `isOwnerAt` of the signer with no block. A publication holder asks for the
ADD under the publication Safe, which is itself a `canPublish` address; the page's content author
remains the agreement's author. Refreshing a page, meaning the
destination path already carries that genesis, is ungated. Removing a path is ungated and allowed
only while the page's genesis is out of force, read through the shared `isOutOfForce`. A reset keeps
`canReset` and is unchanged.

The tree is the render of the agreements in force; anything on it that is not that render is drift.
Drift is repaired by the press, not authorised by a caller, so the repair carries no gate.
GATES-4's "has carried" is why an author's own page can be out of force while the press still
carries it, and nothing but a rebuild takes it off.

The effect on a de-listed author: one request completes the takedown, their own page removed and
every page listing it refreshed. A render admits its caller once, after the publication's modules
resolve and before any page's body is fetched: a publish asks `canPublish` first, and only when
that is false admits the revocation path, which needs `isOutOfForce(genesis)` and an `ok`
`canAuthorVerdict` for the genesis author whose page the site has carried (GATES-4). A caller
admitted by neither is refused before the render. Refreshes are unmetered, so a refresh stays open
to the callers GATES-4 admits, and the output is unchanged because the render is a function of the
ledger.

A preview admits its caller against the trigger, the content id the caller asked to render
(`triggeredContentIds[0]`, falling back to the body id). It asks `dealInForce(trigger)` first. A
genesis the publication does not hold has nothing recorded to gate, so the render is admitted. The
reachable case is content the publication once held and no longer does (retracted or rejected): the
run removes the page and re-renders its destinations. A preview of a note the publication has never
seen does not reach the render, because prep cannot fetch a version. A held genesis, under an
agreement or an open offer, needs `canPreview`.

Each collection item then faces its own genesis at the decrypt. An agreement admits it for every
caller, because an agreed manuscript is public and lists for everyone (GATES-3). Only a genesis
under an open offer needs the caller's own `canPreview` right (GATES-2). An author therefore sees
every agreed item in a collection but never another author's offer, and a listed reviewer opens
the offer. `dealInForce` is the start gate's question only; it is not the item gate.

## Not yet established

- **GATES-5's mechanism.** Whether a manuscript's gates are fixed by the access conditions sealed
  into its ciphertext at encryption, or by the version of the action code at build time, is not
  settled here. The distinction decides what happens when governance publishes new gate code: if
  the conditions are sealed, old manuscripts keep their old gates and the two mechanisms are
  independent; if the code decides, every manuscript's gates move with the code. GATES-5 says gates
  do not move — the implementation has to say which of the two it means.
