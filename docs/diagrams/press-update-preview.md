# Update, preview — a job list in, a tree pinned

```mermaid
flowchart TD
  jobs(["jobs: pages to write,<br/>paths to remove"])
  manifest["read the manifest"]
  config["read the publication's config"]
  targets["resolve the write targets:<br/>name and aliases"]
  pages["for each page, in parallel:<br/>read the destination"]
  same{"destination already<br/>carries this CID"}
  provenance{"verifyProvenance:<br/>signature, page hash, genesis"}
  pathGate{"verifyPathAvailable:<br/>same genesis, or no agreement<br/>on the occupying one"}
  refuse(["update refused<br/>name unchanged"])
  cp["copy the page into the tree"]
  skip["leave the path as it is"]
  removals["for each path to remove:<br/>a replacedBy genesis in the job set,<br/>else verifyRevocable"]
  revoke["the path is left out<br/>of the new tree"]
  kept["the path stays:<br/>an agreement is active"]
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
  removals -->|"refused"| kept
  removals -->|"accepted"| revoke
  revoke --> tree
  kept --> tree
  tree --> pin --> preview
```
