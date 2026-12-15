# Update — a job list in, the name moved

Update reads the manifest and the publication's config before anything else, because the config
decides the assets, the aliases and the nodes to write. It then proves the caller once: `canPublish`
for a publish, `canReset` for a reset, nothing for a preview or a refresh.

```mermaid
flowchart TD
  jobs(["jobs: pages to write,<br/>paths to remove"])
  manifest["read the manifest"]
  config["read the publication's config"]
  targets["resolve the write targets:<br/>name and aliases"]
  mode{"mode"}
  publishGate{"canPublish"}
  resetGate{"canReset"}
  refuse(["update refused<br/>name unchanged"])
  pages["for each page, in parallel:<br/>read the destination"]
  same{"destination already<br/>carries this CID"}
  provenance{"verifyProvenance:<br/>signature, page hash, genesis"}
  pathGate{"verifyPathAvailable:<br/>same genesis, or no agreement<br/>on the occupying one"}
  cp["copy the page into the tree"]
  skip["leave the path as it is"]
  removals["for each path to remove:<br/>a replacedBy genesis in the job set,<br/>else verifyRevocable"]
  revoke["the path is left out<br/>of the new tree"]
  kept["the path stays:<br/>an agreement is active"]
  tree["copy the previous root,<br/>assets and root txt files"]
  pin["pin the new root on IPFS"]
  write["publish: write the root to the name<br/>and to each alias"]
  site(["root on the name"])
  preview(["preview tree pinned<br/>at its CID, name untouched"])

  jobs --> manifest --> config --> targets --> mode
  mode -->|"publish"| publishGate
  mode -->|"reset"| resetGate
  mode -->|"preview or refresh"| pages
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
  removals -->|"refused"| kept
  removals -->|"accepted"| revoke
  revoke --> tree
  kept --> tree
  tree --> pin
  pin -->|"publish"| write
  pin -->|"preview"| preview
  write --> site
```

| step | code path |
|---|---|
| job list → read the manifest | `src/press/actions/src/update/main.ts:227` |
| → read the config | `src/press/actions/src/update/main.ts:354` |
| → resolve the write targets | `src/press/actions/src/update/main.ts:364`, `:66-80` |
| publish: canPublish | `src/press/actions/src/update/main.ts:254`, `:575`, `src/shared/src/gates/index.ts:219` |
| reset: canReset | `src/press/actions/src/update/main.ts:280`, `:344`, `src/shared/src/gates/index.ts:651` |
| per-page reads run in parallel | `src/press/actions/src/update/main.ts:494` |
| destination read | `src/press/actions/src/update/main.ts:545` |
| destination already carries the CID | `src/press/actions/src/update/main.ts:623-640` |
| verifyProvenance | `src/press/actions/src/update/main.ts:588`, `src/press/actions/src/update/verify.ts:143` |
| verifyPathAvailable | `src/press/actions/src/update/main.ts:654`, `src/press/actions/src/update/verify.ts:418` |
| copy the page | `src/press/actions/src/update/main.ts:679` |
| verifyRevocable and the replacedBy exception | `src/press/actions/src/update/main.ts:722`, `:725`, `src/press/actions/src/update/verify.ts:336` |
| a refused removal leaves the path | `src/press/actions/src/update/main.ts:706`, `:713`, `:739` |
| tree, assets and root txt files | `src/press/actions/src/update/main.ts:775-1000` |
| pin the root | `src/press/actions/src/update/main.ts:1026-1040` |
| write the name and aliases | `src/press/actions/src/update/main.ts:1086` |
| success | `src/press/actions/src/update/main.ts:1112` |

A publish writes the site's root and nothing else to the chain: the name, and each alias the config
names, with an empty value on an alias the config dropped. A preview pins the same tree and writes
nothing, and a reset starts the tree empty.

Read with [the gates](../specs/gates/SPEC-gates.md) and [the press](../specs/press/SPEC-press.md).
