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

## The four gates

The paper opens a manuscript in four places: to its author, to a publication's reviewers, to the
renderer, and to a reader behind monetization. Eight guarantees (GATES-1 to GATES-8) say what must
hold around them; they are not gates.

- the author — `canAuthor`: the Safe's modules, the drafts `authorOf` naming that Safe, the drafts `blocksOf` for the block, the proof verified. `isCallerAuthor` is the same answer as a yes or no; `canAuthorVerdict` keeps the block and the modules with it.
- the reviewers — `canReview`: the module's `canReview` for a bare address, no proof, because the publication admitted the reviewer.
- the reader — `canRead` under an agreement: the module's `canRead`, then `canAuthor`, then the reader's own proof. `canPreview` before one: `canReview`, `hasAgreement` and `hasOffer` together, then the author path from `authorOf`, `safe` and `canAuthor`, then the publication Safe's proof.
- the renderer — `canPublish`: the module's `canPublish` and the author Safe's proof, both required.

`canReset` is this implementation's addition: the publication Safe's proof, no chain read.

## The deal reads

These say what state the deal is in, not who the caller is.

- `hasAgreement(genesis)`, `hasOffer(genesis)` on the module.
- `isOffered` — `safe()`, then `canRead(genesis, that Safe)`.

## The checks the press makes

- `isOutOfForce` — `hasAgreement` false.
- `verifyProvenance` — `ecrecover` over the page hash, no chain read.
- `verifyPathAvailable` — `hasAgreement` of the page already at the path.
- `verifyRevocable` — `hasAgreement` of the page being removed.

The module is `src/publication/contracts/src/S2SPublicationModuleV0_1.sol`, the drafts log
`src/author/contracts/src/DraftsModuleV2.sol`, and the gates `src/shared/src/gates/`.
