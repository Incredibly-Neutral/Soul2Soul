# SPEC-author-publishing — neutralpress (publication lifecycle, content authoring, render triggering)

> **Parent:** [SPEC-author](SPEC-author.md) — the authoring front door. Basis sibling:
> [SPEC-author-identity](SPEC-author-identity.md) (`oxo-core`), which this package runtime-depends on.
>
> **Audited against live code:** 2026-12-18 for the slug write-back contract; 2026-12-14 for the
> preview/publish link and the `remove[]` contract (revoke and slug change); 2026-08-03 otherwise
> (partial 2026-08-06 for the frontmatter `slug` override).
>
> Component spec for `neutralpress/` — the Obsidian plugin for **publication lifecycle, content
> authoring (encryption is parsed but not performed here — see Publish), and render triggering**.
> Read **SPEC-00** first; types from **SPEC-shared**.
> Runtime-depends on **SPEC-author-identity** (`oxo-core`). The richest front-end — it wires authoring to
> the publish pipeline (SPEC-protocol-actions) and deploys the per-publication contracts
> (../SPEC-publication.md, ../SPEC-contracts-ens.md). Follows SPEC-00 §7.
>
> Invariants touched: INV-1 (passes the action-auth signature), INV-2/INV-4 (`getManifest`, module
> discovery), INV-8 (holds/passes the `litUsageKey`), the **cross-chain same-address** Safe
> requirement (implemented here), and Q5 feed-per-publication.

## Responsibility

Owns the **publishing workflow**: create a publication (Safe×2 + ENS subdomain + modules + Lens feed
+ config), author notes (parse → canonicalise → upload to Kubo → append with `makeOffer`; the encrypt step is
not wired — see Publish), and **trigger the render pipeline**. Delegates identity/wallet to `oxo-core`
and rendering/signing to the Lit Actions.

## Runtime context

Obsidian plugin, **esbuild**-built. Depends on `oxo-core` — `initializeOxo()` waits up to 10s for
`app.plugins.plugins["oxo-core"]`, then reads the active user, `initChains(["ETH_MAINNET","BASE"])`,
and `getManifest(dev, L1, L2)`. No active oxo user → init stops.

## Boundary interfaces

**Consumes (from `oxo-core`):** active `IOXOUser` (signer/EOA, author Safe), per-chain
`PermissionlessSafeService` (L1/L2), `lit`, `lens`, `pinata`, and `oxo.settings.litUsageKey`.
**Consumes (chain/Lens):** ENS registry, NameWrapper, the publication modules, Lens.
**Produces:** a deployed publication (Safe×2, ENS subnode, both modules enabled, Lens feed, config
CID, records); appended versions (`makeOffer`/`retract` txs on the publication module);
render-pipeline invocations.

## Shared surface consumed (bundled into the esbuild output)

Entry point: **`@s2s/soul2soul-shared`** (full index). Imports: `getManifest`,
`S2SManifest`, `S2SPublication`, `buildContentItem`, `noOpEncrypt`, content
type `S2SContentItem`, **`renderwithLitActions`** (the orchestrator),
**`runFilecoinLeg`** (Filecoin durability-leg runner: lifecycle logging + timeout +
`onFailure` callback — relocated from `publication/filecoin.ts`, see SPEC-shared), and the
new-publication surface **`newPublicationSafe`** + **`buildNewPublicationDeps`** (deps
assembly, see below) + **`createL1Runner`/`createL2Runner`** (oxo→`TxRunner` bridge,
relocated from `publication/tx-runner.adapter.ts`). This is the package that drives the
pipeline, so most of shared's *orchestration* surface lands here — but nothing Lens-shaped: the only
Lens call left in the package is `lens.createFeed` (the `config`-build step of new publication), and
the durability tail is `ipfs.backupToProviders`, not a shared pin helper.

## Sub-component map (from FLOW.md Component Index)

| path | role |
|---|---|
| `main.ctrlr.ts` | `MainController` — `newPublication`, `proposeContent`, `publishContent`, `revokeContent`, `renderCalls`, `initializeOxo` |
| `publication/publication.service.ts` | `PublicationService` — init, L1/L2 Safe instances, `getModuleAdresses` (the factory's predicted module when the Safe lists it, then `NAME()` discovery, INV-4), `makeOffer`/`retract`, `getMultiSig` |
| `publication/new.ts` | `newPublicationSafe` — thin obsidian/oxo glue: reads plugin/oxo settings + private key + lens, injects protocol ABIs, calls shared `buildNewPublicationDeps` + shared orchestration |
| `publication/new.modal.ts`, `ui/revoke.modal.ts` | UI: new publication, revoke |
| `publication/ens.ts` | `isAvailableEnsName`, `getPublicationMultiSig` |
| `content/content.ctrlr.ts` | `parseNote`, `publishContent` (builds the item and its digest) — `encryptContent`/`storeNoteOnLens` do not exist; both names survive only in comments |
| `content/images.ts` | image distribution |
| `preview.ctrlr.ts` | preview rendering |

## Key flows (condensed from FLOW.md)

- **New publication** (`newPublicationSafe`): salt = `"publication_safe_"+name` → `connectToFreshSafe`
  on **L1 and L2 (same salt ⇒ same address)** → **L1** `registerSubdomain(subdomain, addr1)` →
  **L2** deploy `S2SRecordsModuleV0_1` + `S2SPublicationModule(authors)` → `enableModule`×2 → verify
  (poll ≤20×) → `uploadConfig` → `lens.createFeed` → set records (name/config/repo/branch/feed) →
  add owners + **remove temp creation signer**. Long async background job.
- **Publish** (`proposeContent` = upload intent, `publishContent` = publish intent → `runIntent` →
  `publication/publish.ts publishToPublication`): `parseNote` → `{contentId, encryption, title, slug,
  label, content, summary, custom}` → **no encryption step**: `buildContentItem` is passed
  `noOpEncrypt` (`content.ctrlr.ts:291`), so the body is stored as a plain JSON string and
  `S2SContentItem.encryption` comes out `false` — `shared/src/manuscript/identity/sign-content.ts` derives
  the flag from the encrypt function's identity, not from the frontmatter (which `parseNote`
  parses into `encryption` and nothing here acts on) → `uploadToKubo(item, kuboUrl)` →
  `makeOffer(objectId, cid)` (the single append+deal tx in V2 — no separate grant tx) → if
  rendering, `renderCalls(... litUsageKey ...)` → **fire-and-forget** `backupToProviders`
  (filebase/pinata pins + `runFilecoinLeg` → `uploadJson(item, [pubSafe, authorEoa], 'article')`,
  whose CID mismatch surfaces as an `onFilecoinMismatch` Notice). Durability never blocks the flow.
- **Licensing:** `grantLicense`/`acceptLicense`/`revokeLicense` exist on the module contract, but
  neutralpress has no call site for any of them — the deal is recorded by `makeOffer` and the read
  gate is `hasAgreement`, not a license.

## Invariants this component preserves

- **Cross-chain same-address (implemented here):** the same CREATE2 salt yields one address used as
  the ENS subnode owner (L1) and the module host (L2). **Critical assumption:** identical Safe
  factory + initializer on both chains, or `publicationAddress1 != publicationAddress2` and the
  L1-owner/L2-modules split breaks (SPEC-contracts-ens topology). Worth an explicit equality assert.
- **INV-1:** passes the author Safe's action-auth signature into `renderwithLitActions`: `signature`
  from `PermissionlessSafeService.signMessage('lit actions auth')` — a packed Safe signature over
  the `SafeMessage` of `hashMessage('lit actions auth')` — with the author Safe as `signer` and
  `signatureScheme: 'erc1271'`. The gates verify it with the Safe's `isValidSignature`. The append
  records authorship on chain: the first append sets the genesis author, later appends name the same
  Safe.
- **INV-2/INV-4:** `getManifest`; `getModuleAdresses` takes the factory's predicted module when the
  Safe lists it, then falls back to the `NAME()` scan.
- **INV-8:** holds the `litUsageKey` (oxo settings) and passes it to render. Not to encrypt —
  nothing here encrypts (see Publish).
- **Q5 feed-per-publication:** `lens.createFeed` per publication; content posted to that feed.

## Local gotchas / gaps (incl. single-source-of-truth violations)

- **Duplicate config path (RESOLVED 2026-10-17):** the neutralpress `publication/config.ts`
  (`uploadConfig`/`getTaskConfig`) duplicate was deleted; config-shaping now lives only in
  safe-app's `ConfigBuilder` (no diverging neutralpress copy remains).
- **Duplicate ABIs (RESOLVED 2026-10-17):** the neutralpress `protocol.abi.ts`/`publication/abi.ts`
  copies were deleted — ABIs now come only from `shared/contracts` + `protocol/contracts`. Lens is
  called via `oxo.ctrlr.lens` (0xobsidian-side, commented-out — see SPEC-author-identity); reconcile
  whether lens is fully dead across the authoring path.
- **`litUsageKey` in plugin settings** with a `// hardcoded?` note — it's the INV-8 group credential
  that authorizes execution; treat its provisioning deliberately (and it's a secret at rest like the
  author key — low stakes per SPEC-author-identity, but it gates publishing).
- **Publication creation is a long multi-step background job** (Safe×2, ENS, modules, enable, verify,
  config, feed, records, owners, remove-temp-signer). Partial failure leaves a half-built publication;
  the **remove-temp-signer** step is especially delicate (lose it wrong → lockout). Needs idempotent
  re-run / recovery story.
- **`genesis` ⇄ frontmatter contract:** the note's genesis/objectId (bytes32) is written back
  to frontmatter as `genesis` (the Lens post-id era is over — `content.ctrlr.ts:326`
  writes `genesis = objectId`); the render pipeline fetches by it as a genesis (`prep`
  `fetchById`→`getLatest(bytes32)`). Don't break this round-trip — a non-bytes32 value breaks ABI
  encoding at `getLatest`.
- **Encryption ⇄ frontmatter contract:** `publishContent` writes `encrypted` on every publish with the
  state the publish produced — `item.encryption`, the flag that drove the body, not a second
  read of the note. Written as a real YAML boolean, never the string `'false'` (truthy, so it would
  encrypt the next publish). The value records the last publish; the author edits it to change the
  next one. `parseNote` reads `encrypted` first, then the pre-rename `encryption`, so an old note
  keeps its state; only the new key is written, and the write-back deletes `encryption`. The
  published item's own field stays `encryption` on `S2SContentItem`.
- **`label` and the two hosts' digests.** neutralpress's `parseNote` keeps its own `knownKeys`
  set instead of importing shared's `KNOWN_FRONTMATTER_KEYS`, and both list `label`, so the key
  stays out of the `custom` bag and `publishContent` passes `label: parsed.label ?? undefined`:
  a labelled note hashes the same body it would without one. In shared the label is a public,
  unsigned display name: trimmed, blank or non-string resolving to none, absent from
  `S2S_TYPES_V2` so the digest does not cover it (ADR-003). Do not read the two hosts as agreeing on
  an objectId, though — they already build different public parts. The CLI passes `base: parsed.slug`;
  neutralpress passes no `base` at all and the signing view fills `''`, so the same note has a
  different objectId through each host, `label` or no label.
- **Slug freeze and write-back:** `content/content.ctrlr.ts:parseNote` reads `frontmatter?.slug`
  and uses it in preference to `slug(title)`; `slug` is a known frontmatter key and stays out of
  the `custom` bag. On publish, `publishContent` writes `parsed.slug` to frontmatter under `slug`
  as a YAML string when the note has no non-empty string `slug` and the derived slug is non-empty.
  The check-and-set runs inside `processFrontMatter`, reading the fresh file frontmatter rather
  than the metadata-cache snapshot, so a manual edit still wins even before Obsidian re-indexes,
  and an existing slug is never overwritten. The stored slug therefore survives later title
  changes. The chosen slug propagates as `body.slug` through the pipeline into the Lit render
  action's `createPath` (which interpolates `{slug}`). A changed `slug` frontmatter therefore moves
  the page to a new path; the render action detects the change and emits a `remove[]` entry for the
  old path (see next).
- **`remove[]` on revoke and on a slug change:** the update action accepts
  `remove?: { path; replacedBy? }[]` to delete stale MFS paths. `revoke.ts` builds the entry from
  `revokedPathFor(slug, locale, localePaths)` and passes it to `renderCalls`, so a revocation
  removes the page from the rendered tree. On a slug change the render action returns
  `{ path: oldPath, replacedBy: contentId }` in its output, and the orchestrator merges it into the
  update action's `remove[]`. Cross-ref SPEC-protocol-actions A2/A3.
- **Preview and publish links use their gateways.** `render/render.helper.ts` builds the preview
  link as `https://${toPreviewLabel(res.cid)}.preview.transport-union.dev${pagePathFor(res.path, res.cid)}`
  (CIDv0→v1 conversion and a root-absolute path joined to the result), and the publish-time links
  as `https://${publication}.link${pagePathFor(res.path, res.cid)}`.
- `tasks/migration.md` present → active migration; treat some paths as in-flux.

## Safe-to-change vs do-not-touch

- 🟢 UI/modals/notices, preview, note parsing details, dead-code/dup removal (into shared).
- 🔴 the Safe creation **salt** (cross-chain address determinism); module `NAME()` discovery (INV-4);
  the action-auth signature passed to render (INV-1); the `content_id` frontmatter round-trip; the
  frontmatter `slug` override → `body.slug` → `createPath` contract (a changed slug moves the page
  path and must pair with a `remove[]` entry); the remove-temp-signer / owner-handover sequence.

## Test seams

- `parseNote`: note (`.md`/`.base`) → `{contentId, encryption, title, slug, label, content,
  summary, custom}` is the cleanest unit test (pure-ish) — fixture notes, assert the split.
- **No encrypt↔decrypt round-trip to test here:** nothing in this package encrypts (`noOpEncrypt`
  at `content.ctrlr.ts:291`), so a PKP-encrypted blob has no producer — the action's gated `decrypt`
  is covered from SPEC-protocol-actions. Revisit if encryption is wired (see
  SPEC-publication-agreements for the gate).
- **Publication creation:** integration (chain fork + Lens testnet) — assert L1==L2 Safe address,
  both modules enabled + discoverable by NAME, feed created, records set, temp signer removed.
- `renderCalls`: drive `renderwithLitActions` in `dev` mode through the Bun runner with fixtures
  (the free path; the author host's `preview` command uses `dev` for a plaintext published version,
  and for an encrypted one falls back to it when that version cannot be read, the preview gate
  refuses, or the pinned render action cannot run unsigned) — the sequence test
  from SPEC-protocol-actions.

## Test coverage status (2026-10-12)

Vitest suite live in `neutralpress/test/` (harness: `vitest.config.ts` aliases obsidian/electron to
headless stubs + `@s2s/soul2soul-shared` to TS source; `test/mocks/{obsidian,electron}.ts`,
`test/helpers/main.ts`). `pnpm test` runs 143 unit tests; `build` gates on it. (Count dropped from
183 in 2026-10-12 — the dead-code sweep removed the dead-file tests: `_legacy`, `note.factory`,
`abi`, `config`, `github`; live-path coverage is unchanged.)

Covered:
- Content authoring: `parseNote` (title/slug/body, frontmatter-driven fields, custom bag,
  `<!--more-->`/`<!--split-->` summaries, markdown→HTML, `.base` embeds), `isValidForPublishing`,
  `distributeImages` (no-op + pinata rewrite), `ens-tags`.
- Publication pure logic: `intents` dispatch, `ens` (registry reads), `filecoin` (kubo/pinata
  config, `runFilecoinLeg` hang → time-boxed failure via the shared runner).
- Service/pipeline: `publication.service` (module discovery, `makeOffer`/`retract` genericTx
  dispatch, `getMultiSig`), `publish` (both render-gate branches), `revoke`.
- Shared-adjacent: the oxo→`TxRunner` bridge + `buildNewPublicationDeps` are covered from
  `shared/` (`tx-runner.test.ts`, `new.test.ts`) — the neutralpress-local copies are gone.
- Render/settings: `buildRpcEndpoints`, `pagePathFor` (CID digest compare), `DEFAULT_SETTINGS`,
  `DSGSettingsTab` wiring, `preview` seams.

Not covered (needs DOM/integration): `renderCalls` (Lit render pipeline), UI modals,
`main.ts`/`main.ctrlr.ts`, `publication/new.ts` Safe-deploy orchestration glue (the orchestration
itself is covered in `shared/new.test.ts`); no encrypt↔decrypt round-trip exists to cover here —
nothing in this package encrypts.

The `PublicationService.getPublicationMultiSigAddresses` `.contains` bug noted in earlier revisions
is gone: the dead view-reads (`acceptOffer`, `hasDeal`, `getDeals`, `getOffers`,
`getPublicationMultiSigAddresses`, `getPublicationFeedAddress`) were pruned from the service in the
2026-10-17 dead-code sweep — none were reachable from `main.ts`.
