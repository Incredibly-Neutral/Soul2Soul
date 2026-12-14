# The s2s protocol — a working summary

> Enough to get a decent, self-sufficient understanding of how the protocol works, why it is
> built this way, and how actions drive it — so that a proposal (e.g. locale-in-config) can be
> written without re-reading the specs. Distilled from SPEC-00-system-contract, SPEC-protocol-actions,
> SPEC-shared, publication/SPEC-publication-look, RFC-website-starter-agent-kit, and the whitepaper. Where a
> detail is unsettled it is marked `[GAP]` / `[unresolved]` — treat those as real state, not docs holes.

## 1. What s2s is, and why it is built this way

**s2s is a publishing protocol where authors and publications hold independent, equal power.**
Shorthand: *"decentralized WordPress, not a web3 Substack."* A publication is not an account on a
platform — it is its **own static website**: fully customizable, content-addressed, with embedded
proof of who wrote it, who published it, and that it wasn't altered.

The problem it solves: author collectives face an impossible choice — **trust a platform** (policy
shifts, deplatforming, shutdown) **or run your own server** (which puts the whole site in one
person's hands). s2s lets people cooperate temporarily while keeping individual sovereignty.

The core principle (the "secret sauce"): **remove the means of production from anyone's control.**
The "publisher" is not an operator — it is an open-source **Lit Action bound to a key it cannot
expose (a PKP)**, run by independent nodes reaching consensus in secure hardware. It decrypts
content, renders HTML, **signs** the page, uploads it to IPFS, and **anchors the site root
on-chain** — and it does so **only** when the on-chain rules (licensing + authorship + ownership)
pass. Neither author nor publication holds that key.

A recurring through-line: **capability is open, authority is collective.** Reusable logic lives in
shared/protocol-level code so anyone can build another frontend over it; but the effects that
matter (who may publish, whose content decrypts, what the site's code is, what the root points at)
are gated by a Safe multisig and enforced by the neutral generator. Frontends are swappable; the
guarantees are not.

Identity, in one paragraph: the author is a **Safe (multisig), named by its bare `0x` address, not an
EOA** — the publication contract records the author by Safe address, and with ERC-4337 + a paymaster
the on-chain `msg.sender` *is* the Safe. Key rotation = swap the Safe's signers.

The eight components (each is a *minimum guarantee*; the named tech is a *reference implementation*):
1 content authoring (Obsidian plugin) · 2 content-item schema + content-addressed storage ·
3 encryption & access control (the gate) · 4 publication governance & permissions (Safe + modules) ·
5 **site generation — the neutral renderer** (the heart of neutrality) · 6 website hosting (IPFS/Filecoin) ·
7 domain resolution (ENS subdomains of `soul2soul.eth`, L2 records, CCIP-Read) ·
8 authenticity & provenance (embedded PKP-signed page proof).

## 2. The trust topology (four domains, and three record stores)

| Domain | Lives where | Controlled by | Holds |
|---|---|---|---|
| **Neutral publisher** | Lit network (+ Bun runner for dev renders) | PKP + permitted action CIDs | rendering, decryption, signing, on-chain root write |
| **Publication** | Safe on Base (L2) + ENS subdomain (L1) | publication multisig | licensing, whitelist, config, site-root pointer |
| **Author** | authoring surface + author Safe | author's key/Safe | content, encryption, render triggers |
| **Protocol root** | `soul2soul.eth` → controller Safe + global records | protocol operators | PKP info, action CIDs, gateways, ENS records contract |

Trust root (Lit V3 "Chipotle"): the signing/decryption key is **derived inside a TEE enclave and
never leaves it** — no t-of-n share recombination. Authorization is on-chain on Base via a Chipotle
**Group** binding PKP(s), permitted action CIDs, and a scoped usage key. An action may use the key
iff its CID is in the Group's permitted set. Actions are immutable, content-addressed (IPFS CID),
Deno-sandboxed JS. `Lit.Actions.getPrivateKey` is the current primitive (enclave derives the key
in-sandbox); the old threshold `signAndCombineEcdsa` is removed.

**Record stores — do not conflate:**
- `S2SRecordsModuleV0_1` (a.k.a. *configModule*) — KV config for protocol/publication (gateways, action
  CIDs, PKP fields, `ens_records` address). The protocol's own record is the single `manifest`
  document (INV-2) plus its `manifest@x.y.z` history, read with `getRecord`; `VERSION()` on this
  module returns `"0.1"`, the document's major and minor, and it is the only version a reader compares.
  The suffix is that same pair, `V0_1`, while the manifest is `0.1.0`.
  The flat keys that preceded the document are gone, written by nothing and read by nothing.
- The **ENS records contract** (`protocolInfo.ensRecords`) — stores **`contenthash_wrapped`** (the
**site root**); read/written via `getText`/`setText`. **Only the PKP writes this, as the "publish."**
- **`DraftsModuleV1` / `DraftsModuleV2`** (author side, in `src/author/contracts`, deployed on Base behind
  `AuthorFactory`; the shipped default is the live factory
  `0xeE0edDB23909f38eA39bb441aA95ed06e63e147c`, which carries the records role; the per-author proxy is
  installed by `s2s author new` / `s2s author init`) — per author Safe, the append-only log of
  uploaded manuscripts, written before any offer and independent of one: `genesis → versions[]`,
  written by the Safe alone, plaintext
  CIDs, no publication, no deal. V2 adds one label per genesis (`setLabel`, at most 128 bytes) and
  upgrades a V1 proxy in place. The same `genesis` reaches the publication module only when the author
  makes an offer, and that is an explicit copy of a CID, not a shared row.
- **`S2SRegistry`** (author side, in `src/author/contracts`, deployed on Base by
  `pnpm deploy:registry`, an ERC1967Proxy upgraded only by the protocol Safe): one unique handle
  per address, `.s2s` display only, no ENS. `resolve(handle)` and `nameOf(address)` are the mapping
  in both directions. Any address may claim a free name; there is no authorship check, and the
  registry holds names only. A release starts a 90-day cooldown for every spelling of the skeleton,
  and versions continue on the skeleton, so a version is never reused. `recordsLocation` is the
  module the owner names at registration and may change later.
- **`OwnerHistoryModuleV1` + `OwnerHistoryGuard`** (author side, in `src/author/contracts`, deployed on
Base behind the same factory; the per-Safe proxy and guard are no longer installed by `s2s author
new` / `s2s author init`, because a new author Safe proves authorship itself over ERC-1271 and needs
no history module for admission — the contracts stay deployed, a Safe that already carries them
keeps them, `s2s author upgrade` still upgrades them, and `s2s signer history` still reads them) —
one module per author Safe, mirroring the Safe's owner set and keeping every past set with the block
and timestamp it held, plus a storage-free, non-upgradeable guard whose `checkAfterExecution` calls
the module's permissionless `sync()`. It exists because Safe 1.4.1 has no hook on owner rotation:
every rotation is
`onlySelf`, so it arrives through `execTransaction`, and the guard is the only on-chain tap there is.
The guard is best-effort, not the mechanism: history starts when the module does, a missed hook is
repaired by anyone's `sync()` at the repair block (leaving `SyncFailed` and `lastSyncedBlock()` behind),
and reading the history never depends on the guard having fired.

## 3. The publish pipeline — how actions work (PREP → RENDER → UPDATE)

Orchestrated client-side by `shared/src/rendering/index.ts :: renderwithLitActions`. Three stages,
each is a self-contained `main({…inputs})` function bundled to one file, fetched by CID, executed
on Lit nodes or on the Bun runner. Which transport a stage uses is the **render mode** (below).

```
client ── signature over "lit actions auth" ───▶
        ▼
[PREP]     runner, every mode                    → jobs[]
           reads: ENS→modules, config, content bodies; expands "ripples" (related content)
        ▼
[RENDER]   dev: runner · preview, publish: Lit   → job.html (CID)
  "single"  gate: canPublish (publish) or dealInForce→canPreview (preview trigger) admission,
            hasAgreement (publish) or hasAgreement→canPreview (preview item) decrypt,
            on-chain Base (canPublish admits an add; canPreview admits a held trigger or an offer;
            hasAgreement on a publish and on a preview's agreed items gate the decrypt; canRead
            is the reader gate for one manuscript)
           PKP: Lit.Actions.Decrypt (gated collections; Lit only)
           render: Handlebars → HTML
           provenance: embed the colophon; sign on publish, and `unsigned` skips only the key read
           upload: HTML → IPFS
        ▼
[UPDATE]   dev, preview: runner · publish: Lit   → new root CID
  "merged"  builds IPFS MFS tree from job html, cp config.assetsCid → /assets,
           removes stale paths (`remove[]`: slug renames / revocations), pins,
           evmWrite contenthash_wrapped on publish only  (ONLY the PKP can write the root)
```

- **PREP** — cheap, **no signing**, runs on the Bun runner in every mode. Resolves the
  publication (ENS→modules), reads config, fetches content bodies, expands **ripples** (related
  content that must re-render), emits a deduped `jobs[]`. For a single contentId it also detects
  **slug changes** (diffs genesis slug vs current) and emits `remove[]` entries.
- **RENDER/SINGLE** — one action per job; **this is where trust is enforced.** Recovers the
  caller's signer from a sig over `"lit actions auth"`; runs the on-chain gates; decrypts gated
  collections where a key is available (Lit only); renders Handlebars HTML; on publish signs and
  embeds provenance; uploads HTML to IPFS. Dev and preview pass `unsigned: true`, so the page is
  uploaded with its colophon and no signature. Produces per-job HTML; it does **not** write the site root.
- **UPDATE/MERGED** — assembles the IPFS MFS tree from the rendered jobs and pins it in every mode;
  only publish **writes `contenthash_wrapped`** (the new site root) on-chain via the PKP. The single
  privileged root write.

**Two runtimes, three modes (INV-7 — one renderer, run three ways).** A run names its mode, and the
mode decides each stage's transport and whether anything is signed or written:

| stage | `dev` | `preview` | `publish` |
|---|---|---|---|
| prep | runner | runner | runner |
| render | runner | Lit, `unsigned: true` | Lit, signed |
| update | runner, no write | runner, no write | Lit, root written |
| maintain-cache | not run | not run | Lit |

`dev` is the path that used to be called preview: every stage on the Bun runner, unsigned, no
decrypt, no on-chain write, a real tree and real CIDs. It is free. `preview` is new: prep and update
stay on the runner, the render stage runs on Lit with `unsigned: true`, so a gated body decrypts and
the result is still unsigned and unwritten. Each render is a paid Lit invocation. `publish` renders
and updates on Lit, signed, and writes the root.

Preview must render on Lit because Lit is the only runtime with `Lit.Actions.Decrypt`; the Bun
shim holds no key and can neither sign nor decrypt. That is also why the two runtimes exist: a Lit
render costs ≈ **$0.20–0.50 each**, too expensive for iterating on templates, so `dev` keeps the
free path for everything an unencrypted page needs. There is a **single renderer**
(`protocol/actions/renderer/`) run on both — a template cannot render differently across the modes
(no parity drift to police).

**Inputs and the capability gate.** The action inputs keep one boolean `preview`, true for `dev`
and `preview` and false for `publish`, because deployed actions read it. The new render reads
`unsigned`, true in the same two modes and false on publish; absent or false keeps the signing
attempt. A render action pinned before that input would ignore it and sign the Lit page, so the
manifest advertises `capabilities.unsignedRender`, and `renderwithLitActions` refuses `preview`
without it, before dispatching anything. The preview gateway host stays
`preview.transport-union.dev` for both dev and preview: it names what you are looking at, not the
mode. A preview renders an offer: its revoke check reads the offer as well as the agreement, and
revokes only when neither holds, while a publish still treats a genesis with no agreement as
revoked. The manifest advertises `capabilities.offerPreview` beside `unsignedRender`; the press
ignores it and the safe-app requires it for an offer row.

**Decrypt gate.** A publish decrypts through `hasAgreement(genesis)`, the renderer's GATES-3. A
preview admits its caller once against the trigger: `dealInForce` first, and an unheld trigger is
admitted because nothing is recorded to gate, while a held one needs `canPreview`. It then decrypts
each item through `hasAgreement`, so an agreed item is public to every author, and falls through to
`canPreview` for an offer. `canPreview` requires the genesis to sit under an
agreement or an offer on every path: a
listed reviewer; the publication Safe itself; or the manuscript's author, whom the module's
`authorOf` records and whose drafts log names the same Safe. Each path is a proven identity: a Safe
answers ERC-1271 over its own threshold, an EOA by recovery, and the append block is reported as
provenance. Every read is fail-closed. Details in
[gates](gates/SPEC-gates.md) and [publication review](publication/SPEC-publication-review.md).

**I/O contract (every action returns one shape):** `ActionResult<T> = { ok:true, action, data, trace } |
{ ok:false, action, error, trace }`, discriminated on `ok`; `trace` is on **both** branches (survives
a throw). **Fatal** (can't produce a result) → `throw` a *string* naming the offending value → caught →
`{ ok:false, error }`. **Non-fatal** (result still produced, e.g. one collection item failed to decrypt
but the page rendered) → push to `trace`, stay `ok:true`. Validation is **client-side only, both ends**
(zod schemas in `shared/src/rendering/action-io.ts`; bundles stay zod-free, INV-7). Dispatch: the
render mode chooses each stage's transport (Bun fetch vs Lit `executeAction`), nothing else.

## 4. The data model — content items, bodies, and the render-time view

**New canonical content-item (identity/provenance) — flat, no union:**
`S2SContentItem = { public(S2SPublicContent), objectId, proof(S2SProof), encryption(boolean), secret(string) }`
- `S2SPublicContent` (signed, EIP-712): `specVersion, author(0x Safe address), postType, mediaType, parent,
  position, publication, locale, creationDate(unixts, genesis signing time), modifiedDate(unixts, this
  version), base?, tags[], attributes?, plaintextHash` and, on v2 only, `label?` (public and
  unsigned — ADR-003); a v1 item carries a single `createdAt` instead
- `secret` = stringified JSON `{ title, slug, content, custom? }` when `encryption:false`, ciphertext
  when `true`. **`secret` is not signed** — `plaintextHash` commits the plaintext instead.
- `objectId` = EIP-712 digest of `public`, available pre-upload/pre-CID.
- Every field in `S2SPublicContent` is signed, with one named exception: the v2 `label`, a short
  display name that is absent from `S2S_TYPES_V2`, so it enters neither the signing view nor the
  digest and `objectId` is the same bytes with it and without it. A displayer resolves
  `label ?? genesis`; nothing may depend on it (no gate, index, cache key or identity), because
  a relayer can rewrite it. [ADR-003](../adr/ADR-003-label-is-unsigned.md).

**Legacy `S2SBody` (deprecated, actions still use it):** discriminated union —
`S2SBodyBase` + `S2SBodyPlain` (`encryption:false`, `content, title, slug, custom?`) /
`S2SBodyEncrypted` (`encryption:true`, no plaintext fields). Lens-era.

**Render-time view `S2STemplateData`:** `id, controller, tags, language, position, encrypted, postType,
publications[], collections?, path, base?, custom, content, dates`.

**⚠ Naming drift (the root of the locale/language confusion):** the **stored canonical field is
`locale`** (in `S2SPublicContent`), while the **render-time view uses `language`** (in `S2STemplateData`),
and the deprecated `S2SBody` carries *both*. Any config/filter that keys on language must be aligned to
the canonical field — `locale`.

## 5. `mapping.json` and the render config

- `S2SPublicationConfig` = `{ assetsCid, contract, dataGateway, mapping, name, templateCid }` — the
  publication's config tree; `mapping` is the site map.
- `S2STemplateConfig` = `{ reference, file, path, collections?, filters? }` — one entry per template:
  stable `reference`, template `file`, output URL `path` (may contain `{slug}`), `collections[]` the
  template iterates.
- `S2SCollection` = `{ source, query, filters?, key, value, slug }` — derived data (e.g. deals) matched
  by `filters[]` (`{ field: value }` predicates).
- `S2SRipple` = `{ origins[], destination, reference, query }` — regeneration rule: when an `origin`
  (post-type) changes, re-render the `destination` config.
- `S2SJob` = `{ id, templateConfig, path?, templateData?, html?, revoked? }`.

**Ripples vs collections — two distinct mechanisms, do not conflate.** Ripples are *regeneration
rules* (which pages re-render when content changes — the PREP stage's job expansion). Collections are
*data the template iterates* (fetched by `fetchCollections` and injected into `templateData` at RENDER
time). A ripple says "when X changes, rebuild Y"; a collection says "template Z shows items matching
filters F."

## 6. `createPath` and locale routing (the worked example)

`createPath` is the renderer's URL-path function: given a body and a templateConfig, it decides the
output path. A `{slug}` in `templateConfig.path` is substituted with the body slug for unencrypted
bodies that have one; encrypted bodies keep the template path. **Locale routing is currently a
hardcoded two-language scheme** (`nl`/`undefined` → no prefix; anything else → `/en`).

Why that is "too opinionated for wider use": it bakes a specific two-language policy into the renderer

core, makes the default language implicit (`undefined` counts as `nl`), and forces every publication to
speak the Dutch/English split even if they are monolingual or use other locales. A config-driven,
publication-level `localePaths` map (keyed on the canonical `locale`) is the agreed generalization —
**monolingual by default** (no map = clean pass-through, no prefix), with per-language prefixes
(`{ default:'', nl:'', en:'/en', de:'/de' }`) as an explicit opt-in. The full derivation lives in the
RFC proposal; this summary is sufficient to re-derive it (see §7).

## 7. The website-starter clone's place (and the locale proposal, re-derived)

A publication is a **standalone repo** with zero `@s2s/*` deps; it needs only two config strings
(`S2S_RUNNER_URL` + the dev-action CID). `website-starter` reduces to **templates + assets +
`mapping.json` + scripts**, with rendering delegated outward to the Bun flow (the transitional local
renderer is slated for removal). The `render:dev` loop POSTs all render materials (templates, partials,
fixtures, helper source) to the runner and writes `html/*.html` — **zero drift**, HTML string is the
source of truth, browser is styling only. `scripts/render-dev.ts`'s local specs can drift from
`mapping.json` (they hardcode their own templateConfig/collections) — keep them in sync.

**Constraints a clone must respect:** no block helpers (`{{#name}}…{{/name}}` is skipped); Track 2
helper injection is dead in production — build-ins + the publication helper module (`helpers.source`,
bare expression, no trailing `;`, pure functions) only; helper failures are silent (missing → raw
`{{…}}`, error → `""`); root-absolute paths (INV-11); the template→config contract is do-not-touch.

**Re-deriving the locale-in-config proposal from this summary alone:**
1. The canonical language field is `locale` (stored, signed) — filters/tags must align on it (§4).
2. `templateConfig.path` is a per-template output URL; `{slug}` is substituted per body (§5).
3. `createPath` currently hardcodes an nl/en prefix policy (§6) — that is a *policy*, not a *mechanism*,
   and it belongs in config, not in the renderer.
4. Therefore: add a **global, publication-level `localePaths`** (`{ locale: prefix }`) to the config;
   `createPath` becomes `prefix(locale) + templateConfig.path`; **unconfigured = monolingual pass-through**
   (clean break — no compat flag for the old auto-`/en`); detail configs sharing a template across
   locales get distinct paths (`/{slug}/` nl, `/en/{slug}/` en) so same-slug pages don't collide.
5. Verify via `render:dev` (ground truth against the real renderer) once the local spec drift is fixed.

## 8. Where the details live (cross-references)

- Orientation: `~/code/polyphony/whitepaper/introduction.md` (read first) · renderer: `~/code/polyphony/whitepaper/press.md`.
- System contract + invariants + gaps: `specs/system/SPEC-system-contract.md`.
- Actions (I/O contracts, decision tree): `specs/press/SPEC-protocol-actions.md`.
- Shared types + validation + entry points: `specs/system/SPEC-shared.md`.
- Publication (the whole group): `specs/publication/SPEC-publication.md`; template kit: `specs/publication/SPEC-publication-look.md` + `rfc/RFC-010-website-starter-agent-kit.md`.
- Drafts (appended before any offer): `specs/author/SPEC-author-drafts.md` — `DraftsModuleV1` and
  `DraftsModuleV2` (V1 plus a per-genesis label), their append
  log, and why an offer is a copy of a CID rather than a reference into it.
- Owner history (who was an owner, and when — provenance, not admission): `specs/author/SPEC-author-owner-history.md` —
  `OwnerHistoryModuleV1` and `OwnerHistoryGuard`, the era model and its boundary rule, and why the Safe
  offers no hook on owner rotation. No gate reads it; admission is a proof over the Safe's threshold.
- Modules and the Safe (ADR-004): `adr/ADR-004-modules-are-enabled-and-found-by-interface.md` — why an
  enabled module costs the Safe no authority here, and why a reader finds the author-side roles and the
  records module by interface id, with publication's `NAME()` fallback recorded as debt.
- Clone-local skills: `skills/template-design/SKILL.md` + `skills/s2s-protocol/SKILL.md` (in
  `~/code/website-starter/skills/`, mirrored into each clone).
