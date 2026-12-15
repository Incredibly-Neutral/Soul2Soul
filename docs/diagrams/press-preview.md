# Preview — one manuscript shown to one caller

A preview writes nothing to the chain and stores no name. It shows the caller the page a publish
would build, which is why its gates are the ones that speak to a caller rather than to a
publication.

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

A failed read keeps the page live: the revoke check keeps it when `canRead` throws, and an item that
cannot be read is left off the page rather than failing it.

`isCallerAuthor` is the caller's own drafts log recording the genesis as theirs, and the caller's
proof verifying, which is how an author opens a draft before offering it.

Read with [the gates](../specs/gates/SPEC-gates.md) and [the press](../specs/press/SPEC-press.md).
