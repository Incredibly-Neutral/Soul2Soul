# The press, step by step

Two runs, each followed from its input to its result. Render turns one job into one page. Update
turns a job list into a site and moves the name. The gates sit where they run, and every diagram
ends in an outcome: a page stored, a path removed, a root written to the name, or a refusal.

Read with [gates](../specs/gates/SPEC-gates.md) and [press](../specs/press/SPEC-press.md).

## Render — one job in, one page out

The job names a manuscript by genesis, the path it belongs at, and the template config to use.
Render reads the manifest first, then the module the publication's name resolves to. Its two modes
ask different questions at every gate, so they run as two flows: a publish writes a page into a
site, and a preview shows a page to the caller.

### Publish

A publish asks `canPublish`. When that refuses, the caller is admitted only if `hasAgreement` reads
false and `isCallerAuthor` holds, so an author whose agreement has ended can still render the page
the site carries. A refusal ends the run with no page.

The page then passes a revoke check of its own: `hasAgreement` on the manuscript being rendered. A
false sends the path back for removal instead of storing a page. Each item the page lists is
released only when `hasAgreement` covers that item's genesis; an item that fails, or that fails its
decrypt or its hash, is left off the page while the page itself still renders.

```mermaid
flowchart TD
  job(["job: genesis, path, template config"])
  manifest["read the manifest"]
  discover["discover the publication module"]
  publishGate{"canPublish"}
  outOfForce{"hasAgreement"}
  callerAuthor{"isCallerAuthor()"}
  refuse(["render refused<br/>no page, path untouched"])
  fetch["fetch the item by CID"]
  config["read the config<br/>record or named CID"]
  revoked{"hasAgreement"}
  remove(["path returned for removal"])
  collections["collect the items the page lists"]
  agreement{"hasAgreement<br/>on the item's genesis"}
  decrypt["decrypt through Lit"]
  hash{"plaintext matches<br/>the item's hash"}
  omit(["item left off the page"])
  layout["lay out the page<br/>template and config"]
  colophon["insert the colophon<br/>sign under the PKP"]
  store["store the page by CID"]
  page(["page CID at the path"])

  job --> manifest --> discover --> publishGate
  publishGate -->|"yes"| fetch
  publishGate -->|"no"| outOfForce
  outOfForce -->|"yes"| refuse
  outOfForce -->|"no"| callerAuthor
  callerAuthor -->|"yes"| fetch
  callerAuthor -->|"no"| refuse
  fetch --> config --> revoked
  revoked -->|"no"| remove
  revoked -->|"yes"| collections
  collections -->|"each listed item"| agreement
  agreement -->|"no"| omit
  agreement -->|"yes"| decrypt
  decrypt --> hash
  hash -->|"no"| omit
  hash -->|"yes"| layout
  omit --> layout
  layout --> colophon --> store --> page
```

| step | code path |
|---|---|
| job → read the manifest | `src/press/actions/src/render/main.ts:214` |
| → discover the publication module | `src/press/actions/src/render/main.ts:261`, `src/press/actions/src/libs/module.factory.ts` |
| canPublish | `src/press/actions/src/render/main.ts:308`, `src/shared/src/gates/index.ts:219` |
| hasAgreement false | `src/shared/src/gates/index.ts:681-690`, `src/press/actions/src/render/main.ts:317` |
| isCallerAuthor | `src/press/actions/src/render/main.ts:323`, `src/press/actions/src/libs/gates.ts:265` |
| refusal | `src/press/actions/src/render/main.ts:336` |
| fetch the item | `src/press/actions/src/render/main.ts:338` |
| read the config | `src/press/actions/src/render/main.ts:349` |
| revoke check | `src/press/actions/src/render/main.ts:63-91` |
| collect the page's items | `src/press/actions/src/render/main.ts:435` |
| item: hasAgreement | `src/press/actions/src/libs/decrypt.ts:70` |
| item: decrypt | `src/press/actions/src/libs/decrypt.ts:118` |
| item: plaintext hash | `src/press/actions/src/render/main.ts:501-510` |
| item left off the page | `src/press/actions/src/render/main.ts:485-497` |
| lay out the page | `src/press/actions/src/render/main.ts:604` |
| colophon and signature | `src/press/actions/src/render/main.ts:680`, `src/press/actions/src/render/metadata.ts:232` |
| store the page | `src/press/actions/src/render/main.ts:689` |

### Preview

A preview asks `isOffered` first, because nothing is written and the page may show a manuscript no
agreement covers yet. An offered manuscript goes to `canPreview`; one the publication was never
offered is a draft, and `isCallerAuthor` admits it only for the caller whose drafts log records it.
A genesis whose offer has ended answers neither and is refused.

The revoke check is `isOffered` for the same reason, so an open offer stays live in a preview where
`hasAgreement` would revoke it. Each item the page lists is released when `hasAgreement` covers it,
or when the caller holds the preview right for that offer; the rest are left off the page.

A preview signs nothing. The colophon goes in without a proof, and the run writes no chain state,
so the page it stores is the same shape a publish stores and update refuses it for a publish because
`verifyProvenance` finds no signature.

```mermaid
flowchart TD
  job(["job: genesis, path, template config"])
  manifest["read the manifest"]
  discover["discover the publication module"]
  offered{"isOffered"}
  previewGate{"canPreview"}
  ownDraft{"isCallerAuthor()"}
  refuse(["render refused<br/>no page, path untouched"])
  fetch["fetch the item by CID"]
  config["read the config<br/>record or named CID"]
  revoked{"isOffered"}
  remove(["path returned for removal"])
  collections["collect the items the page lists"]
  agreement{"hasAgreement<br/>on the item's genesis"}
  offer{"canPreview<br/>on the item's offer"}
  decrypt["decrypt through Lit"]
  hash{"plaintext matches<br/>the item's hash"}
  omit(["item left off the page"])
  layout["lay out the page<br/>template and config"]
  colophon["insert the colophon<br/>no signature"]
  store["store the page by CID"]
  page(["preview page CID<br/>name untouched"])

  job --> manifest --> discover --> offered
  offered -->|"yes"| previewGate
  offered -->|"no"| ownDraft
  previewGate -->|"yes"| fetch
  previewGate -->|"no"| refuse
  ownDraft -->|"yes"| fetch
  ownDraft -->|"no"| refuse
  fetch --> config --> revoked
  revoked -->|"no"| remove
  revoked -->|"yes"| collections
  collections -->|"each listed item"| agreement
  agreement -->|"yes"| decrypt
  agreement -->|"no"| offer
  offer -->|"yes"| decrypt
  offer -->|"no"| omit
  decrypt --> hash
  hash -->|"no"| omit
  hash -->|"yes"| layout
  omit --> layout
  layout --> colophon --> store --> page
```

| step | code path |
|---|---|
| isOffered | `src/press/actions/src/render/main.ts:303`, `src/press/actions/src/libs/gates.ts:201-211` |
| canPreview | `src/press/actions/src/render/main.ts:305`, `src/shared/src/gates/index.ts:559` |
| isCallerAuthor | `src/press/actions/src/render/main.ts:305`, `src/press/actions/src/libs/gates.ts:265` |
| revoke check | `src/press/actions/src/render/main.ts:93-113` |
| item: canPreview | `src/press/actions/src/libs/decrypt.ts:103-109` |
| colophon without a proof | `src/press/actions/src/render/main.ts:680` |

### The two questions named here

`isCallerAuthor` is the caller's own drafts log recording the genesis as theirs, and the caller's
proof verifying. It is not `isOffered`: that asks whether the manuscript was offered at all, an open
offer or an agreement, while the publish fallback asks only whether an agreement covers it, so an
offer alone still admits the author there.

A failed read never admits and never removes. `isOutOfForce` answers false when `hasAgreement`
throws, the preview's revoke check keeps the page live when `canRead` throws, and an unreadable
item is left off the page rather than failing it.

## Update — a job list in, the name moved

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

## What the two runs share

Both read the manifest and the publication's module before they touch content, and both refuse
rather than degrade: a page that fails its provenance check leaves the site as it was, and a run
whose gate refuses writes nothing. Neither depends on the other having run: prep holds no key, and
update re-reads every page and every agreement before it writes.

Every gate asks an identity to prove itself. The host's `ProofVerifier` answers the Safe's
`isValidSignature` for an ERC-1271 proof and recovers the signer for an EOA proof, so a gate's first
step is always the same read: `isValidSignature(digest, signature)` on the Safe the proof names, or
a recovery over `authDigest()`.

| question | method | where the run asks it |
|---|---|---|
| may this identity publish here | `canPublish(address)` `src/shared/src/gates/index.ts:229`, `S2SPublicationModuleV0_1.sol:502` | render `src/press/actions/src/render/main.ts:308`; update `src/press/actions/src/update/main.ts:575` |
| may this identity preview here | `canReview(genesis, who)`, `hasAgreement`, `hasOffer`, `authorOf`, `safe()` `src/shared/src/gates/index.ts:575-596` | render `src/press/actions/src/render/main.ts:306`; item `src/press/actions/src/libs/decrypt.ts:109` |
| is this manuscript under an agreement | `hasAgreement(genesis)` `S2SPublicationModuleV0_1.sol:404` | render `src/press/actions/src/libs/decrypt.ts:70`; update `src/press/actions/src/update/verify.ts:446` |
| is this identity the drafts author | `authorOf(genesis)`, `blocksOf(genesis)` on the drafts log `src/shared/src/gates/index.ts:406`, `:419` | the publish fallback `src/press/actions/src/render/main.ts:325` |
| which module speaks for this Safe | `getModulesPaginated(start, pageSize)`, then `supportsInterface` `src/shared/src/gates/modules.ts:62`, `:149` | `canPreview` and the publish fallback, `src/shared/src/gates/index.ts:630` |
| did this identity sign | Safe `isValidSignature(digest, signature)`, or EOA recovery `src/shared/src/gates/index.ts:231`, `src/press/actions/src/libs/gates.ts:66-82` | every gate, through `ProofVerifier` |

The write side is the Safe's own transaction. `makeOffer(genesis, cid)` appends the version and
strikes an agreement when the sender is the Safe or a whitelisted author, or an offer otherwise;
`admit` turns an offer into an agreement, `reject` returns an agreement to an offer, and `retract`
ends one and is terminal. The first append sets `genesisAuthor` to the sender, and every later
append must come from that author (`S2SPublicationModuleV0_1.sol:604-616`).
