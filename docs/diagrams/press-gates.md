# The press at its gates

Two pictures of one pipeline. The first places each press action against the gate or verifier it
calls, and names the argument each one proves. The second adds the ledger those gates read: the
publication module's methods, the drafts log, and the Safe whose signature is the proof. Read with
[gates](../specs/gates/SPEC-gates.md) and [press](../specs/press/SPEC-press.md).

## Part 1 — the actions and the gates

Every action that calls a gate carries a `GateProof`: an identity, a signature over
`authDigest()`, and the chain. The gate hands it to the host's `ProofVerifier`, which answers the
Safe's own `isValidSignature` for an ERC-1271 proof or recovers the signer for an EOA. Render admits
its caller once. A preview asks whether the trigger is held, and if it is, asks `canPreview`, which
asks `canReview`, `hasAgreement` and `hasOffer` together; a reviewer yes admits at once, and neither
agreement nor offer refuses before any author read. A trigger the publication does not hold is
admitted without a gate, because there is nothing recorded to judge: the reachable case is content
it once held and no longer does, which the run removes from the page. A publish asks `canPublish`,
and when that refuses it admits the author only if the trigger's genesis is out of force and
`canAuthorVerdict` names that Safe.
Render then opens each item through `hasAgreement`, or through `canPreview` when the item is an
offer. Update gates each added page with `canPublish`, a reset with `canReset`, a refresh with
nothing, and each destination with `verifyPathAvailable`; every page it writes must pass
`verifyProvenance`, and every withdrawal must pass `verifyRevocable` unless it names a
`replacedBy` genesis in the same job set. A preview asks none of these: it writes no name and
verifies no page, so `canPublish`, `verifyProvenance`, `verifyPathAvailable` and `verifyRevocable`
are all skipped. Prep calls no gate. Encrypt's only boundary is the PKP's
action group. Decrypt asks `canAuthorVerdict`. A preview and a dev run set the same `preview` and
`unsigned` flags. Render-dev is a separate bundle: injected sources, no chain, no key.

```mermaid
flowchart LR
  subgraph actions["press actions"]
    prep["prep<br/>reads the version log, calls no gate"]
    render["render"]
    update["update"]
    maintainCache["maintain-cache"]
    repoint["repoint-archive"]
    decrypt["decrypt"]
    encrypt["encrypt"]
    renderDev["render-dev<br/>injected sources, no chain"]
    mode["build mode<br/>publish, preview, dev"]
  end

  subgraph gates["gates and verifiers"]
    canPublish["canPublish"]
    canPreview["canPreview"]
    canAuthor["canAuthorVerdict"]
    canReset["canReset"]
    dealInForce["dealInForce"]
    isOutOfForce["isOutOfForce"]
    proof["ProofVerifier"]
    provenance["verifyProvenance"]
    pathGate["verifyPathAvailable"]
    revocable["verifyRevocable"]
    group["action group on Lit"]
  end

  subgraph ledger["what is read"]
    mCanPublish[("canPublish(address)")]
    mCanReview[("canReview(genesis, who)")]
    mCanRead[("canRead(genesis, reader)")]
    mHasAgreement[("hasAgreement(genesis)")]
    mHasOffer[("hasOffer(genesis)")]
    mAuthorOf[("authorOf(genesis), publication")]
    mSafe[("safe()")]
    dAuthorOf[("authorOf(genesis), drafts log")]
    dBlocksOf[("blocksOf(genesis)")]
    dGetModules[("getModulesPaginated(start, pageSize)")]
    dSupports[("supportsInterface")]
    dFetch[("fetch(genesis)")]
    mIsValid[("isValidSignature(digest, signature)")]
    pkp["PKP signature"]
  end

  mode --> render
  mode --> update
  render --> unsigned["unsigned page<br/>no PKP signature"]

  render -->|"preview: is the trigger held?"| dealInForce
  render -->|"preview: caller admitted"| canPreview
  render -->|"publish: author Safe may write"| canPublish
  render -->|"publish fallback: trigger out of force"| isOutOfForce
  render -->|"publish fallback: author of carried work"| canAuthor
  render -->|"each encrypted item"| itemGate["per-item decrypt"]
  itemGate --> mHasAgreement
  itemGate --> canPreview
  render -->|"revoke check"| revoke["revoke check"]
  revoke -->|"publish"| mHasAgreement
  revoke -->|"preview"| mSafe
  revoke -->|"preview"| mCanRead
  render -->|"colophon"| pkp

  dealInForce --> mSafe
  dealInForce --> mCanRead
  canPublish --> mCanPublish
  canPublish --> proof
  canPreview --> mCanReview
  canPreview --> mHasAgreement
  canPreview --> mHasOffer
  canPreview --> mAuthorOf
  canPreview --> mSafe
  canPreview --> dAuthorOf
  canPreview --> dBlocksOf
  canPreview --> dGetModules
  canPreview --> dSupports
  canPreview --> proof
  canAuthor --> dAuthorOf
  canAuthor --> dBlocksOf
  canAuthor --> dGetModules
  canAuthor --> dSupports
  canAuthor --> proof
  isOutOfForce --> mHasAgreement
  canReset --> proof
  proof --> mIsValid

  update -->|"each added page"| canPublish
  update -->|"same genesis already at the path"| refresh["refresh: no gate"]
  update -->|"reset only"| canReset
  update -->|"each page"| provenance
  provenance --> pkp
  update -->|"each destination"| pathGate
  pathGate --> mHasAgreement
  update -->|"withdrawal with no replacedBy"| revocable
  revocable --> isOutOfForce
  update -->|"removal naming a replacedBy genesis in the job set"| noVerify["no chain read"]
  update --> previewWrite["preview: no gate, no verification, no name write"]

  maintainCache -->|"unless preview"| canPublish
  repoint -->|"unless preview"| canReset
  decrypt --> canAuthor
  decrypt -->|"entry at the judged block"| dFetch
  encrypt --> group
```

| edge | code path |
|---|---|
| mode → render | `src/shared/src/rendering/sequence.ts:74`, `:80`, `:186-187` |
| mode → update | `src/shared/src/rendering/sequence.ts:593-599`, `:579`, `src/press/actions/src/update/main.ts:1044` |
| render → unsigned page | `src/press/actions/src/render/main.ts:680` |
| render → dealInForce | `src/press/actions/src/render/main.ts:303` |
| dealInForce → safe() | `src/press/actions/src/libs/gates.ts:201` |
| dealInForce → canRead | `src/press/actions/src/libs/gates.ts:203` |
| render → canPreview | `src/press/actions/src/render/main.ts:306` |
| render → canPublish | `src/press/actions/src/render/main.ts:308` |
| render → isOutOfForce | `src/press/actions/src/render/main.ts:317` |
| render → canAuthorVerdict | `src/press/actions/src/render/main.ts:325` |
| render → per-item decrypt | `src/press/actions/src/libs/decrypt.ts:70`, `:108`, `:118` |
| per-item decrypt → hasAgreement | `src/press/actions/src/libs/decrypt.ts:70` |
| per-item decrypt → canPreview | `src/press/actions/src/libs/decrypt.ts:109` |
| render → revoke check → hasAgreement, publish only | `src/press/actions/src/render/main.ts:83` |
| revoke check → safe() and canRead, preview only | `src/press/actions/src/render/main.ts:99-115` |
| render → PKP signature | `src/press/actions/src/render/main.ts:680` |
| canPublish → module canPublish(address) | `src/shared/src/gates/index.ts:229` |
| canPublish → ProofVerifier | `src/shared/src/gates/index.ts:231` |
| canPreview → canReview | `src/shared/src/gates/index.ts:575` |
| canPreview → hasAgreement | `src/shared/src/gates/index.ts:576` |
| canPreview → hasOffer | `src/shared/src/gates/index.ts:577` |
| canPreview → publication authorOf | `src/shared/src/gates/index.ts:595` |
| canPreview → safe() | `src/shared/src/gates/index.ts:596` |
| canPreview → drafts authorOf | `src/shared/src/gates/index.ts:609` → `:406` |
| canPreview → drafts blocksOf | `src/shared/src/gates/index.ts:419` |
| canPreview → ProofVerifier | `src/shared/src/gates/index.ts:630`, author path `:424` |
| canAuthorVerdict → drafts authorOf | `src/shared/src/gates/index.ts:406` |
| canAuthorVerdict → drafts blocksOf | `src/shared/src/gates/index.ts:419` |
| canAuthorVerdict → ProofVerifier | `src/shared/src/gates/index.ts:424` |
| canAuthorVerdict → getModulesPaginated on the Safe | `src/shared/src/gates/modules.ts:197` |
| canAuthorVerdict → candidate supportsInterface | `src/shared/src/gates/modules.ts:149` |
| canPreview → getModulesPaginated on the Safe | `src/shared/src/gates/modules.ts:197`, reached at `:609` |
| canPreview → candidate supportsInterface | `src/shared/src/gates/modules.ts:149` |
| isOutOfForce → hasAgreement | `src/shared/src/gates/index.ts:686` |
| canReset → ProofVerifier only | `src/shared/src/gates/index.ts:657` |
| ProofVerifier → Safe isValidSignature or EOA recovery | `src/press/actions/src/libs/gates.ts:66-82`, `:77-79`, `src/shared/src/signature/index.ts:108` |
| update → canPublish per added page | `src/press/actions/src/update/main.ts:575`, `:254` |
| update → refresh needs no gate | `src/press/actions/src/update/main.ts:573`, `:575` |
| update → canReset on reset | `src/press/actions/src/update/main.ts:280` |
| update → verifyProvenance | `src/press/actions/src/update/main.ts:588` → `src/press/actions/src/update/verify.ts:143` |
| verifyProvenance → PKP address | `src/press/actions/src/update/verify.ts:187-196` |
| verifyProvenance → sha256 and identifier | `src/press/actions/src/update/verify.ts:200-225` |
| update → verifyPathAvailable | `src/press/actions/src/update/main.ts:654` → `src/press/actions/src/update/verify.ts:418` |
| verifyPathAvailable → hasAgreement of the occupying genesis | `src/press/actions/src/update/verify.ts:446` |
| update → verifyRevocable | `src/press/actions/src/update/main.ts:725` → `src/press/actions/src/update/verify.ts:336` |
| verifyRevocable → isOutOfForce | `src/press/actions/src/update/verify.ts:364` |
| verifyRevocable → hasAgreement without the read cache | `src/press/actions/src/update/verify.ts:365`, `:302-315` |
| update → removal with a replacedBy genesis | `src/press/actions/src/update/main.ts:711`, `:722` |
| update → removal with no replacedBy goes to verifyRevocable | `src/press/actions/src/update/main.ts:722` |
| maintain-cache → canPublish unless preview | `src/press/actions/src/maintain-cache/main.ts:97-99` |
| repoint-archive → canReset unless preview | `src/press/actions/src/repoint-archive/main.ts:98-99` |
| decrypt → canAuthorVerdict | `src/press/actions/src/decrypt/main.ts:46` → `src/press/actions/src/libs/author-draft.ts:173` |
| decrypt → drafts fetch at the judged block | `src/press/actions/src/libs/author-draft.ts:204-211` |
| encrypt → action group on Lit | `src/press/actions/src/encrypt/main.ts:7-8`, call at `:12` |
| update → preview asks no gate and verifies nothing | `src/press/actions/src/update/main.ts:575`, `:586`, `:653`, `:722`, `:1044`, reason at `:536` |

## Part 2 — the same picture with the agreement and the Safe

Every gate asks an identity to prove itself. The host's verifier answers the Safe's own
`isValidSignature` for an ERC-1271 proof and recovers the signer for an EOA, so the last step is
the Safe's threshold or a signature check. The reads are
the publication module's: `canPublish` for the author Safe, and `canPreview` for the deal, which asks
`canReview`, `hasAgreement`, `hasOffer`, `authorOf` and `safe`. The author's half of the question is
the drafts log's `authorOf` and `blocksOf`, reached only after the author Safe's modules are
resolved: `getModulesPaginated` on the Safe and `supportsInterface` on each candidate. The module's
`canRead` is read outside the gates, by `dealInForce` and the preview revoke check. `canReset` reads
no module: it proves the publication Safe's own signature and nothing else. On the write side
each Safe sends its own transaction, and one transaction is both the append and the decision:
`makeOffer` writes the version, sets `genesisAuthor` on a genesis's first version, then strikes an
agreement when the sender is the Safe or a whitelisted author and leaves an offer otherwise. A
later version must come from that same author. `admit`, `reject` and `retract` are the verbs that
move a genesis after that.

```mermaid
sequenceDiagram
  autonumber
  participant C as caller
  participant A as press action
  participant G as gate or read helper
  participant V as ProofVerifier
  participant P as publication module
  participant CM as candidate module
  participant D as drafts log
  participant AS as author Safe
  participant PS as publication Safe

  C->>A: signature over authDigest
  A->>G: canPublish, canPreview, canAuthor, canReset
  G->>V: proof and authDigest
  V->>AS: isValidSignature(digest, signature), an ERC-1271 proof
  AS-->>V: magic value or revert
  V->>PS: isValidSignature(digest, signature), for canReset and canPreview's owner path
  PS-->>V: magic value or revert
  V->>V: recovers the signer for an EOA proof
  V-->>G: proved or refused
  G->>P: canPublish(authorSafe)
  G->>P: canReview(genesis, who)
  G->>P: hasAgreement(genesis) / hasOffer(genesis)
  G->>P: authorOf(genesis) / safe()
  G->>P: canRead(genesis, safe), read by dealInForce and the revoke check
  G->>AS: getModulesPaginated(start, pageSize)
  G->>CM: supportsInterface(role id)
  G->>D: authorOf(genesis) / blocksOf(genesis)
  P-->>G: boolean or address
  D-->>G: address or block list
  G-->>A: admit or refuse
  A->>A: decrypt, render, sign the page under the PKP

  Note over AS,P: the write side: each Safe's own transaction is the append
  AS->>P: makeOffer(genesis, cid)
  P->>P: append the version; genesisAuthor = msg.sender on the first version
  P-->>AS: agreement when the sender is the Safe or whitelisted, offer otherwise
  PS->>P: makeOffer(genesis, cid) when the publication authors
  PS->>P: admit(genesis): offer to agreement
  PS->>P: reject(genesis): agreement back to offer, reversible
  AS->>P: retract(genesis): genesis author only, terminal on an agreement
  AS->>D: append(genesis, cid)
```

| gate or writer | method | action that triggers it |
|---|---|---|
| canPublish | `canPublish(address)` `src/shared/src/gates/index.ts:229`, contract `src/publication/contracts/src/S2SPublicationModuleV0_1.sol:502` | render publish `src/press/actions/src/render/main.ts:308`; update add `src/press/actions/src/update/main.ts:575`; maintain-cache `src/press/actions/src/maintain-cache/main.ts:99` |
| canPublish | ProofVerifier, Safe `isValidSignature` or EOA recovery `src/shared/src/gates/index.ts:231`, `src/press/actions/src/libs/gates.ts:68-79`, `src/shared/src/signature/index.ts:108` | the same three |
| canPreview | `canReview(genesis, who)` `src/shared/src/gates/index.ts:575`, contract `:398` | render preview `src/press/actions/src/render/main.ts:306`; preview item `src/press/actions/src/libs/decrypt.ts:109` |
| canPreview | `hasAgreement(genesis)` `src/shared/src/gates/index.ts:576`, contract `:404` | the same two |
| canPreview | `hasOffer(genesis)` `src/shared/src/gates/index.ts:577`, contract `:408` | the same two |
| canPreview | `authorOf(genesis)` `src/shared/src/gates/index.ts:595`, contract `:496` | the same two |
| canPreview | `safe()` `src/shared/src/gates/index.ts:596`, contract `:68` | the same two |
| canPreview | drafts `authorOf` `src/shared/src/gates/index.ts:406` | the same two |
| canPreview | drafts `blocksOf` `src/shared/src/gates/index.ts:419` | the same two |
| canPreview | ProofVerifier, Safe `isValidSignature` or EOA recovery `src/shared/src/gates/index.ts:630`, author path `:424` | the same two |
| canAuthorVerdict | drafts `authorOf` `src/shared/src/gates/index.ts:406` | decrypt `src/press/actions/src/libs/author-draft.ts:173`; render fallback `src/press/actions/src/render/main.ts:325` |
| canAuthorVerdict | drafts `blocksOf` `src/shared/src/gates/index.ts:419` | the same two |
| canAuthorVerdict | ProofVerifier, Safe `isValidSignature` or EOA recovery `src/shared/src/gates/index.ts:424` | the same two |
| canPreview, canAuthorVerdict | `getModulesPaginated(start, pageSize)` on the Safe `src/shared/src/gates/modules.ts:62`, read at `:197` | render preview `src/press/actions/src/render/main.ts:306`; preview item `src/press/actions/src/libs/decrypt.ts:109`; decrypt `src/press/actions/src/libs/author-draft.ts:173`; render fallback `src/press/actions/src/render/main.ts:325` |
| canPreview, canAuthorVerdict | candidate `supportsInterface` `src/shared/src/gates/modules.ts:149` | the same four |
| canRead | `canRead(genesis, reader)` `src/shared/src/gates/index.ts:470`, contract `:386` | no press action calls it; exported at `src/press/actions/src/libs/gates.ts:85` |
| canReview | `canReview(genesis, who)` `src/shared/src/gates/index.ts:511` | no press action calls it; `canPreview` reads the method itself |
| canReset | ProofVerifier only, no module read `src/shared/src/gates/index.ts:657` | update reset `src/press/actions/src/update/main.ts:280`; repoint-archive `src/press/actions/src/repoint-archive/main.ts:99` |
| isOutOfForce | `hasAgreement(genesis)` `src/shared/src/gates/index.ts:686` | update withdrawal `src/press/actions/src/update/verify.ts:364` |
| hasAgreement helper | `hasAgreement(genesis)` `src/press/actions/src/libs/gates.ts:171-177` | render item `src/press/actions/src/libs/decrypt.ts:70`; render revoke `src/press/actions/src/render/main.ts:83` |
| dealInForce | `safe()` and `canRead(genesis, safe)` `src/press/actions/src/libs/gates.ts:201-211` | render preview start `src/press/actions/src/render/main.ts:303` |
| preview revoke check | `safe()` and `canRead(genesis, safe)` `src/press/actions/src/render/main.ts:99-115` | render preview `src/press/actions/src/render/main.ts:412` |
| author Safe | `makeOffer(genesis, cid)` `src/author/author-cli/src/core/service.ts:177-183`, contract `src/publication/contracts/src/S2SPublicationModuleV0_1.sol:293` | the author's append, sent from the Safe |
| publication Safe | `makeOffer(genesis, cid)` `src/publication/safe-app/src/lib/safe-integration.ts:454`, contract `:293` | the publication's own append; the Safe is entitled, so it strikes an agreement |
| publication Safe | `admit(genesis)` `src/publication/safe-app/src/lib/safe-integration.ts:472`, contract `:326` | offer to agreement, `onlySafe` |
| publication Safe | `reject(genesis)` `src/publication/safe-app/src/lib/safe-integration.ts:489`, contract `:366` | agreement back to offer, `onlySafe` |
| genesis author Safe | `retract(genesis)` `src/author/author-cli/src/core/service.ts:193-199`, contract `:341` | terminal on an agreement |
| author Safe | drafts `append(genesis, cid)` `src/author/contracts/src/DraftsModuleV1.sol:189` | the append, `onlySafe`; `absorb` at `:249` is the other `onlySafe` write |
| publication module | version append `src/publication/contracts/src/S2SPublicationModuleV0_1.sol:604` | `genesisAuthor = msg.sender` when it is zero (`:608-611`); a later append must come from that author (`:615`); `makeOffer` decides agreement or offer in the same call |
