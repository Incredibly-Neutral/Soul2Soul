---
label: press-publish
post_type: diagram
publications:
  - about
genesis: "0x503a14ffbc18900c2dc7ebd30932d35da025d31417e4ce45ff21afda1fb10b62"
author: "0x977F806D84667A205250688631f4791b1d2Aa05B"
creation_date: 2026-12-16T13:06:56
modified_date: 2026-12-16T14:04:29
cid: QmTe7kDTdazfytBgRadGhGcp7XiWVJa6kKuoiqVwTy7m66
encrypted: true
position: 1
---
# Publish

## Render action

```mermaid
flowchart TD

  job(["job: genesis, path, template config"])
  manifest["read the manifest"]
  discover["discover the publication module"]
  publishGate{"<b>canPublish</b>"}
  outOfForce{"<b>isOutOfForce</b><br/>hasAgreement is false"}
  callerAuthor{"<b>isCallerAuthor()</b><br/>the drafts log names the caller"}
  refuse(["render refused<br/>no page, path untouched"])
  fetch["fetch the body by CID<br/>at-rest integrity check"]
  fetchOk{"body loads and<br/>passes at-rest integrity?"}
  config["read the config<br/>record or named CID"]
  encrypted{"<b>encryption</b><br/>the body arrives encrypted"}
  decryptGate{"<b>hasAgreement</b><br/>asked before decrypt"}
  decryptBody["decrypt through Lit"]
  decryptOk{"decrypt succeeds?"}
  bodyHash{"plaintext hash matches<br/>the item's plaintextHash"}
  fail(["page fails<br/>no page stored"])
  revokeGuard{"<b>isRevokedByAgreementState</b><br/>agreement ended?"}
  revokedResult(["page marked revoked<br/>empty html, path returned for removal"])
  slugScope{"rendered content job<br/>with a slug?"}
  oldVersion["read the previous version<br/>from the version log"]
  oldCid{"previous version<br/>has a CID?"}
  oldRead["fetch the old version by CID"]
  oldLoaded{"old version loads?"}
  oldEncrypted{"old version encrypted?"}
  oldDecryptGate{"<b>hasAgreement</b><br/>asked before decrypt"}
  oldDecrypt["decrypt and verify the<br/>old plaintext"]
  oldDecryptOk{"old plaintext<br/>verifies?"}
  oldSlug{"old slug differs from<br/>the current slug?"}
  slugRemove["old path returned for removal<br/><b>replacedBy</b> = the genesis<br/>(update deletes it in the same batch)"]
  layout["lay out the page<br/>template and config"]
  colophon["insert the colophon<br/>sign under the PKP unless unsigned"]
  store["store the page by CID"]
  page(["page CID at the path<br/>plus remove[] when a path moved"])
  subgraph items["for each item the page lists, in parallel"]
    fetchItem["fetch the item by CID"]
    agreement{"<b>hasAgreement</b><br/>on the item's genesis"}
    decrypt["decrypt through Lit"]
    hash{"plaintext matches<br/>the item's hash"}
    include["item joins the page"]
    omit(["item left off the page"])
  end

  job --> manifest --> discover --> publishGate
  publishGate -->|"yes"| fetch
  publishGate -->|"no"| outOfForce
  outOfForce -->|"yes"| callerAuthor
  outOfForce -->|"no"| refuse
  callerAuthor -->|"yes"| fetch
  callerAuthor -->|"no"| refuse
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
  agreement -->|"no"| omit
  agreement -->|"yes"| decrypt --> hash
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
  resetQ{"reset?"}
  resetGate{"<b>canReset</b>"}
  refuse(["update refused<br/>name unchanged"])
  tree["prepare temp tree:<br/>copy previous root, or mkdir on reset/fresh"]
  pages["for each page, in parallel"]
  readDest["read the destination<br/>(skipped on a fresh tree)"]
  readOk{"destination readable?"}
  refreshQ{"destination already carries<br/>this genesis (refresh)?"}
  gateNeeded{"reset?"}
  publishGate{"<b>canPublish</b><br/>asked once per request, lazily"}
  provenance{"<b>verifyProvenance</b><br/>signature, page hash, genesis"}
  same{"destination already<br/>carries this CID?"}
  skip["leave the path as it is"]
  pathGate{"<b>verifyPathAvailable</b><br/>same genesis, or no agreement<br/>on the occupying path"}
  cp["copy the page into the tree<br/>(remove an existing entry first)"]
  removals["for each path to remove<br/>revokes and slug changes"]
  fromRender["slug-change entries come from render:<br/>old path + <b>replacedBy</b> = content id"]
  rmSanitize{"path valid?"}
  hasReplaced{"<b>replacedBy</b> set?"}
  inSet{"<b>replacedBy</b> names a genesis<br/>in this job set?"}
  freed["the old path is removed<br/>a page in this run takes it"]
  skipped["skip the removal<br/>path stays"]
  revocable{"<b>verifyRevocable</b><br/>no agreement on its genesis"}
  revoked["the path is removed<br/>a revoke"]
  kept["the path stays"]
  assets["copy assets and mirror root txt files"]
  pin["pin the new root on IPFS"]
  write["write the root to the name<br/>and to each alias"]
  site(["root on the name"])

  jobs --> manifest --> config --> targets --> resetQ
  resetQ -->|"yes"| resetGate
  resetGate -->|"no"| refuse
  resetGate -->|"yes"| tree
  resetQ -->|"no"| tree
  tree --> pages
  pages -->|"each page"| readDest --> readOk
  readOk -->|"no"| refuse
  readOk -->|"yes"| refreshQ
  refreshQ -->|"yes"| provenance
  refreshQ -->|"no"| gateNeeded
  gateNeeded -->|"yes"| provenance
  gateNeeded -->|"no"| publishGate
  publishGate -->|"no"| refuse
  publishGate -->|"yes"| provenance
  provenance -->|"fails"| refuse
  provenance -->|"passes"| same
  same -->|"yes"| skip --> removals
  same -->|"no"| pathGate
  pathGate -->|"refuses"| refuse
  pathGate -->|"passes"| cp --> removals
  removals -.-> fromRender
  removals --> rmSanitize
  rmSanitize -->|"no"| skipped --> assets
  rmSanitize -->|"yes"| hasReplaced
  hasReplaced -->|"yes"| inSet
  inSet -->|"yes"| freed --> assets
  inSet -->|"no"| skipped
  hasReplaced -->|"no"| revocable
  revocable -->|"yes"| revoked --> assets
  revocable -->|"no"| kept --> assets
  assets --> pin --> write --> site
```
