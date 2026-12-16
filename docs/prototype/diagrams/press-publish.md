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
  outOfForce{"<b>hasAgreement</b><br/>no agreement covers it"}
  callerAuthor{"<b>isCallerAuthor()</b><br/>the drafts log names the caller"}
  refuse(["render refused<br/>no page, path untouched"])
  fetch["fetch the body by CID"]
  config["read the config<br/>record or named CID"]
  encrypted{"<b>encryption</b><br/>the body arrives encrypted"}
  decryptBody["decrypt through Lit"]
  bodyHash{"body hashes to<br/>its plaintextHash"}
  fail(["page fails<br/>no page stored"])
  revoked{"<b>hasAgreement</b><br/>on the manuscript"}
  remove(["path returned for removal"])
  layout["lay out the page<br/>template and config"]
  colophon["insert the colophon<br/>sign under the PKP"]
  store["store the page by CID"]
  page(["page CID at the path"])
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
  outOfForce -->|"yes"| refuse
  outOfForce -->|"no"| callerAuthor
  callerAuthor -->|"yes"| fetch
  callerAuthor -->|"no"| refuse
  fetch --> config --> encrypted
  encrypted -->|"yes"| decryptBody --> bodyHash
  encrypted -->|"no"| bodyHash
  bodyHash -->|"no"| fail
  bodyHash -->|"yes"| revoked
  revoked -->|"no"| remove
  revoked -->|"yes"| fetchItem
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
  mode{"mode"}
  publishGate{"<b>canPublish</b>"}
  resetGate{"<b>canReset</b>"}
  refuse(["update refused<br/>name unchanged"])
  pages["for each page, in parallel:<br/>read the destination"]
  same{"destination already<br/>carries this CID"}
  provenance{"<b>verifyProvenance</b><br/>signature, page hash, genesis"}
  pathGate{"<b>verifyPathAvailable</b><br/>same genesis, or no agreement<br/>on the occupying one"}
  cp["copy the page into the tree"]
  skip["leave the path as it is"]
  removals["for each path to remove"]
  replaced{"<b>replacedBy</b><br/>names a genesis in this job set"}
  freed["the path is removed<br/>a page in this run takes it"]
  revocable{"<b>verifyRevocable</b><br/>no agreement on its genesis"}
  revoked["the path is removed<br/>a revoke"]
  kept["the path stays"]
  tree["copy the previous root,<br/>assets and root txt files"]
  pin["pin the new root on IPFS"]
  write["write the root to the name<br/>and to each alias"]
  site(["root on the name"])

  jobs --> manifest --> config --> targets --> mode
  mode -->|"publish"| publishGate
  mode -->|"reset"| resetGate
  publishGate -->|"yes"| pages
  publishGate -->|"no"| refuse
  resetGate -->|"yes"| pages
  resetGate -->|"no"| refuse
  pages -->|"each page to write"| same
  same -->|"yes"| skip
  same -->|"no"| provenance
  provenance -->|"fails"| refuse
  provenance -->|"passes"| pathGate
  pathGate -->|"refuses"| refuse
  pathGate -->|"passes"| cp
  cp --> removals
  skip --> removals
  removals --> replaced
  replaced -->|"yes"| freed
  replaced -->|"no"| revocable
  revocable -->|"yes"| revoked
  revocable -->|"no"| kept
  freed --> tree
  revoked --> tree
  kept --> tree
  tree --> pin --> write --> site
```
