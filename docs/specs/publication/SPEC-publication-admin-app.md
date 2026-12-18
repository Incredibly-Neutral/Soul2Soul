# SPEC-publication-admin-app — `safe-app`, the holder's control panel

> **Parent:** [SPEC-publication](SPEC-publication.md) — the publication front door.
> **Siblings:** [SPEC-publication-agreements](SPEC-publication-agreements.md),
> [SPEC-publication-storage](SPEC-publication-storage.md) (the tree and availability model the Storage
> tab monitors), [SPEC-publication-look](SPEC-publication-look.md) (what it builds a config _from_).
>
> **Type:** component spec. It owns the operator surface: what a holder can see and propose from inside
> Safe{Wallet}.
>
> **Audited against live code:** 2026-12-14 for module discovery, init and the agreement verbs;
> 2026-10-11 for the CID inventory and retrievability monitor; **folded and corrected 2026-10-30**
> (the folded text still used the V1 `grantLicense`/`acceptLicense` vocabulary — see
> [corrections](#corrections)).
>
> **Folded from:** `SPEC-safe-app` (all sections).

---

## Responsibility

`safe-app/` is a Safe{Wallet} app: a Vite build of vanilla Web Components, loaded in the Safe UI iframe,
holding **no key and no server**. It reads chain state directly over RPC and **proposes** its records and
other mutations as Safe transactions. It signs the press's auth message off-chain as the Safe itself
when it runs a preview, a publish, or the starter-home publish at new-publication completion. The press
writes the site root; the app moves its local root to the CID that render returns.

Five tabs: **Agreements · Whitelists · Records · Storage · Website Tree**. The tab is named
Agreements; its ids keep the older word (`deals-tab`, `s2s-deals-tab`, `currentTab: 'deals'`) because
links, tests and the e2e helper key off them.

## Runtime context

- Web Components (Custom Elements + Shadow DOM + `adoptedStyleSheets`), no framework.
- Embedded via `@safe-global/safe-apps-sdk` (+ `safe-apps-provider`), `allowedDomains: [/app\.safe\.global$/]`.
- `window.ethers` is **ethers v6**, set in `main.ts`.
- Messages are signed by the Safe itself: `signAsSafe` requests off-chain signing,
  `sdk.txs.signMessage`, then `sdk.safe.getOffChainSignature`; the render call passes that
  signature, the Safe address, and `signatureScheme: 'erc1271'`. Without the SDK the app throws
  rather than fall back to a browser wallet.
- Imports the lean shared entry `@s2s/soul2soul-shared/safe-app`; types and cid-view machinery compile
  into the bundle and are, for practical purposes, this package's code.
- Two-phase render everywhere: paint from the localStorage cache, then fetch, update the store, and
  re-render through slice subscriptions.

## Boundary interfaces

**Consumes:** `SafeAppsSDK.safe.getInfo()` (address, owners, threshold, modules); the two modules' ABIs
from `protocol/generated`; from shared — `getManifest`, `LitService`, `renderwithLitActions`,
`toBytes32Id`, `ConfigBuilder`, `AssetsBuilder`, `S2SIPFSMethods`, the whole `cid-view/` surface,
`heal/`; from `@s2s/soul2soul-shared/filecoin` — `FilecoinStorage`; GitHub + Kubo for config building;
the ipfs-check batch endpoint.

**Produces:**

| output                                          | path                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Safe transaction proposals (`safeSdk.txs.send`) | every records / agreement / whitelist mutation                                                   |
| a built `S2SPublicationConfig` → `configCid`    | config tab → `setRecord('config')`                                                               |
| an `assetsCid`                                  | `AssetsBuilder`                                                                                  |
| a starter-home render                           | new-publication completion → `renderwithLitActions` in publish mode with `['init']`, then `setRoot` |
| **direct** Filecoin transactions                | piece delete / dataset terminate, via the session-key `FilecoinStorage` — **not** Safe proposals |

That last row is the one asymmetry in the write model, and it is deliberate: Filecoin Onchain Cloud has
its own transaction path and its own key. Do not "fix" it by routing it through `safeSdk.txs`.

## Sub-component map

| path                                                                                                                           | role                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `components/s2s-app.ts`                                                                                                        | root element; five tabs; drives new-publication completion (config step, starter-home publish, backup); reads the site root via `getText(node, "contenthash_wrapped")`; boots `FilecoinStorage` |
| `components/s2s-deals-tab.ts`                                                                                                  | deals and offers (`getAllDealsAndOffers`), row actions (Preview, Publish/Remove page), per-row render checkboxes, Render site with a dev/publish toggle |
| `components/s2s-whitelist-tab.ts`                                                                                              | author/dev/reviewer lists                                                                                                 |
| `components/s2s-records-tab.ts`                                                                                                | view/edit records; config + asset build entry; alias editing                                                     |
| `components/s2s-storage-tab.ts`                                                                                                | CID inventory + Filecoin storage/Data-Sets tables, piece delete, dataset terminate                               |
| `components/s2s-cid-view-section.ts`                                                                                           | read-only CID inventory + retrievability monitor + per-row heal                                                  |
| `components/s2s-website-tree-tab.ts`                                                                                           | site tree walk, snapshot diff ("Sync"), reset                                                                    |
| `components/s2s-check.ts`, `s2s-table.ts`, `table-filter.ts`, `toggle-button.ts`, `s2s-button.ts`, `s2s-sliding-add-button.ts` | atoms reused across tabs                                                                                         |
| `state/store.ts`, `observable.ts`, `*.store.ts`, `storage.ts`                                                                  | observable store, localStorage-backed                                                                            |
| `lib/safe-integration.ts`                                                                                                      | Safe SDK wrapper: module discovery, reads, **proposal** encoding                                                 |
| `lib/publication-init.ts`                                                                                                      | the two-batch initialisation and the teardown batch ([account child](SPEC-publication-account.md))               |
| `lib/render-durability.ts`                                                                                                     | post-render backup glue: booted `FilecoinStorage` and Pinata/Filebase/Filecoin via shared `backupRenderCids`; used by the deals tab, website-tree reset and new-publication starter home |
| `lib/protocol-integration.ts`                                                                                                  | `getManifest(L1, L2)` via viem, then `getManifest(L1, L2, pinned)` once the records are in                   |
| `lib/cid-view/`                                                                                                                | safe-app adapter over the shared cid-view surface                                                                |
| `lib/ens-registration.ts`                                                                                                      | L1 subname registration, NameWrapper branch                                                                      |

`lib/config-builder.ts` and `lib/assets-builder.ts` **no longer exist here** — they moved to
`shared/src/publication/` (GAP-12 consolidation). The app imports them from shared.

**The document is the one the publication pinned.** `ProtocolIntegration.initialize()` reads the
current document only because the module factory it carries is what finds the publication's records
module at all; `runFetchFreshData` then reads `manifest_version` from those records and re-reads the
manifest at that version. A pinned read is a snapshot and never falls back, so a pin this module does
not hold logs and leaves the current document in place rather than running different code under the
same name.

## On-chain interaction model

- **Reads:** direct RPC. `SafeIntegration` uses ethers v6 `JsonRpcProvider`; `ProtocolIntegration` uses
  viem `createPublicClient`. Which one a given read uses is historical, not principled.
- **Writes:** always `safeSdk.txs.send({ txs: [{ to, value, data }] })` → queued at
  `app.safe.global/transactions/queue`. Every `to` comes from the contract wrapper's `target`, never from
  `safeInfo` — this was a real crash (a `to: ''` on a half-initialised publication) and the rule that
  fixed it.
- `onlySafe` is satisfied because the Safe itself is `msg.sender` — the whole write model is a
  consequence of the contracts' access control, not a preference.

**Module discovery asks one factory and reads its answers as they are.** A module's address is
`moduleAddress(safe, kind)` on the factory the `publication_factory` record names, read on the Safe's
chain; the same call answers before a create and after it, so the address is never predicted, scanned
for in logs, or matched against a `NAME()` string, and a second factory is never consulted. The rule
has a stated consequence, and it is not a gap: a Safe whose modules came from an earlier factory has
no module at the address this app asks for, so the app reports that the recorded factory names no
module for the kind and says that publications created by an earlier factory are not managed here. It
offers no legacy lookup and repairs nothing silently. Creating a fresh pair over a Safe that already
carries one is therefore an explicit act by its holders: the app proposes a create only for a kind
whose recorded address has no code, and a create for an (safe, kind) that exists returns the module the
factory already recorded.

## Key flows

**Initialisation (existing Safe):** two proposals — one create batch naming both kinds, then one
merged enable, name and `manifest_version` batch — each address read back from the factory and
accepted only once it has code, then a 10-minute human wait. Detailed in
[the account child](SPEC-publication-account.md#route-b--admin-app).

**New-publication completion (starter homepage):** the config record is a third Safe execution.
Once it is on-chain and the store has been refreshed, `safe-app` signs the press's auth message as
the Safe (`signAsSafe`, `erc1271`) and calls `renderwithLitActions` in `publish` mode with content id
`['init']` and the config CID. On success it sets the local root to the returned CID and calls
`backupSafeAppRender` to back the new root up to Pinata, Filebase and Filecoin; the backup is
fire-and-forget, warns when Filecoin storage has not loaded, and still pins where it can. A render
failure keeps the modal and session open at `awaiting-config` with the error; Retry waits on the
config record already on-chain and renders the homepage again, without re-proposing the config
record. The config step's refresh runs before the home render: a refresh failure closes the modal
and clears the error without rendering, so it is not reported as a home-render failure, while the
session stays at `awaiting-config` for a later reload; a failed root read during refresh logs and
keeps the cached root instead of aborting the pass. After success the app records the completed flow
key (chain, Safe, publication name) and ignores a duplicate `s2s-init-complete` for that flow; a
reset clears the key so a new init flow is not blocked.

**Accept / refuse / revoke:** `admit(genesis)` accepts an offer, `reject(genesis)` declines an offer or
demotes an agreement back to one; the contract distinguishes the two by whether the genesis is in the
agreement set, and `reject` is reversible. Both are `onlySafe`. The author's `retract` is not the app's verb at all: it is
the genesis author's and terminal, so an app that sent it would revert `NotAuthorized()`. **Revoke proposes
no render**, so a revoked page stays live until something renders it as a removal — that is a known gap,
not behaviour to rely on.

**One kind, one surface.** The ABI follows the module's KIND, never a probed version string: the
publication kind binds `S2SPublicationModuleV0_2` and is called `admit`/`reject` by name, the records kind
binds `S2SRecordsModuleV0_1`. The kind also decides the address, `moduleAddress(safe, kind)` on the factory,
asked before the create as well as after, so `src/lib/safe-integration.ts` needs no `NAME()` read and no
version table. A factory that answers nothing is refused, not worked around: the tab names the address it
expected and stops. Nothing in the app reads a version and nothing falls back to an older module's
verb set.

**Whitelists:** the tab lists authors and developers, and a third list of reviewers. A reviewer is
added or removed by proposing `setReviewer(addr, true/false)`, a list separate from publish rights:
the module's `canRead` and `canReview` read it, `canPublish` never does. There is no client-side cap;
the chain caps reviewers at 20.

**Preview:** each agreement row and each offer row carries one render action, Preview, beside its decision
controls, and it
opens a new tab inside the click, before any await, so the popup is not blocked. The tab opens on a
static stand-in line saying the preview is rendering, and navigates to `previewLink(cid, path)` when
the page is ready. Preview (`mode: 'preview'`) runs the render stage on Lit so a gated body decrypts through
`canPreview`, unsigned, with no on-chain write, and returns the real tree and CIDs. It is offered for an encrypted or unencrypted
row, and for an offer as well as an agreement: the manuscript's author, the publication's owner or a
listed reviewer reads the manuscript before accepting. The row is not gated on a manifest capability;
a pin the shared layer refuses fails the preview with its message in the tab. A successful envelope
with an empty path is a failure: the tab
keeps the failure text (`Preview failed: <message>`) instead of closing, and the app reports it. When the
browser blocks the popup, the row keeps an “Open
preview” link under the button. One preview runs per row at a time.

**Render site:** one button, two behaviours, the same `renderwithLitActions` call with the toolbar toggle choosing
`dev` or `publish`. A dev sweep drops encrypted items; a publish sweep keeps them. The item list is the ticked
agreements in `store.deals` plus every item in `store.offers` (the app's cache, not the module); a ticked
agreement is rendered, an unticked one is left as the site holds it, and every offer is still visited because
its page is what a removal has to reach. Every agreement starts unticked; the selection lives in the tab as a
plain in-memory set, so a reload clears it and an agreement that appears after a sync arrives unticked. The deals
table's leading header cell carries an `all` checkbox that ticks or unticks the whole agreement set and shows the
partial state, and each agreement row's first cell carries that row's checkbox. The result is `console.log`ged — no
root is set, no header refresh. On a publish the tab then calls shared `backupRenderCids` with the site
root and the archive CID from the envelope, giving both the same Filebase, Pinata and Filecoin treatment;
it uses the app's booted `FilecoinStorage` and warns, while still pinning, when storage has not loaded.
A failed publish still backs up the archive pointer, never the partial root. A preview is not backed up
at all. The Website Tree tab's reset is the same publish pipeline, so its fresh root and archive are
covered too. Details in
[the storage child](SPEC-publication-storage.md#rendering-and-what-it-leaves-behind) and
[the front door §render](SPEC-publication.md).

**Config build:** `AssetsBuilder` (GitHub → `assetsCid`) → `ConfigBuilder.buildConfig(...)` → one
`setRecord('config')` proposal. The build itself belongs to
[SPEC-publication-look](SPEC-publication-look.md#from-repository-to-config).

**Storage monitoring:** the Storage tab builds a CID inventory and probes retrievability; the Website
Tree tab walks the site DAG and diffs snapshots. Model and semantics in
[SPEC-publication-storage](SPEC-publication-storage.md#observing-availability).

## Corrections

The folded text named V1 functions throughout its workflow table (`grantLicense`, `acceptLicense`,
`revokeLicense`) with V1 semantics. Corrected:

| folded claim                                                                          | code                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "grant license → immediate license (safe == msg.sender)"                              | `makeOffer` from the Safe → immediate agreement; from a whitelisted author → also immediate agreement; from anyone else → offer                                                                                                                                                                                                                                   |
| "a _non-whitelisted author_ calling `grantLicense` elsewhere creates a pending offer" | true, and also true for a **whitelisted developer** — the list that decides is the author list                                                                                                                                                                                                                                                                   |
| "approve pending license (`acceptLicense`)"                                           | `admit(genesis)` on the bound V0_2 module, called by name; the app holds no V2 alias and no version branch                                                                                                                                                                                                                                                         |
| "revoke license → license=false → next render removes the page → implies a rebuild"   | `reject` from the Safe **demotes** an agreement to an offer, and the Safe's later `admit` can re-strike it; the app proposes no render, so no rebuild is implied by the action itself. (`retract` is the author's own terminal verb, not the Safe's: it reverts for anyone but the genesis author) |
| "remove whitelisted author/dev — does NOT revoke existing licenses"                   | true, and stronger: it does not touch agreements, offers, or the log                                                                                                                                                                                                                                                                                             |

## Local gotchas / gaps

- **`useDefineForClassFields: false` is load-bearing.** With the ES2022 default (`true`), Lit's
  experimental decorators compile to `Object.defineProperty` in the constructor, shadowing the prototype's
  reactive accessors — every `@state` assignment silently stops calling `requestUpdate()`, and tab
  switching breaks across all components. Never re-enable it.
- **`//` inside a `css` template literal breaks the next declaration.** Use `/* */`.
- **`mapping.json` is used verbatim**; the builder injects nothing. A copied starter carries someone
  else's `feedAddress`/`postId`. See [the look child](SPEC-publication-look.md#mappingjson).
- **Bare preview subdomain:** the UI links `https://<rootCid>.preview.transport-union.dev` (no `.ipfs.`
  label) while a Kubo-native subdomain gateway yields the namespaced form. One of the two has to change;
  it is unresolved (OPEN-TASK-1).
- **Mixed ethers + viem in one package.** Consolidation candidate.
- **`VITE_GITHUB_TOKEN` is bundled into the client** and visible to anyone with devtools — same class as
  GAP-9. GitHub reads should move behind a backend or a scoped short-lived token.
- **`insertStylesheetLink` / `insertAssetImageCids` in `ConfigBuilder` are dead** (superseded by the
  assets-into-`/assets` model) — prune.
- **iframe constraints:** clipboard is subject to the Safe iframe's permissions policy; a store
  `connectedCallback` that double-subscribes causes render loops.
- **Storage-blocked probe:** a sandboxed iframe that refuses localStorage surfaces
  `⚠ browser storage unavailable` rather than degrading silently.
- **`pnpm dev` is broken** (ethers v5/v6 dedupe). Production build is unaffected; validate against
  `pnpm build` + `vite preview --no-open` + `pnpm qa`.
- **ABANDONED — in-browser helia verification.** Do not add `helia` / `@helia/unixfs` / libp2p for
  client-side block verification; the direction was dropped on 2026-10-14 and the unused dependency was
  removed.

## Build, deploy, QA

`pnpm deploy:safe-app` from the repo root (or `./deploy.sh` in `safe-app/`) is the single source of
truth: `pnpm build` (tsc → vite → sass) then `rsync -avz --delete dist/ <host>:/srv/publication-module/`.
The `--delete` makes the remote identical to `dist/`; verify the remote bundle hash against
`dist/main.*.js` afterwards.

`pnpm qa` (`qa/qa.mjs`) spawns a headless `--no-open` preview, mocks the Safe iframe handshake with a
real Safe address and modules, and asserts all five tabs navigate with no page errors. It is the
regression net for the "tabs don't switch" class of bug — run it after any component or build-config
change.

## Invariants this component preserves

INV-4 (module discovery: the factory's answer for the kind, accepted only when the Safe lists it), INV-2 (record keys), INV-6 (reads `contenthash_wrapped`, emits the
preview link), INV-10 (mutations are proposals), INV-11 (`assetsCid` producer).

## Safe-to-change vs do-not-touch

- 🟢 tabs, styles, store internals, caching UI, CID-inventory presentation, column sets, tuning the
  retrievability pass.
- 🟢 prune the dead `ConfigBuilder` helpers; add a render trigger after Revoke (additive, but see the
  ownership question in the storage child).
- 🔴 module discovery by the factory's kind answer and the Safe's enabled list; record key names; proposing instead of sending; the `contenthash_wrapped`
  read key; silently injecting values into `mapping.json` (the mapping is author-owned — decide
  explicitly, do not sneak it); routing Filecoin mutations through `safeSdk.txs`.

## Test seams

- `SafeIntegration`: mock the SDK → assert each mutation produces the right `{ to, data }` and never a
  direct send.
- `ConfigBuilder`: fixture a repo → assert the emitted config parses against the shared zod
  `publicationConfigSchema` and that `mapping` passes through unchanged.
- `qa/qa.mjs`: five tabs, no page errors (already the regression net).
- Row rendering: a gateway that 404s one item leaves a present-but-blank row, not a failed table.
- Preview control: every row's Preview is enabled before the click, whatever the manifest advertises.
  A blocked popup leaves the "Open preview" link, and a preview per row runs one at a time.
