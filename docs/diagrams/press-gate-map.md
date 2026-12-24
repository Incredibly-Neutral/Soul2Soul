# Gates and the blocks they are built from

## The blocks

The publication module, one per publication:

- `canPublish(who)`
- `canRead(genesis, who)`
- `canReview(genesis, who)`
- `hasAgreement(genesis)`, `hasOffer(genesis)`
- `authorOf(genesis)`
- `safe()`

The drafts log, one per Safe:

- `authorOf(genesis)`
- `blocksOf(genesis)`

The Safe itself:

- `getModulesPaginated(start, pageSize)`
- `supportsInterface(id)`
- `isValidSignature(digest, signature)`

Off chain:

- `ecrecover` over `authDigest()`

## Identity gates

The paper opens a manuscript in four places: to its author, to a publication's reviewers, to the
renderer, and to a reader behind monetization. Eight guarantees (GATES-1 to GATES-8) say what must
hold around them; they are not gates.

- the author — `canAuthor`: the Safe's modules, the drafts `authorOf` naming that Safe, the drafts `blocksOf` for the block, the proof verified. `isCallerAuthor` is the same answer as a yes or no; `canAuthorVerdict` keeps the block and the modules with it.
- the reviewers — `canReview`: the module's `canReview` for a bare address, no proof, because the publication admitted the reviewer.
- the reader — `canRead` under an agreement: the module's `canRead`, then `canAuthor`, then the reader's own proof. `canPreview` before one: `canReview`, `hasAgreement` and `hasOffer` together, then the author path from `authorOf`, `safe` and `canAuthor`, then the publication Safe's proof.
- the renderer — `canPublish` and `canPublicationAuthor`: `canPublish` requires the module's `canPublish` and the author Safe's proof; `canPublicationAuthor` reads the publication's `authorOf(genesis)` naming the proof signer and verifies the proof, with no drafts log and no `isOutOfForce`. A publish render admits by either; an init job uses `canPublish`, and when that is false checks `canPublicationAuthor` on `renderedContentIds[0]`. An init job has no id of its own, so a bare init request has no `renderedContentIds[0]` and is refused, while `renderedContentIds[0]` = `init` hashes to an id whose `authorOf` is zero (`authorOf(init) = 0`) and is refused.

`canReset` is this implementation's addition: the publication Safe's proof, no chain read.

## Status gates

These ask what state a manuscript is in, not who the caller is.

- `hasAgreement(genesis)`, `hasOffer(genesis)` on the module.
- `isOffered` — `safe()`, then `canRead(genesis, that Safe)`, so an agreement or an open offer.
- `isOutOfForce` — `hasAgreement` false, the same read with the other answer.

## Tree checks

The press's own questions about the site: a filesystem of paths over a Merkle root, which is also
the sitemap. They name no right and admit no caller. A page either verifies or it does not, a path
either is free or it is not.

- `verifyProvenance` — the page's schema signature recovers to the press's PKP over a JCS payload, the HTML body hashes to `encoding.sha256`, and `identifier` is the genesis the job named. No chain read.
- `verifyPathAvailable` — the page already at the path carries no agreement, or belongs to the same genesis.
- `verifyRevocable` — the page being removed carries no agreement, so removing it repairs the site rather than taking a live manuscript down.

The module is `src/publication/contracts/src/S2SPublicationModuleV0_2.sol`, the drafts log
`src/author/contracts/src/DraftsModuleV2.sol`, and the gates `src/shared/src/gates/`.
