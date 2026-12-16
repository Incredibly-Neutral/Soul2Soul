---
label: press-preview
post_type: diagram
publications:
  - about
genesis: "0x51842603799016778f0d31ba59bc09526e157a54d0cb97142d0691887def4a4b"
author: "0x977F806D84667A205250688631f4791b1d2Aa05B"
creation_date: 2026-12-16T13:38:41
modified_date: 2026-12-16T14:05:01
cid: QmW5ExGKXoSoY9x1A7GCTAzaD3S88hczPqyHSkpnvQXNYL
encrypted: true
position: 2
---
# Preview

## Render action

```mermaid
flowchart TD

  job(["job: genesis, path, template config"])
  manifest["read the manifest"]
  discover["discover the publication module"]
  offered{"<b>isOffered</b>"}
  recorded{"<b>hasPublicationRecord</b><br/>the publication's isGenesis"}
  previewGate{"<b>canPreview</b>"}
  ownDraft{"<b>isCallerAuthor()</b><br/>the drafts log names the caller"}
  refuse(["render refused<br/>no page, path untouched"])
  fetch["fetch the body by CID<br/>at-rest integrity check"]
  fetchOk{"body loads and<br/>passes at-rest integrity?"}
  config["read the config<br/>record or named CID"]
  encrypted{"<b>encryption</b><br/>the body arrives encrypted"}
  decryptGate{"<b>hasAgreement</b> or<br/><b>canPreview</b><br/>asked before decrypt"}
  decryptBody["decrypt through Lit"]
  decryptOk{"decrypt succeeds?"}
  bodyHash{"plaintext hash matches<br/>the item's plaintextHash"}
  fail(["page fails<br/>no page stored"])
  revokeGuard{"<b>isRevokedByAgreementState</b><br/>canRead(genesis, safe) false?"}
  revokedResult(["page marked revoked<br/>empty html, path returned for removal"])
  slugScope{"rendered content job<br/>with a slug?"}
  oldVersion["read the previous version<br/>from the version log"]
  oldCid{"previous version<br/>has a CID?"}
  oldRead["fetch the old version by CID"]
  oldLoaded{"old version loads?"}
  oldEncrypted{"old version encrypted?"}
  oldDecryptGate{"<b>hasAgreement</b> or <b>canPreview</b><br/>asked before decrypt"}
  oldDecrypt["decrypt and verify the<br/>old plaintext"]
  oldDecryptOk{"old plaintext<br/>verifies?"}
  oldSlug{"old slug differs from<br/>the current slug?"}
  slugRemove["old path returned for removal<br/><b>replacedBy</b> = the genesis"]
  layout["lay out the page<br/>template and config"]
  colophon["insert the colophon<br/>no signature when unsigned"]
  store["store the page by CID"]
  page(["preview page CID<br/>plus remove[] when a path moved"])
  subgraph items["for each item the page lists, in parallel"]
    fetchItem["fetch the item by CID"]
    agreement{"<b>hasAgreement</b><br/>on the item's genesis"}
    offer{"<b>canPreview</b><br/>on the item's offer"}
    decrypt["decrypt through Lit"]
    hash{"plaintext matches<br/>the item's hash"}
    include["item joins the page"]
    omit(["item left off the page"])
  end

  job --> manifest --> discover --> offered
  offered -->|"yes"| previewGate
  offered -->|"no"| recorded
  recorded -->|"yes: offer ended"| refuse
  recorded -->|"no: draft"| ownDraft
  previewGate -->|"yes"| fetch
  previewGate -->|"no"| refuse
  ownDraft -->|"yes"| fetch
  ownDraft -->|"no"| refuse
  fetch --> fetchOk
  fetchOk -->|"no"| fail
  fetchOk -->|"yes"| config --> encrypted
  encrypted -->|"yes"| decryptGate
  decryptGate -->|"no"| revokedResult
  decryptGate -->|"yes"| decryptBody --> decryptOk
  decryptOk -->|"no"| revokedResult
  decryptOk -->|"yes"| bodyHash
  bodyHash -->|"no"| fail
  bodyHash -->|"yes"| revokeGuard
  encrypted -->|"no"| revokeGuard
  revokeGuard -->|"yes"| revokedResult
  revokeGuard -->|"no"| slugScope
  slugScope -->|"no: ripple, member, or no slug"| fetchItem
  slugScope -->|"yes"| oldVersion --> oldCid
  oldCid -->|"no"| fetchItem
  oldCid -->|"yes"| oldRead --> oldLoaded
  oldLoaded -->|"no: skip, trace"| fetchItem
  oldLoaded -->|"yes"| oldEncrypted
  oldEncrypted -->|"no"| oldSlug
  oldEncrypted -->|"yes"| oldDecryptGate
  oldDecryptGate -->|"no: skip, trace"| fetchItem
  oldDecryptGate -->|"yes"| oldDecrypt --> oldDecryptOk
  oldDecryptOk -->|"no: skip, trace"| fetchItem
  oldDecryptOk -->|"yes"| oldSlug
  oldSlug -->|"yes"| slugRemove --> fetchItem
  oldSlug -->|"no"| fetchItem
  fetchItem --> agreement
  agreement -->|"yes"| decrypt
  agreement -->|"no"| offer
  offer -->|"yes"| decrypt
  offer -->|"no"| omit
  decrypt --> hash
  hash -->|"no"| omit
  hash -->|"yes"| include
  include --> layout
  omit --> layout
  layout --> colophon --> store --> page
```

## Update action

```mermaid
flowchart TD
  jobs(["jobs: pages to write,<br/>paths to remove"])
  manifest["read the manifest"]
  config["read the publication's config"]
  targets["resolve the write targets:<br/>name and aliases"]
  tree["prepare temp tree:<br/>copy previous root, or mkdir on fresh"]
  pages["for each page, in parallel"]
  stat["stat the destination<br/>(skipped on a fresh tree)"]
  same{"destination carries<br/>this CID?"}
  skip["leave the path as it is"]
  cp["copy the page into the tree"]
  removals["for each path to remove<br/>revokes and slug changes"]
  fromRender["slug-change entries come from render:<br/>old path + <b>replacedBy</b> = content id"]
  rmSanitize{"path valid?"}
  hasReplaced{"<b>replacedBy</b> set?"}
  inSet{"<b>replacedBy</b> names a genesis<br/>in this job set?"}
  freed["the old path is removed<br/>a page in this run takes it"]
  skipped["skip the removal<br/>path stays"]
  revokedRemoved["the path is removed<br/>preview skips verifyRevocable"]
  assets["copy assets and mirror root txt files"]
  pin["pin the new preview tree on IPFS"]
  preview(["preview tree at its CID<br/>name untouched"])

  jobs --> manifest --> config --> targets --> tree
  tree --> pages
  pages -->|"each page"| stat --> same
  same -->|"yes"| skip --> removals
  same -->|"no"| cp --> removals
  removals -.-> fromRender
  removals --> rmSanitize
  rmSanitize -->|"no"| skipped --> assets
  rmSanitize -->|"yes"| hasReplaced
  hasReplaced -->|"yes"| inSet
  inSet -->|"yes"| freed --> assets
  inSet -->|"no"| skipped
  hasReplaced -->|"no"| revokedRemoved --> assets
  assets --> pin --> preview
```
