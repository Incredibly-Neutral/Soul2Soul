# Publish — one manuscript into one page

```mermaid
flowchart TD
  classDef gate stroke:#c9a227,stroke-width:3px
  classDef check stroke:#5b8dd6,stroke-width:3px
  job(["job: genesis, path, template config"])
  manifest["read the manifest"]
  discover["discover the publication module"]
  publishGate{"canPublish"}
  outOfForce{"hasAgreement"}
  callerAuthor{"isCallerAuthor()"}
  refuse(["render refused<br/>no page, path untouched"])
  fetch["fetch the body by CID"]
  config["read the config<br/>record or named CID"]
  encrypted{"body encrypted"}
  decryptBody["decrypt through Lit"]
  bodyHash{"body hashes to<br/>its plaintextHash"}
  fail(["page fails<br/>no page stored"])
  revoked{"hasAgreement"}
  remove(["path returned for removal"])
  layout["lay out the page<br/>template and config"]
  colophon["insert the colophon<br/>sign under the PKP"]
  store["store the page by CID"]
  page(["page CID at the path"])
  subgraph items["for each item the page lists, in parallel"]
    fetchItem["fetch the item by CID"]
    agreement{"hasAgreement<br/>on the item's genesis"}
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

  class publishGate,outOfForce,callerAuthor,revoked,agreement gate
```
