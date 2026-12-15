# Gates to methods

Every gate is a sequence of contract reads. The diagram groups the methods by the contract that
carries them; the table gives the order each gate asks them in.

```mermaid
flowchart LR
  subgraph gates["gates"]
    gPublish["canPublish"]
    gRead["canRead"]
    gPreview["canPreview"]
    gReview["canReview"]
    gOffered["isOffered"]
    gOutOfForce["isOutOfForce"]
    gAuthor["canAuthor<br/>the press calls it isCallerAuthor"]
    gReset["canReset"]
    gProvenance["verifyProvenance"]
    gPath["verifyPathAvailable"]
    gRevocable["verifyRevocable"]
  end
  subgraph module["S2SPublicationModuleV0_1, one per publication"]
    mPublish["canPublish(author)"]
    mRead["canRead(genesis, reader)"]
    mReview["canReview(genesis, who)"]
    mAgreement["hasAgreement(genesis)"]
    mOffer["hasOffer(genesis)"]
    mAuthorOf["authorOf(genesis)"]
    mSafe["safe()"]
  end
  subgraph drafts["DraftsModuleV1 / V2, one per Safe"]
    dAuthorOf["authorOf(genesis)"]
    dBlocks["blocksOf(genesis)"]
  end
  subgraph safe["Safe"]
    sModules["getModulesPaginated(start, pageSize)"]
    sSupports["supportsInterface(id) on each module"]
    sSig["isValidSignature(digest, signature)"]
  end
  ecrecover(["ecrecover over authDigest()"])

  gPublish --> mPublish
  gRead --> mRead
  gRead --> dAuthorOf
  gRead --> dBlocks
  gRead --> sSig
  gPreview --> mReview
  gPreview --> mAgreement
  gPreview --> mOffer
  gPreview --> mAuthorOf
  gPreview --> mSafe
  gPreview --> dAuthorOf
  gPreview --> sSig
  gReview --> mReview
  gOffered --> mSafe
  gOffered --> mRead
  gOutOfForce --> mAgreement
  gAuthor --> sModules
  gAuthor --> sSupports
  gAuthor --> dAuthorOf
  gAuthor --> dBlocks
  gAuthor --> sSig
  gReset --> sSig
  gProvenance --> ecrecover
  gPath --> mAgreement
  gRevocable --> mAgreement
```

| gate | reads, in order | where |
|---|---|---|
| `canPublish` | module `canPublish(signer)` | `src/shared/src/gates/index.ts:229` |
| `canRead` | module `canRead(genesis, signer)`; on a yes, the author path: Safe `getModulesPaginated`, drafts `supportsInterface`, drafts `authorOf`, drafts `blocksOf`, then Safe `isValidSignature` or `ecrecover`; otherwise the reader's own proof | `:457`, `:470`, `:406-431`, `:231` |
| `canPreview` | module `canReview`, `hasAgreement`, `hasOffer` together; then module `authorOf` and `safe()`, then the author path as `canRead` asks it; otherwise the publication Safe's proof | `:559`, `:575-577`, `:595-596`, `:620-632` |
| `canReview` | module `canReview(genesis, signer)` | `:511` |
| `isOffered` | module `safe()`, module `canRead(genesis, that Safe)` | `src/press/actions/src/libs/gates.ts:198-218` |
| `isOutOfForce` | module `hasAgreement(genesis)`, true only on a literal false | `src/shared/src/gates/index.ts:680` |
| `canAuthor`, as `isCallerAuthor` in the press, and `canAuthorVerdict` where the reads are kept | Safe `getModulesPaginated`, `supportsInterface` on each module, drafts `authorOf`, drafts `blocksOf`, then Safe `isValidSignature` or `ecrecover` | `:406-431`, `src/shared/src/gates/modules.ts:62`, `:149` |
| `canReset` | the publication Safe's own proof, no chain read | `src/shared/src/gates/index.ts:651` |
| `verifyProvenance` | the page's signature, recovered over the page hash; no chain read | `src/press/actions/src/update/verify.ts:143`, `:187` |
| `verifyPathAvailable` | module `hasAgreement(genesis)` on the path's occupant | `src/press/actions/src/update/verify.ts:418`, `:446` |
| `verifyRevocable` | module `hasAgreement(genesis)` on the page being removed | `src/press/actions/src/update/verify.ts:336`, `:313` |

The publication module is `src/publication/contracts/src/S2SPublicationModuleV0_1.sol`
(`canRead` `:386`, `canReview` `:398`, `hasAgreement` `:404`, `hasOffer` `:408`, `authorOf` `:496`,
`canPublish` `:502`, `safe` `:68`). The drafts log is `src/author/contracts/src/DraftsModuleV2.sol`
(`blocksOf` `:357`, `authorOf` `:375`).
