# Publish — one manuscript into one page

A publish is the press writing a page into a site. The job names a manuscript by genesis, the path
it belongs at, and the template config to use.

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

A failed read never admits and never removes: `isOutOfForce` answers false when `hasAgreement`
throws, and an item whose reads fail is left off the page rather than failing it.

`isCallerAuthor` is the caller's own drafts log recording the genesis as theirs, and the caller's
proof verifying. It is not `isOffered`: that asks whether the manuscript was offered at all, an open
offer or an agreement, while this fallback asks only whether an agreement covers it, so an offer
alone still admits the author.

Read with [the gates](../specs/gates/SPEC-gates.md) and [the press](../specs/press/SPEC-press.md).
