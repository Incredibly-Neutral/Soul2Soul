# Update, publish — a job list in, the name moved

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
