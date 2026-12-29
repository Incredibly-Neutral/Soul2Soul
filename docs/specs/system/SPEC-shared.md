# SPEC-shared

> **Audited against live code:** 2026-08-03; **partial re-audit 2026-08-06** for the
> `EvmUpdateInput.remove` field + its zod schema (see handoff `handoff-actions-fixes-and-remove.md`).
> **cid-view re-audit 2026-10-11** — the publication CID inventory + ipfs-check retrievability
> wave (2026-10-08→10-11; the worktree index was retired with `brain/`, see git history).
>
> Component spec for `shared/` (`@s2s/soul2soul-shared`) — the common library every other package
> imports. Read **SPEC-00** first. This spec is the **canonical type catalog** the front-end specs
> (safe-app, 0xobsidian, neutralpress) point at instead of re-deriving shapes. Follows SPEC-00 §7.
>
> Invariants carried/owned here: INV-2 (the manifest document's shape, read by `getManifest`), INV-5 type
> (`S2SContentInfo`), INV-7 (the action-bundle entry point must stay runtime-free), plus the
> canonical shapes behind every other INV.

## Responsibility

Owns: the shared **types**, **ABIs**, and **client-side services** (Lit V3 REST, Lens GraphQL, IPFS
/pin, ENS resolution, config building, validation) used across apps. Does **not** run inside Lit
(that's `protocol/actions`, which imports only the type/ABI subset) and does not own UI.

## Single source of truth (the point of this package)

`shared` exists so nothing is defined twice. **Any code/type/constant that would otherwise be
duplicated across packages must live here** — including resolving the incongruences this spec notes
(consolidate them *into* shared, don't mirror). The zod validators and orchestrator in
`shared/src/rendering/` **do** have a standalone test target (`vitest` in shared/); the bundled-into-consumers *types* are validated only through consumers.

**Shared is part of each consumer's code, not a service.** Its functions are *bundled* into each
consumer's build via that consumer's entry point. So the authoritative "what of shared matters here"
list lives in **each consumer spec's _Shared surface consumed_ section** (SPEC-protocol-actions,
publication/SPEC-publication-admin-app, author/SPEC-author-identity, author/SPEC-author-publishing,
author/SPEC-author-shared) — this spec is the catalog/source of truth; the
consumer specs say which slice each one compiles in.

## Dependency placement (pnpm workspace rule, extends the entry-point contract)

`zod` (and any dependency shared by multiple consumers) belongs on **`shared`'s own
`package.json`**, not duplicated into neutralpress/0xobsidian/safe-app's. Consumers receive it
transitively through the pnpm workspace link to `shared`. **Exception, and the one that matters:**
the `/lit-actions` entry must stay reachable by **zero** import path into `zod` — not direct, not
transitive through another `shared` module — because it is bundled into the action file fetched by
CID (INV-7's bundle-size constraint, which is *why* zod was rejected for in-action validation in the
first place). Verify this against the actual resolved bundle when adding anything to `shared`, not
just the direct import list (see SPEC-00 §10 for the full agent-environment framing).

## Entry points (this is a real contract — wrong import = wrong bundle)

The multiple entry points exist **because the consumers use different bundlers** and a single source
of truth must serve all of them: the Obsidian plugins (`0xobsidian`, `neutralpress`) build with
**esbuild**, the safe-app with **Vite**, and the Lit Actions through their own bundler (which must
get a runtime-free subset). Each entry tailors the surface to one build context:

| import path | surface | who uses it (bundler) | rule |
|---|---|---|---|
| `@s2s/soul2soul-shared` (`index.ts`) | **everything** (services + types + ABIs + identity) | neutralpress, 0xobsidian (**esbuild**) | full runtime OK |
| `@s2s/soul2soul-shared/lit-actions` (`lit-actions.ts`) | **types + ABIs + action-safe pure modules** (author tree model, CAR v1 reader, DAG-CBOR decoder and branch resolver, collection expander, JCS/body-hash, contenthash helpers, pure gates helpers); no zod, no Node builtins, no ethers import | `protocol/actions` (**action bundler**) | **INV-7:** never add runtime/Node deps; zod validators intentionally commented out (bundle size). Keep new tree code in `shared/src/tree/` (dependency-free); do not pull `authoring/` into this entry. |
| `@s2s/soul2soul-shared/gates` (`gates/index.ts`) | gate rules + `GateProof`/`ProofVerifier`/`GateRead` types | `protocol/actions` (`gates`, `decrypt`, `author-draft`, `render`) | pure rules; chain reads and proof verification are injected |
| `@s2s/soul2soul-shared/signature` (`signature/index.ts`) | `safeMessageHash`, `signSafeMessage`, `verifySafeSignature`, `SAFE_1271_MAGIC`, `IS_VALID_SIGNATURE_ABI` | `protocol/actions` gate adapter; `press/scripts/lit/repoint-cache.ts` (hosts import the same functions from the root barrel) | ERC-1271 over a SafeMessage; hashing via viem, signing and reads injected |
| `@s2s/soul2soul-shared/rendering/action-io` (`rendering/action-io.ts`) | **zod runtime schemas** for action I/O (e.g. `s2sContentItemSchema`) | `protocol/actions` — only the action that needs runtime validation (currently `render` via `archive.factory`) | **narrow, deliberate:** carries zod into exactly one action bundle; added 2026-08-19 to fix the 413 (root-barrel import had dragged the whole shared graph into `render/main.js`, 2.6 MB → 341 KB). Do NOT re-export these schemas from `lit-actions` (keeps it zod-free, INV-7); do NOT import them from the root barrel inside action code. |
| `@s2s/soul2soul-shared/safe-app` (`safe-app.ts`) | `getManifest`, `LitService`, types + **the whole `cid-view/` surface** + `ConfigBuilder`/`AssetsBuilder`/`S2SIPFSMethods` | safe-app (**Vite**) | "no Lit/Lens/CCIP baggage" — the cid-view addition is deliberate (safe-app is its only consumer) |

## Canonical type catalog (single source of truth)

### Content-item types (NEW — identity/provenance, replaces old Lens-era types)

These types are the **single source of truth** for stored content items. They live in
`manuscript/types.ts` (not `protocol/types.ts`, which holds the implementation record, and not
`rendering/types.ts`, which is gone).

| type | file | shape |
|---|---|---|
| `S2SPublicContent` | `manuscript/types.ts` | digested public metadata: `specVersion, author(0x address), postType, mediaType, parent, position, publication, locale, creationDate(number unixts, record time of the genesis version), modifiedDate(number unixts, record time of this version), base?, tags[], attributes?(Record), plaintextHash` — a v1 item carries a single `createdAt` in place of the two dates, and never a `label`; a v2 item may carry `label?` (a public display name outside the digest — ADR-003) |
| `S2SContentItem` | `manuscript/types.ts` | **flat stored object** (storage layout v3): `public(S2SPublicContent), objectId, encryption(boolean), bodies(Record<string,string>)` — `bodies` holds one body per key holder, keyed by the key holder's name; `s2s` is the protocol PKP's and every item has it. A v1/v2 item stores a single `body` string instead. |
| `S2SContentBody` | `manuscript/types.ts` | what goes inside a body: `title, slug, content, custom?(Record), collection?(S2SCollectionDocument)` |

Key design decisions (from HANDOFF-content-item):
- **No discriminated union.** Both readings of a body are `string` (ciphertext when `encryption=true`, stringified JSON when `false`).
- **Authorship is the chain record.** The manuscript carries `public.author` (the author) and
  `objectId`; the publication module's `authorOf(genesis)` and the append's `Entry.author` are the
  authorisation, and in V0_2 the latest version's recorded `objectId` (`getLatestObjectId(genesis)`;
  latest only, no per-index getter) anchors the digest the press reads. The EIP-712 type list still defines the digest, so the public part is hashed field
  by field through it. One field is deliberately outside that list — `label`, on a v2 public part, absent from `S2S_TYPES_V2`. It changes neither the objectId nor the digest, both of which are the same bytes with it and without it. It is a display name for a listing, resolved by whoever displays the manuscript as `label ?? genesis` and never stored resolved. Nothing may depend on it — no gate, index, cache key or identity — and a relayer may rewrite it, which is why it stays outside the digest. The exception and its cost: [ADR-003](../../adr/ADR-003-label-is-unsigned.md). A second unsigned field needs its own ADR.
- **`specVersion` selects the struct.** A `'2'` envelope computes its digest under `S2S_TYPES_V2` with `creationDate`/`modifiedDate`; anything else under `S2S_TYPES` with `createdAt`, so a v1 digest still reproduces.
- **The body is outside the digest.** `plaintextHash` commits the plaintext instead.
- **`objectId` = EIP-712 digest** of `public`, available pre-upload, pre-CID. It is the item's identity; the chain records its CID and, in `S2SPublicationModuleV0_2`, its `objectId` per version, while the first version's digest is the genesis id; `getLatestObjectId(genesis)` reads only the latest version's id. An entry appended before V0_2 has no recorded `objectId` and is read unanchored.
- **`author` is the author's bare `0x` address**, not a `did` string. The address is the identity; any prefix around it is decoration, so there is none.
- **One body per key holder.** `bodies` is keyed by whose key it is: `s2s` is the protocol PKP's, and every item carries that entry. The layout leaves room for a publication with its own key to add its own ciphertext beside it, which changes neither the digest nor the chain record; only the press's entry is written today. The envelope is unchanged, so `objectId`, `plaintextHash` and the EIP-712 type hash are the same bytes as a single-`body` item's. Read it with `bodyForKey(item)` / `itemBodies(item)` (default key `s2s`), never `item.body`: a body-less item is `malformed-item`.
- **`tags`/`attributes`** live in the digested public part. **`title`/`slug`/`content`/`custom`** live in the body.

### Collection bundle types

A folder collection is one manuscript whose body carries a `collection` document. Nothing in
the digested envelope changes: `collection` is a body field, the EIP-712 structs do not name it, and
`plaintextHash` still commits the canonical body that holds it. The types live in
`manuscript/types.ts`; `manuscript/collection.ts` holds the constants and the pure expander.

- `COLLECTION_MEDIA_TYPE` — `'application/vnd.s2s.collection+json'`; the `public.mediaType` that
  marks a bundle.
- `COLLECTION_MANIFEST_FILENAME` — `'_collection.md'`; the file that turns a folder into a bundle.
- `S2SCollectionItem` — `key, title, slug, content, postType?, position?, parent?, locale?, tags?,
  custom?`. A member is outside the digest: the bundle's public part is digested once.
- `S2SCollectionDocument` — `slug, items[]`.
- `collection?` — on `S2SContentBody` and on the legacy `S2SBodyPlain`.
- `isCollectionContainer(body)` — true only when `body.mediaType === COLLECTION_MEDIA_TYPE`; never on
  the presence of a `collection` field, so a member carrying collection metadata does not expand
  into itself.
- `collectionMemberId(bundleId, key)` — `` `${bundleId}:${key}` ``, the render-time id of a member.
- `expandCollection(bundle)` — a non-container passes through as a one-element array; a container
  with no items gives `[]`; a null or undefined bundle gives `[]`. An expanded member carries no
  `objectId` or `plaintextHash`.

### Identity modules (NEW)

| module | file | exports | role |
|---|---|---|---|
| `identity/` | `sign-content.ts` | `buildContentItem`, `computeObjectId`, `SafeSignatureSigner`, `noOpEncrypt` | Produce an S2SContentItem from raw inputs: body hash, objectId, encryption |
| `identity/` | `verify-content.ts` | `verifyBodyHash`, `verifyPlaintextHash`, `resolveLatest`, `getHistory`, `authorAddress`, `VersionRecord` | Verify a body hash + resolve append log |
| `identity/` | `jcs.ts` | `jcs`, `keccakOfJson` | RFC 8785 canonical JSON + keccak256 |
| `identity/` | `author-address.ts` | `authorAddress`, `accountAddress` | `authorAddress`: the bare lowercase address an author value names — the one reader-side tolerance for the retired prefix. `accountAddress`: the address a page identity names — a CAIP-10 account id strips to its address (case kept), a bare address passes through, a pre-change prefixed value goes through `authorAddress()` |

An item pinned before author became the bare address carries `did:ethr:0x…` in `public.author`.
`authorAddress()` strips that prefix before comparing, so those items still verify and render.
Nothing writes the prefix; when no readable item carries it, the module goes.

### Legacy types (DEPRECATED, keep for action compatibility)

| type | file | shape (abbrev) | status |
|---|---|---|---|
| `S2SBody` | `manuscript/types.ts` | **discriminated union**: `S2SBodyBase` + `S2SBodyPlain` (`encryption: false`, `content`, `title`, `slug`, `custom?`) / `S2SBodyEncrypted` (`encryption: true`, no plaintext fields) | 🔸 Lens-era — superseded by `S2SContentItem` (`manuscript/types.ts`). Actions still use it. |
| `S2SPublicContent` | `content/types.ts` | Lens-era shape (`creationDate`, `modifiedDate`, `language`, ...) | 🔸 Deprecated — replaced by the V1/V2 shapes in `manuscript/types.ts` |
| `S2SContentItem` | `content/types.ts` | empty extension of Lens-era `S2SPublicContent` | 🔸 Deprecated — no purpose |
| `S2SContentInfo` | `metadata/types.ts` | provenance metadata for rendered HTML (`author.address`, `publisher.address`, `publisher.safe` (unwritten), `publisher.url`, `contentGenesis`, `objectId`, `contentCid`, `plaintextHash`, `mediaType`, `specVersion`, `licenseContract`, `isBasedOn`) | 🟢 Still active — rendered provenance is separate from stored content item |

On the page, the author identifier is a JSON-LD `PropertyValue` node naming a CAIP-10 account id: `propertyID: 'CAIP-10'`, `name: 'Safe smart account'`, `value: 'eip155:8453:<authorSafeAddress>'`. The address is emitted as the item carries it, case included, and the chain id is Base mainnet (8453). The `publication` node carries one identifier of the same form, naming the publication Safe (the Safe that owns the ENS name) rather than the render signer, and a `name` holding the publication's ENS name; `name` is omitted when the publication name is empty, the identifier is not. The key was `publisher` before; old pages keep it, and nothing reads the emitted term. The two-value `address` / `address:safe` form is retired, and so is its input: `publisher.safe` is retained in `S2SContentInfo` with no writer, so the type is what it was. A reader takes the identity from whichever PropertyValue on the author node names an address, through `accountAddress()`, so the term is never load-bearing: an old page and a new one read as the same address.

### Active types (unchanged)

| type | file | shape (abbrev) |
|---|---|---|
| `S2STemplateData` | `rendering/types.ts` | render-time view: `id, controller, tags, parent(number), language, position(number), encrypted(string), postType, publications[], collections?, path, base?, custom, content, creationDate, modifiedDate` |
| `S2SCollection` | `publication/types.ts` | `filters?, sortBy?, sortDirection?, slug` |
| `S2SRipple` | `publication/types.ts` | `origins[], destination, reference, query?, filters?, trigger_filters?` |
| `S2STemplateConfig` | `publication/types.ts` | `reference, file(string\|null), path(string\|null), collections?, filters?` |
| `S2SJob` | `rendering/types.ts` | `id, templateConfig, path?, templateData?, html, sourceId?, collectionKey?, revoked?` |
| `S2SManifest` | `protocol/types.ts` | `version, gateway, ensRegistry, ensRecords, publicationFactory, recordsFactory, moduleFactory, publicationModule?, pkp(eth address string), litActions{prep,render,update,maintainCache?,repointArchive?,encrypt?,decrypt?}, capabilities?{unsignedRender?,offerPreview?}` |
| `S2SPublicationConfig` | `publication/types.ts` | `assetsCid, contract, dataGateway, mapping, name, templateCid, localePaths?, domain?, aliases?` |
| `S2SPublication` | `publication/types.ts` | `name, owners[], authors[], contract?, configCid?, feed?, devRepository, branch` (← GitHub repo+branch for templates/assets) |

## Module map (services)

| module | role | notes |
|---|---|---|
| `protocol/` | `getManifest` (viem), `getRecords`, `getProtocolControllerAndModules`, `predictPublicationModule`, constants | **read-side counterpart of the in-action `libs/protocol.factory.ts`** — same manifest document (INV-2), different stack (viem vs ethers). `getManifest` reads one versioned document and validates it with `manifestSchema`; it resolves no modules. The CREATE2 prediction (`predictPublicationModule`, newest implementation then older ones, capped) and the Safe's `NAME()` scan live in `authoring/publication.ts :: resolvePublicationModules`, which tries the prediction first and falls back to the scan. `getProtocolControllerAndModules` is scan-only because it runs before the records are read. Has the `dev`→`dev.soul2soul.eth` branch (GAP-8, vestigial). Holds `S2SManifest`; the manuscript's own types are in `manuscript/types.ts`. |
| `authoring/` | pure, host-agnostic authoring helpers: note parse, tags, links, revoke path, collection, publication resolution | `resolvePublicationModules` is the prediction-first module discovery; consumed by `author-cli`. neutralpress keeps its own predictor-plus-scan (`publication.service.ts :: getModuleAdresses`). The pure author tree model moved to `tree/` and is re-exported here for existing root-barrel imports. |
| `tree/` | **action-safe pure author tree**: `tree.ts` paths, node formats, `buildAuthorTree`/`readAuthorTree`; `cid.ts` CID v0/v1 codec; `cbor.ts` `decodeDagCbor`; `car.ts` `parseCarV1`/`parseAuthorTreeCar`; `resolve.ts` `resolveAuthorTreeBranch`/`resolveAuthorTreeBranchFromCar` | Exported from both the root barrel and `./lit-actions` (INV-7). CAR resolver reads bytes/structure only: root- or branch-root CAR, optional `expectedRoot`, validated node/link formats, raw block bytes exposed, item leaf blocks never DAG-CBOR-decoded. Consumed by author-cli through the root barrel and available to protocol actions. |
| `rendering/` | `renderwithLitActions` (client orchestrator: prep→single→update) + helpers + **action-io schemas** + `durability` | drives the pipeline; takes a `RenderMode` (`dev`/`preview`/`publish`) and routes each stage to the runner or Lit, refusing `preview` without `capabilities.unsignedRender`. Zod schemas (`s2sContentItemSchema` etc.) remain in action-io.ts; the content-item types are in `manuscript/types.ts`. `backupRenderCids` backs up the publish root and archive. |
| `gates/` | the gate rules: `canPublish`, `canPublicationAuthor`, `canAuthor`/`canAuthorVerdict`, `canRead`, `canReview`, `canPreview`, `canReset`, `isOutOfForce`; `GateProof`/`ProofVerifier`/`GateRead`; module resolution | reads are injected; no key, no provider, no write. `canPublicationAuthor` reads the publication module's `authorOf(genesis)` and verifies the proof, with no drafts log or Safe-module read; `canPreview` reads `canReview`/`hasAgreement`/`hasOffer`; `canRead` asks the publication's `canRead`; `canReset` asks only the publication Safe's proof. The action adapter is `press/actions/src/libs/gates.ts`. |
| `lit/` | `LitService` (Chipotle REST client), `actions/types` (action I/O), `compactAction` | `LitService` base URL = `api.chipotle.litprotocol.com/core/v1` (prod) / `api.dev…` (dev); `X-Api-Key`; `poolKeys` map (poolId→usageKey). No action code ships from here: the encrypt and decrypt actions are built in `src/press/actions`, registered on Lit by CID, and named as CIDs in `LitService` config (`actions.encrypt`, `actions.decrypt`); `LitService` fetches the bundle by CID from its configured IPFS `gateway` and posts it as `code`, hashing the fetched bytes with `/get_lit_action_ipfs_id` first and refusing unless that equals the requested CID (a gateway is not trusted to choose what runs beside the PKP). Backs `swap-action`/`deploy-group`/`update-protocol` |
| `publication/` | `config-builder` (`ConfigBuilder`: GitHub repo→config), `types`, **`validation` (zod)** | validation schemas live here (client-side); `bodySchema` mirrors the deprecated `S2SBody` |
| `contracts/` | ABIs: `ens`, `records_module`, `safe_factory`, `safe_implementation` | the ABI source of truth |
| `ens/` | ENS abi + helpers (namehash, node) | shared `node` convention (INV-6) |
| `ipfs/`, `pin/` | IPFS add/cat/dag + pinning | client-side counterpart to in-action `ipfs.factory` |
| `metadata/` | `S2SContentInfo` type (+ client-side provenance helpers) | signing itself is in the action (`render/metadata.ts`, INV-5) |
| `manuscript/identity/` | **NEW** — sign-content, verify-content, JCS canonical JSON, author-address | EIP-712 digest construction and body-hash verification. `buildContentItem` computes the body hash, the objectId and the encryption from raw inputs, given the author address. The Lit action-auth signature stays in `SafeSignatureSigner`. |
| `signature/` | ERC-1271 Safe signatures: `safeMessageHash`, `signSafeMessage`, `verifySafeSignature`, `SAFE_1271_MAGIC`, `IS_VALID_SIGNATURE_ABI` | hashing via viem; signing and reads injected, so no key material or RPC client. Used by the gate proof verifier and the author-safe signers. |
| `helpers/` | `withRetry`, `callWithTimeout` | |
| `rpc.ts` | RPC helpers | |
| `cid-view/` | **NEW** — the unified "all CIDs a publication uses" inventory + per-CID retrievability monitoring (dedicated section below) | exported wholesale via the `./safe-app` entry; collectors + coordinator + parser + ipfs-check client |
| `filecoin/` | **NEW** — `FilecoinStorage` (Synapse + filecoin-pin CAR builder): upload/retrieve/delete/terminate, `uploadWithMinCopies`, `estimateMonthlyCost` | entry `@s2s/soul2soul-shared/filecoin`; browser CAR builder injected by the consumer (safe-app `src/filecoin/car-builder.ts`) |

## cid-view — the publication CID inventory + retrievability monitoring (NEW)

A sub-package under `shared/src/cid-view/`, exported wholesale via the `@s2s/soul2soul-shared/safe-app`
entry (safe-app is the only consumer so far). It answers two questions for a storage operator:
**every CID a publication uses** (deals/offers + version history, config/templates/assets, the site
tree, the archive) and **which platforms currently hold a copy of each** (kubo / pinata / filebase /
filecoin). Built 2026-10-08→10-11 (the worktree index was retired with `brain/`, see git history): T1 collectors → T2 incremental
coordinator → T3 safe-app SWR cache → T4a retrievability core → PR #126 parser → #127–#129 Type
column + chips + health buckets → #130 resume/persist → #131 exclude-version-CIDs.

| file | role |
|---|---|
| `types.ts` | canonical **zod-free** types (INV-7 discipline): `CidCategory` (13 values), `CidEntry`, `CidViewSummary`, `CidViewMeta` (incremental baseline), `PublicationCidView`, `DealRead`, `VersionRead` |
| `context.ts` | `CidViewReadContext` — transport-agnostic read contract: `getDeals`/`getOffers`/`getVersions`(+`getVersionsRange`)/`getConfig`/`getEnsText`/`dagGet`/`ls`/`cat` |
| `adapter.ts` | `createCidViewContext(deps)` — thin 1:1 delegate factory; the consumer (safe-app) supplies chain/IPFS transports |
| `deals.ts` | deal/offer/version collector + `DealCidSnapshot`/`dealFingerprint`/`collectDealCidsIncremental` (fingerprint fast-path → 0 version calls when unchanged; per-genesis count+tail diff; revoked-history retention) |
| `config.ts` | config/template-DAG/assets collector (`configCid` → `templateCid` DAG → `assetsCid` unixfs tree walk, depth/entry caps) |
| `tree.ts` | site tree + archive collectors (`contenthash_wrapped` via `decodeContenthashWrapped`, ENS `content_cache_<pub>` archive JSON → `archive-item` CIDs). An archive entry's `role` is best effort and takes the first non-blank of: the item's public `label`, a legacy public `title` (no item carries it now; the title is in the ciphertext), the entry's `item.title`, then the entry's own `title`. |
| `coordinator.ts` | **composition root** — `buildPublicationCidView(ctx, pub, {prev})`: COLD (all four collectors, stable merge order + cross-collector dedupe) vs INCREMENTAL (when `prev.meta.complete === true`, per-layer root-diff/reuse, zero version/RPC calls on unchanged layers); attaches the `meta` block; self-heals to cold on incomplete; validates via `parsePublicationCidView` |
| `retrievability.ts` | per-CID retrievability core (T4a): `RETRIEVABILITY_SOURCES` (kubo/pinata/filebase/filecoin), `CidRetrievabilityStatus` + `CheckState` (ok/no-providers/inconclusive/not-served/failed), `RetrievabilityReadContext.hasCopy`, `checkCidRetrievability` (fail-open per source, capped concurrency, clone-merge into `prev`), `cidsFromView`, `filecoinBackedCidsFromView`, `orderByCopiesAscending`/`orderByStaleness` (never-checked-first, stable) |
| `retrieval-parser.ts` | **ipfs-check `/batch` NDJSON parser** (PR #126) — pure, no fetch/zod (INV-7). `parseRow` → `ParsedCidRetrievability` (per-platform flags, copies 0–4, provider totals, error); `classifyProvider`; `parseBatchNdjson`; `aggregateRetrievability` (category rollups + missing/single-copy CID lists); `toCidRetrievabilityStatus` bridge. `FILECOIN_SP_HOSTS` (8 known SP gateways, mirrors `BROWSER_USABLE_PROVIDERS` in `filecoin/`) drives the filecoin flag |
| `ipfs-check-client.ts` | the ONLY network surface in cid-view (INV-7): `checkBatch` (POST /batch, streamed NDJSON line-by-line), `statusFromCheckLine` (classifies each provider probe serves/missing/unreachable → CheckState; inconclusive/failed keeps last-known result and does NOT advance freshness), `checkRetrievability` (chunked orchestration, merges into `prev`, persists via injected `IpfsCheckBatchCache`, fail-open, rethrows only on abort). Endpoint `https://ipfs-check.transport-union.dev` |
| `validation.ts` | zod schemas mirroring `types.ts` exactly: `cidCategorySchema`/`cidEntrySchema`/`cidViewMetaSchema`/`publicationCidViewSchema` + `parsePublicationCidView`; `parseCidRetrievabilityMap` (localStorage retrievability map) |
| `index.ts` | barrel |

Classification rules (empirical — do not invent others): served = Bitswap.Found OR HTTP.Found;
kubo by agent (`/kubo|go-ipfs/`), pinata/filebase by host string, filecoin by Addr-host ∈
`FILECOIN_SP_HOSTS`; a non-array `result` (e.g. MutableResolution for a non-CID) = no providers
(note the deliberate divergence: `parseRow` treats it as a hard error, the client's
`statusFromCheckLine` as `no-providers` — see the files). `FILECOIN_SP_HOSTS` and
`BROWSER_USABLE_PROVIDERS` must stay in sync.

### heal — pin a remote CID everywhere (NEW, 2026-10-11)

A sibling sub-package under `shared/src/heal/`, exported via the `@s2s/soul2soul-shared/safe-app`
entry (and the root barrel for other esbuild consumers). Given a CID already living on the remote
kubo node, spread it over a provider array so a copy is guaranteed across kubo ("remkubo"), pinata,
filebase and 2× filecoin.

| file | role |
|---|---|
| `heal.ts` | `HealProvider` (kubo/pinata/filebase/filecoin), `HEAL_PROVIDERS` default array, `HealConfig`, `HealFilecoinUploader`, `HealResult`/`HealOutcome`; `healCid(cid, config, providers?, {concurrency?})` — concurrency-limited (default 2), **fail-open per provider** (a throwing provider records its error and the rest still run; `healCid` never rejects), returns `ok`/`partial` + a `sources` map the UI flips availability dots from. kubo = `POST {source}/api/v0/pin/add` (Bearer kuboToken); pinata + filebase reuse the `pin/index.ts` `pinCidFromRemote` primitive; filecoin = injected `HealFilecoinUploader` (ok iff `copyCount >= 2` — the "2x filecoin" guarantee). Transport-agnostic (fetch + AbortSignal + performance only, no new deps, INV-7-safe). |
| `index.ts` | barrel |

## The validation module (directly relevant to the testing plan)

`publication/validation.ts` defines the **zod** boundary validators: `bodySchema` (internal),
`mappingSchema`/`publicationConfigSchema` (internal), and `validateBody`/`validateMapping`/
`validateConfig`/`validateProtocol`. The design shapes it imports — `collectionSchema`,
`templateConfigSchema`, `rippleSchema` — live in `publication/schemas.ts`; `jobSchema` lives in
`rendering/schemas.ts`. `validateProtocol` parses a manifest with `protocol/schemas.ts ::
manifestSchema`. These are client-side only; `lit-actions.ts` comments them out so they never enter
the action bundle (INV-7 / the "zod is overkill in actions" decision).

`rendering/action-io.ts` exports the content-item schemas: `s2sPublicContentSchema` (the v1/v2
union), `s2sPublicContentSchemaV1`, `s2sPublicContentSchemaV2`, `s2sContentItemSchema`,
`s2sContentItemSchemaV3`, `s2sContentBodySchema`, `authorAddressSchema`, plus the per-action I/O
schemas. `s2sContentItemSchema` is a union over the two storage layouts — the v3 `bodies` branch
first, then the single-`body` branch — and rejects an item that carries both.

**2026-08-06:** `EvmUpdateActionInputSchema` (and the `EvmUpdateInput` interface in
`lit/actions/types.ts`) gained an optional `remove: { path: string; replacedBy?: string }[]` field —
the update action's stale-path-removal input (slug renames / revocations). The compile-time sentinel
`_AssertEvmUpdateInputMatches` (interface ↔ zod-inferred) still resolves to `true`. Semantics live
in SPEC-protocol-actions A3. `SingleData` and `SingleActionOutputSchema` carry the same optional
`remove` so the render action can return slug-change removals (SPEC-protocol-actions A2);
`renderwithLitActions` merges them into the update action's `remove` input (SPEC-author-publishing).

`bodySchema` in `publication/validation.ts` is now **only for backward-compatibility with the
S2SBody-driven actions** — new content-type validation should use `s2sContentItemSchema`.

## Invariants this component preserves

INV-2 (`getManifest` document shape — keep in sync with the in-action copy), INV-5 type
(`S2SContentInfo`), INV-7 (the `lit-actions` entry stays runtime-free). Canonical shapes here back
INV-6/8/11 etc. in the consumers.

**NEW INV-append:** The publication/records contract gates every append after the first to the genesis author, verified against the author address recorded in the genesis entry. This is the existing author/publication gate, extended to guard appends.

## Local gotchas / gaps

- **Two `getManifest`** (here viem; action ethers) — same document shape, different stack; must
  co-evolve (INV-2). The viem one validates with `manifestSchema`; the action one validates by hand,
  because zod cannot enter an action bundle. Neither compares the document to `VERSION()`: the
  manifest module carries no version of its own, and the document names its own `version`. The
  current read checks that the returned pair agrees; a named read checks that the document's
  `version` equals the one asked for. The `dev` branch here is vestigial (GAP-8).
- **PKP is one string** — `S2SManifest.pkp` is the PKP's eth address. The pre-Chipotle
  `tokenId`/`publicKey` fields are gone (GAP-11).
- zod exists client-side but not in actions — *by design*, not a gap.
- **Two content-type systems coexist** during migration: the old Lens-era S2SBody/S2SPublicContent
  and the new S2SContentItem (`manuscript/types.ts`). Actions still use the old; the identity modules
  use the new. Existing code not yet migrated.
- **contenthash codec homed here (GAP-14 — RESOLVED 2026-10-11).** `shared/src/ipfs/contenthash.ts`
  owns `parseCID` / `decodeContenthashWrapped` / `encodeContenthashWrapped` / `toPreviewLabel`,
  exported from BOTH the zod-free `lit-actions` entry (INV-7 — action libs such as
  `protocol/actions/src/libs/ipfs.factory.ts` import it from there) and the root barrel (safe-app
  `src/lib/contenthash.ts`). The old `contenthashToIPFS` trapped in `protocol/actions/src/libs` is
  gone; `cid-view/tree.ts` consumes `decodeContenthashWrapped` from here.
- **`isBasedOn` removed** from the new content-item shape. Edit history is the contract append log.
  Cross-document derivation is deferred.
- **No `license` field on the new content-item.** The permission model is the access gate —
  encryption on/off plus on-chain decrypt conditions. A declarative legal license would be
  unenforced text beside an enforced mechanism.

## Safe-to-change vs do-not-touch

- 🟢 add services/helpers behind `index.ts`; extend zod schemas (both old and new); add ABIs.
- 🟢 migrate action code from S2SBody to the new S2SContentItem (incremental).
- 🟢 extend `cid-view/` (new collectors, new retrievability sources/fields) — keep the INV-7 purity
  split (pure parser vs the single network client) and mirror any new zod schema in `validation.ts`.
- 🔴 add runtime/Node deps to `lit-actions.ts` (breaks INV-7 bundling); change the `getManifest`
  document shape without mirroring the action copy (INV-2); fork the canonical types further.
- 🔴 change the ipfs-check classification rules (served/agent/host semantics, `FILECOIN_SP_HOSTS`)
  without re-validating against the live endpoint; break the parser↔client purity split; diverge
  `statusFromCheckLine` from `parseRow`'s non-array-`result` semantics without updating both.
- 🔴 change the `encryption` field treatment (the new flat shape's `boolean` vs the old
  discriminated union) without updating both the identity modules and the action-io schemas.

## Test seams

- **New tree tests (`shared/src/tree/*.test.ts`):** pure CAR v1 varint/header/block round-trips and malformed inputs; DAG-CBOR decode including tag 42 links and bad inputs; `buildAuthorTree` nodes encoded as dag-cbor into a test CAR, branch resolution from root and branch-root CARs, `expectedRoot`, missing/malformed nodes and links, duplicate keys, cycles, and opaque item leaf blocks retrievable by CID. `lit-actions.test.ts` asserts the action entry exports the tree/CAR API; `action-entries.test.ts` keeps the entry graph free of action-build externals.

- **Shared has its own vitest suite** (`pnpm -C shared test`): `cid-view/` (~2,900 lines:
  retrieval-parser 495, ipfs-check-client 388, coordinator 678, deals 864, config 249, tree 382,
  retrievability 312, adapter 89), plus `gates/`, `signature/`, `rendering/durability`,
  `rendering/sequence`, `manuscript/identity`, `protocol/`, `publication/`, and the action-entry
  graph. Consumer builds still exercise the compiled result, and the right place to assert a
  consumer's use of shared is that consumer's boundary test.
- **NEW test seam (cid-view):** fake `CidViewReadContext`s drive the collectors + coordinator; fake
  fetch streams drive the ipfs-check batch client; the parser is pure. The safe-app
  `s2s-cid-view-section` / `s2s-storage-tab` component tests exercise the same contracts through the
  app's `lib/cid-view/` wiring.
- The zod schemas **are** the boundary fixtures — assert real `getManifest`/`getConfig`/
  `fetchById` outputs parse against them at the consumer that calls them; the first failure names the field.
- **NEW test seam:** `identity/jcs.ts` is pure — unit test deterministic JSON + keccak round-trips.
- **NEW test seam:** `identity/sign-content.ts` + `verify-content.ts` can be tested as a
  sign→verify round-trip with a known test key.
- The zod schemas mirror the type shapes precisely (discriminated union for `bodySchema`,
  flat for `s2sContentItemSchema`).
- `renderwithLitActions` is the integration entry: drive it in `dev` mode through the Bun runner
  (same path as the free mode) for the prep→single→merged sequence test (SPEC-protocol-actions seams).