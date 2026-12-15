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

- `canPublish` — the module's `canPublish`.
- `canAuthor` — the Safe's modules, the drafts `authorOf` naming that Safe, the drafts `blocksOf` for the block, the proof verified. `isCallerAuthor` is the same answer as a yes or no; `canAuthorVerdict` keeps the block and the modules with it.
- `canRead` — the module's `canRead`, then `canAuthor`, then the reader's own proof.
- `canReview` — the module's `canReview`, then the reviewer's own proof.
- `canPreview` — `canReview`, `hasAgreement` and `hasOffer` together, then the author path from `authorOf`, `safe` and `canAuthor`, then the publication Safe's proof.
- `isOffered` — `safe()`, then `canRead(genesis, that Safe)`.
- `isOutOfForce` — `hasAgreement` false.
- `canReset` — the publication Safe's proof, no chain read.
- `verifyProvenance` — `ecrecover` over the page hash, no chain read.
- `verifyPathAvailable` — `hasAgreement` of the page already at the path.
- `verifyRevocable` — `hasAgreement` of the page being removed.

The module is `src/publication/contracts/src/S2SPublicationModuleV0_1.sol`, the drafts log
`src/author/contracts/src/DraftsModuleV2.sol`, and the gates `src/shared/src/gates/`.
