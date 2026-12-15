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

## The gates

Five gates and the author question, as [the gates](../prototype/gates.md) describes them:

- `canPublish` — the module's `canPublish`, and the author Safe's proof, both required.
- `canAuthor` — the Safe's modules, the drafts `authorOf` naming that Safe, the drafts `blocksOf` for the block, the proof verified. `isCallerAuthor` is this question answered yes or no; `canAuthorVerdict` keeps the block and the modules with it.
- `canRead` — the module's `canRead`, then `canAuthor` for the author path, then the reader's own proof.
- `canReview` — the module's `canReview` for a bare address, no proof, because a reviewer is admitted by the publication itself.
- `canPreview` — `canReview`, `hasAgreement` and `hasOffer` together, then the author path from `authorOf`, `safe` and `canAuthor`, then the publication Safe's proof.
- `canReset` — the publication Safe's proof, no chain read.

## Checks the press makes

A gate answers who may do what to a manuscript. A check asks about the run: what sits at a path,
what is still enforced, whether a page verifies. Checks feed the gates, since GATES-4's admission is
built from `isOutOfForce` and `isCallerAuthor`, but no check names a right of its own.

- `isOffered` — `safe()`, then `canRead(genesis, that Safe)`, so an agreement or an open offer.
- `isOutOfForce` — `hasAgreement` false.
- `isCallerAuthor` — `canAuthor`, asked for one manuscript by the press, answered yes or no.
- `verifyProvenance` — `ecrecover` over the page hash, no chain read.
- `verifyPathAvailable` — `hasAgreement` of the page already at the path.
- `verifyRevocable` — `hasAgreement` of the page being removed.

The module is `src/publication/contracts/src/S2SPublicationModuleV0_1.sol`, the drafts log
`src/author/contracts/src/DraftsModuleV2.sol`, and the gates `src/shared/src/gates/`.
