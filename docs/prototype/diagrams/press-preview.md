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
  previewGate{"<b>canPreview</b>"}
  ownDraft{"<b>isCallerAuthor()</b><br/>the drafts log names the caller"}
  refuse(["render refused<br/>no page, path untouched"])
  fetch["fetch the body by CID"]
  config["read the config<br/>record or named CID"]
  encrypted{"<b>encryption</b><br/>the body arrives encrypted"}
  decryptBody["decrypt through Lit"]
  bodyHash{"body hashes to<br/>its plaintextHash"}
  fail(["page fails<br/>no page stored"])
  revoked{"<b>isOffered</b><br/>an offer or an agreement"}
  remove(["path returned for removal"])
  layout["lay out the page<br/>template and config"]
  colophon["insert the colophon<br/>no signature"]
  store["store the page by CID"]
  page(["preview page CID<br/>name untouched"])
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
  offered -->|"no"| ownDraft
  previewGate -->|"yes"| fetch
  previewGate -->|"no"| refuse
  ownDraft -->|"yes"| fetch
  ownDraft -->|"no"| refuse
  fetch --> config --> encrypted
  encrypted -->|"yes"| decryptBody --> bodyHash
  encrypted -->|"no"| bodyHash
  bodyHash -->|"no"| fail
  bodyHash -->|"yes"| revoked
  revoked -->|"no"| remove
  revoked -->|"yes"| fetchItem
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
  pages["for each page, in parallel:<br/>read the destination"]
  same{"destination already<br/>carries this CID"}
  provenance{"<b>verifyProvenance</b><br/>signature, page hash, genesis"}
  pathGate{"<b>verifyPathAvailable</b><br/>same genesis, or no agreement<br/>on the occupying one"}
  refuse(["update refused<br/>name unchanged"])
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
  preview(["preview tree at its CID<br/>name untouched"])

  jobs --> manifest --> config --> targets --> pages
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
  tree --> pin --> preview
```
