# Update, publish — a job list in, the name moved

```mermaid
flowchart TD
  classDef gate stroke:#c9a227,stroke-width:3px
  classDef check stroke:#5b8dd6,stroke-width:3px
  jobs(["jobs: pages to write,<br/>paths to remove"])
  manifest["read the manifest"]
  config["read the publication's config"]
  targets["resolve the write targets:<br/>name and aliases"]
  admit{"canPublish<br/>canReset on a reset"}
  refuse(["update refused<br/>name unchanged"])
  pages["for each page, in parallel:<br/>read the destination"]
  same{"destination already<br/>carries this CID"}
  provenance{"verifyProvenance:<br/>signature, page hash, genesis"}
  pathGate{"verifyPathAvailable:<br/>same genesis, or no agreement<br/>on the occupying one"}
  cp["copy the page into the tree"]
  skip["leave the path as it is"]
  removals["for each path to remove"]
  replaced{"replacedBy names<br/>a genesis in this job set"}
  freed["the path is removed<br/>a page in this run takes it"]
  revocable{"verifyRevocable:<br/>no agreement on its genesis"}
  revoked["the path is removed<br/>a revoke"]
  kept["the path stays"]
  tree["copy the previous root,<br/>assets and root txt files"]
  pin["pin the new root on IPFS"]
  write["write the root to the name<br/>and to each alias"]
  site(["root on the name"])

  jobs --> manifest --> config --> targets --> admit
  admit -->|"refuses"| refuse
  admit -->|"admits"| pages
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

  class admit,provenance,pathGate,revocable gate
  class provenance,pathGate,revocable check
```
