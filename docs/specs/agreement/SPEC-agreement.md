# AGREEMENT — a manuscript, two parties, and terms neither can rewrite

Read against: `~/code/polyphony/whitepaper/agreement.md` (2026-10-29).

Branch: [publication/SPEC-publication-agreements](../publication/SPEC-publication-agreements.md) — the contract as built (`S2SPublicationModuleV0_2`), offer/agreement/retract, the version log.

An agreement is the whole of what makes a manuscript published. It names one manuscript, it records
an author and a publication, it carries the publication's permission and the division of any revenue,
and it is the only thing the press consults before decrypting for a publication. There is no list of
what a publication carries: the set of agreements in force *is* the site's content.

Agreements are also the protocol's memory. What a publication carried and who wrote it has to
outlive the agreement, because an author's hold on a work cannot be undone by a site rebuilding
without it.

## AGREEMENT-1 — one manuscript, and the latest version the publication approved

An agreement MUST cover exactly one manuscript. It MUST point at the latest version of that
manuscript that the publication has approved, and MUST never point at a version it has not.

Note: approval is per version, not per manuscript. An agreement that lets a new version of a
manuscript be carried without the publication approving it is not this invariant with a shortcut;
it is a different rule.

## AGREEMENT-2 — author, permission, and division, on the record

An agreement MUST record which author it is with, the publication's permission to publish, and how
any revenue from it divides. All three MUST be readable by anyone.

## AGREEMENT-3 — both parties' consent

An agreement MUST require the consent of both parties: the author's, by offering the manuscript, and
the publication's, either for that manuscript or in advance by trusting the author. Withdrawing
trust MUST NOT affect agreements already made.

## AGREEMENT-4 — either party can end it, alone and at once

Either party MUST be able to end an agreement without the other's consent, and the ending MUST take
effect from the moment it is recorded on the ledger.

## AGREEMENT-5 — the only ground for decryption for a publication

The agreement MUST be the only thing that lets the press decrypt a manuscript for a publication.

## AGREEMENT-6 — on the ledger, and still there when it ends

An agreement MUST sit on the ledger, where neither party can rewrite it. When it ends it MUST stay
there, marked as ended.

Note: "marked as ended" is a state a reader can read, not an event a reader must reconstruct from a
log. An ended agreement that is indistinguishable from one that never existed fails this,
whatever history is still queryable.

## AGREEMENT-7 — an ending holds

An agreement that has ended MUST stay ended. No change to how agreements are entered or ended,
including one made through the protocol's governance, MAY make a manuscript usable again under it.

---

# This implementation

Read against `src/publication/contracts/src/S2SPublicationModuleV0_2.sol`,
`src/shared/src/gates`, `src/press/actions/src/render/main.ts`,
`src/press/actions/src/update/verify.ts`.

## Readings

- **An agreement is not an object.** The module keeps a boolean per manuscript: `_isAgreement[genesis]`.
  The author is `genesisAuthor[genesis]`, set by the first version ever appended; the versions are an
  append-only log under the same genesis; the permission is the boolean. No struct represents the
  agreement: `Version` is the log's record and `Entry` a read view of the latest version and the
  author. The two lists are the only enumerators of agreements and offers. An agreement ended by
  `retract` leaves a third thing the module knows: `_ended[genesis]`, read by `hasEnded`.
- **Offering and accepting are one call each.** `makeOffer(genesis, objectId, cid)` appends a version,
  records its `objectId`, and then decides: the publication's own safe, or a trusted author, strikes
  the agreement immediately; anyone else leaves the manuscript as an offer. `admit(genesis)` turns an
  offer into an agreement, and there is no alias for it in this build. `getLatestObjectId(genesis)`
  reads the latest version's recorded id only; there is no per-index getter.
- **Two verbs remove an agreement, and only `retract` marks the end.** `reject(genesis)` is the
  publication's verb: `onlySafe`. On an agreement it removes the agreement and returns the work to
  the offers, so `hasAgreement` answers false and the Safe can admit it again; on an offer it
  declines the offer. It never sets `_ended`. `retract(genesis)` is the genesis author's verb: on an
  agreement it sets `_ended[genesis]`, tombstones the latest version and drops the agreement, and
  nothing re-opens it, because a later `makeOffer` or `admit` reverts `Ended()`.
  Withdrawing a bare offer writes no flag, so that offer can be made again.
- **AGREEMENT-5 is the live one, through `hasAgreement` or `canPreview`.** A publish decrypts by the
  module's `hasAgreement(genesis)`, read through the press's adapter: that is GATES-3, the renderer
  opening every item the publication approved. A preview admits its caller once against the trigger:
  a genesis the publication was offered asks `isOffered` and then `canPreview`, one it was never offered falls to `isCallerAuthor` for its own author,
  which, while an agreement or an offer holds, admits the module's `canReview`, the publication
  Safe, or the manuscript's author, named by the publication's `authorOf` and proved by the drafts
  log and `canAuthor`. Each item then decrypts through `hasAgreement` for everyone, or
  `canPreview` for an offer. The update action's revoke guard reads the same bare boolean through
  `isOutOfForce`, and its overwrite guard reads it directly.
- **Rule changes are upgrades.** The module sits behind a proxy; the publication's safe must start
  the upgrade and the target must be in the factory's approved set for the publication kind. The entry
  and ending rules therefore change through the protocol's procedure and never through the
  publication's own, which is what the paper requires of them.

## Additions

- **The publication may author.** When the safe writes a genesis's first version, it is that
  manuscript's genesis author, so a publication can publish under its own name without a separate
  author account. The protocol has no such role; it is a convenience of sharing one key.
- **A manuscript's identity is its first version.** `genesis` is fixed at the first append and every
  later version carries the same identity, which is what lets an agreement survive revisions at all.
  Stated here because the paper leaves the identity of a manuscript implicit.

## Gaps without a proposal

- **AGREEMENT-1 — approval is per version, and an untrusted revision suspends.** Only the genesis
  author may append a later version. `makeOffer` then re-evaluates trust on that author: a revision
  keeps the agreement when the author is the Safe or on the author list, and otherwise removes it
  and re-enters the offer set with `AgreementSuspended`, so the new version is not carried until the
  Safe admits it. A trusted author's revision going straight out is the paper's own rule
  (PUBLICATION-10); the untrusted case waits.
- **AGREEMENT-2 — no division exists.** There is no revenue field anywhere in the module, so an
  agreement records two of its three required facts. The proposal on the author side
  (`../../rfc/RFC-002-payee-wallet.md`) covers only where an author is paid; nothing addresses the split.
- **AGREEMENT-6 — a rejection is not marked ended.** `reject` removes the genesis from the agreement
  set and returns it to the offers, so `hasAgreement` answers false, but it never writes `_ended`;
  `hasEnded` answers false for a work the publication ended this way. `retract` writes the flag, so
  "marked as ended" holds for one ending and not the other.
