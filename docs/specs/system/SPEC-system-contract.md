# Soul to Soul — System Contract (SPEC-00)

> **Audited against live code:** 2026-08-03.
>
> **Audience:** an autonomous agent modifying an *isolated part* of this monorepo.
> **Purpose:** the document you load *before* touching any single component. It tells you
> what the rest of the system assumes about your part, which invariants a local edit can
> silently break, and where the design is still unsettled.
>
> **Status of this file:** scaffold / first pass. Sections marked `⚠ UNVERIFIED` were
> reconstructed from a partial read and must be confirmed against source before relied upon.
> Sections marked `GAP-n` track known unfinished or contradictory areas.

---

## 0. How to use the spec system

```
docs/specs/README.md            ← the layer rule + the index: read this first
docs/specs/SUMMARY.md           ← the protocol and the pipeline end to end
system/SPEC-system-contract.md  ← this file: read in full
  ├─ system/SPEC-shared.md      ← types + orchestration imported by everyone
  ├─ author/SPEC-author.md      ← AUTHOR twin: the obligations, then the record index
  │    ├─ author/SPEC-author-overview.md   ← the model across the hosts
  │    └─ author/SPEC-author-{identity,publishing,shared,hosts,cli,nvim,vscode}.md
  ├─ publication/SPEC-publication.md       ← PUBLICATION twin
  │    ├─ publication/SPEC-publication-overview.md ← the model, anatomy, lifecycle
  │    ├─ publication/SPEC-publication-{account,agreements,review,admin-app,look,storage}.md
  │    └─ publication/SPEC-contracts-ens.md ← protocol-wide naming/resolution/site-root (L1+L2)
  ├─ agreement/SPEC-agreement.md
  ├─ gates/SPEC-gates.md
  ├─ press/SPEC-press.md + press/SPEC-protocol-actions.md ← the Lit Action pipeline
  ├─ monetization/SPEC-monetization.md
  └─ reader/SPEC-reader.md
docs/adr/  docs/rfc/            ← the records every twin indexes
```

Rule for the agent: **read SPEC-00 in full, then the twin for the domain you are editing, then
only the branch(es) you touch.** If your change touches anything in the Invariant Register (§4),
it is *not* isolated — escalate or read the adjacent spec too.

**Scope: the implementation, not the protocol.** S2S conceives of itself as a *protocol/standard*
(like HTTP/RSS), with the current stack (Obsidian / Lit / IPFS / ENS / Safe) as **one reference
implementation**. The implementation-agnostic requirements (signed pages, provable
authorship + licensing, client-side verification, protocol-key-only root writes, revocability) live
in the twins — `docs/specs/<domain>/SPEC-<domain>.md`, invariants first — which the paper
(the paper, `~/code/polyphony/whitepaper/`, in its own repo) argues for. This document specs *this implementation*: its concrete
components, contracts, and invariants.
Where a constraint is a swappable implementation choice rather than a deep requirement, that is
noted inline (e.g. Lens — see §8 Q5), so an agent knows what is safe to replace.

**Single source of truth (standing rule).** Any code, type, or constant duplicated across packages
is a **defect to resolve by moving it to `shared`** — never by mirroring. The duplicates the specs
flag (the two `S2STemplateConfig`/`S2SCollection` definitions, the parallel `getManifest`, the
`bodySchema`↔`S2SBody` mismatch, vestigial PKP fields) are violations to consolidate, not patterns
to copy. `shared` exposes multiple **entry points** precisely so one source can serve packages with
different build systems (see SPEC-shared) — that is how to avoid duplication, not by forking.

---

## 1. What the system is (one paragraph)

Soul to Soul is a decentralized publishing protocol. The "publisher" is **neutral**: it is not
an operator but a group of **Lit Actions** (sandboxed JS on the Lit network) controlled by a
single **PKP** (programmable key pair). The PKP renders a content body into HTML, signs a
provenance proof into that HTML, and writes the resulting site's IPFS root on-chain — but only
after on-chain conditions (licensing + authorship + ownership) pass. Authors drive the system
from Obsidian; each publication is an ENS subdomain backed by a Safe multisig with two modules.

---

## 2. Topology — the four trust domains

| Domain | Lives where | Controlled by | Holds |
|---|---|---|---|
| **Neutral publisher** | Lit network (+ Bun runner for dev renders) | PKP + permitted action CIDs | rendering, decryption, signing, on-chain root write |
| **Publication** | Safe on Base (L2) + ENS subdomain on L1 | publication owners (multisig) | licensing, whitelist, config records on Base; the name's records and site root pointer on L1 |
| **Author** | Obsidian + author Safe + Lens | the author's key/Safe | content, encryption, render triggers |
| **Protocol root** | `soul2soul.eth` → controller Safe + global records | protocol operators | PKP info, action CIDs, gateways, ENS records contract |

### 2.1 Trust root of the neutral publisher (resolves GAP-3)

The protocol targets **Lit V3 ("Chipotle")**, which replaced threshold cryptography with
**TEE-based execution**. This is the foundation of the neutrality claim, so an agent editing
any signing/decryption path must hold this model:

- The signing/decryption key is **derived inside a TEE enclave** and never leaves it. There is
  **no** t-of-n share recombination anymore — it is effectively one enclave-held key.
- **Authorization is on-chain on Base via a Chipotle _Group_.** A Group binds together three
  things into one logical unit: the **PKP(s)** (wallets), the **permitted action CIDs**, and a
  scoped **usage key**. An action may use the key *iff its CID is in the Group's permitted set*.
  Deployed instance (`scripts/lit/config.json`): group `s2s`, `id: 14`, PKP
  `0xddc4…b414`, usage key `9i8z…`, permitted actions `encrypt, prep, render, update`.
  The repo's `LIT_ACCOUNT_KEY` is the **master/admin** credential; the group's `usage_key` is the
  **scoped execution** credential. (Lit also exposes the on-chain Account contract, API Key
  Registry, and PKP Registry; the Group is the part this protocol manipulates.)
- Lit Actions remain immutable, content-addressed (IPFS CID), Deno-sandboxed JS.

**Primitive decision (locked):**
- `Lit.Actions.getPrivateKey({ pkpId })` — **CURRENT / correct for Chipotle.** The enclave
  derives the private key in-sandbox; the action signs directly with `ethers`.
- `LitActions.signAndCombineEcdsa(...)` — **OLD threshold primitive (Datil/Naga). Removed.**
  The commented block in `render/metadata.ts` is dead and is being deleted.

**Footgun for editors:** because `getPrivateKey` materializes the raw key *inside* the action,
an action must never log it, return it, or pass it outside the signing call. The security
argument rests on three legs — (a) action immutability via CID, (b) on-chain permission gating
of CID→key on Base, (c) TEE attestation that the enclave runs the claimed code — **not** on key
secrecy from the action itself.

> Migration note: the move was forced, not chosen. Datil/Naga were retired ~30 days after
> Chipotle reached production (late Mar 2026). This implementation runs on Chipotle only; Naga
> appears in these docs solely as the thing that was replaced.

**Critical distinction (agents confuse these):** there are **two** record stores.
- `S2SRecordsModuleV0_1` (a.k.a. *configModule*) — KV config for protocol/publication
  (gateways, lens app, action CIDs, PKP fields, `ens_records` address). Accessed via
  `getRecords`/`setRecord`.
- The **ENS records contract** (`ENSSubdomainRecordsContract` on mainnet, `0xe4b540D05646E4f4f09E38A74eEFf34231C908Bc` in
  `press/actions/src/libs/records.ts`) — stores `contenthash_wrapped` (the site root) and the
  publication's text records, read/written via `getText`/`setText` or `batchSetRecords`.
  `ENSResolverDirect` on mainnet reads it in the same block; the CCIP-Read resolver and gateway
  are the cross-chain path. **This is not the config module.** The manifest's `ensRecords` field
  still names the Base deployment.

---

## 3. The publish pipeline (boundary view)

```
client (neutralpress) ── signature over "lit actions auth"
        │
        ▼
[PREP]    prep/main.ts        runner, every mode               → jobs[]
        │   reads: ENS→modules, config, Lens bodies
        ▼
[SINGLE]  render/main.ts      dev: runner · preview, publish: Lit   → job.html (CID)
        │   gate: canPublish (publish) or isOffered→canPreview (preview) admission, hasAgreement (publish) or hasAgreement→canPreview (preview item) decrypt, on-chain Base
        │   decrypt: Lit.Actions.Decrypt (Lit only)
        │   colophon: JSON-LD always; signed on publish, proof without `proofValue` when `unsigned`
        ▼
[MERGED]  update/main.ts      dev, preview: runner · publish: Lit   → new root CID
            builds IPFS MFS tree (delta pages + cp config.assetsCid → /assets),
            removes stale paths supplied via `remove[]` (slug renames / revocations),
            pins, evmWrite contenthash_wrapped on publish only  (the PKP performs this write; the protocol Safe authorises it)
```

Orchestrated client-side by `shared/src/rendering/index.ts :: renderwithLitActions`.

**Two runtimes, three render modes (INV-7).** `renderwithLitActions` takes a `RenderMode` and each
stage has its own transport:

| stage | `dev` | `preview` | `publish` |
|---|---|---|---|
| prep | runner | runner | runner |
| render | runner | Lit, `unsigned: true`, `isOffered` on the requested id then `canPreview` when held; items `hasAgreement` then `canPreview` for an offer | Lit, signed |
| update | runner, no write | runner, no write | Lit, root written |
| maintain-cache | not run | not run | Lit |

`dev` is the old preview: every stage runs on the **Bun serverless runner** at
`run.transport-union.dev`, which replicates the Lit Actions **without signing** (the shim's
`Lit.Actions.getPrivateKey` has no signing capability) and without decrypting. `preview` keeps prep
and update on the runner but renders on Lit with `unsigned: true`, because Lit is the only runtime
with `Lit.Actions.Decrypt` and a gated body must open; the page still carries the full colophon,
unsigned, and no root is written. Each preview render is a paid Lit invocation, and prep emits one
job per destination a change ripples to, so a cascade pays one call per destination. `publish`
renders and updates on Lit, signed, with the root write.

The action inputs keep one boolean `preview`, true for `dev` and `preview`, false for `publish`,
because deployed actions read it. The render action released in 0.1.4 reads `unsigned` (true in dev
and preview); absent or false keeps the signing attempt. The manifest advertises
`capabilities.unsignedRender`, and `renderwithLitActions` refuses `preview` on a document that does
not, because an older render action would ignore `unsigned` and sign the page. The same release
advertises `capabilities.offerPreview` beside it: its render action admits a preview's caller against
the requested id: an offered one needs `canPreview`, which requires an offer or an agreement and
admits a listed reviewer, the manuscript's author, or the publication itself, each proving its
identity by signature; an id never offered needs `isCallerAuthor`; an id
whose offer has ended is refused. Each item then decrypts through
`hasAgreement` for everyone, or `canPreview` for an offer, so an offer can be previewed before it is
accepted. The safe-app
requires that flag for an offer row; the shared layer reads only `unsignedRender`.

Which document that is: `getManifest()` answers the protocol's current document, and
`getManifest(version)` answers the snapshot filed under that version on the manifest module, which
never falls back. The app
reads the current document only to find the module factory, then re-reads at the publication's own
`manifest_version` record when it names another version. So filing 0.1.4 does not move a publication
that pins an older version: it keeps the older document, and its render action, until its
`manifest_version` record names 0.1.4. Pinning per publication is the rollout step; with
`TEST_PUBLICATION` set, `release.ts` prints the `manifest_version` record write for that
publication's Safe when its pin differs.

**One renderer, run three ways (INV-7).** There is a *single* renderer — the action renderer in
`protocol/actions/renderer/`. It runs on **Lit** (preview, publish) and the **Bun runner** (dev). The
separate local renderer in `website-starter/renderer/` is **transitional and slated to be replaced
by the Bun flow**, so author-side local templating will run the *same* code path as preview and
`publish`. Consequence: a template cannot render differently across dev/preview/publish (no parity
drift to police) — and `website-starter` reduces to templates + assets + `mapping.json` + scripts,
with rendering delegated outward.

**Why two runtimes (design intent):** a Lit render costs ≈ **$0.20–0.50 each**, too expensive for
an author/dev iterating on templates and content. `dev` is the **free, unsigned** path — it
shows an unencrypted page as it will render as HTML, colophon included, minus the signature.
`preview` pays for the Lit render because it is the only way to see a *gated* page open without
publishing it: colophon without a signature, no ledger write. `publish` is the **paid,
provenance-bearing** path.

**How the same action code serves all three (INV-7 mechanism):** the render always calls
`addAndSignMetadata`. With `unsigned` true it skips only the `Lit.Actions.getPrivateKey` read: the
hashable region, schema fields, canonicalisation and insertion all run, and the proof carries the
proof options with no `proofValue`. That is the same shape the catch emits. When the input is absent
(a render action older than 0.1.4, or publishing) the step reads the key; `addAndSignMetadata` wraps
that read in `try/catch`, and under the Bun shim the read throws and the catch emits the proof
options with no `proofValue`. So the same action source yields a signed colophon on a signed run and
an unsigned colophon in dev and preview, and every mode keeps the whole JSON-LD block.

**IPFS endpoints (don't conflate):** the MERGED action builds the site tree on a **self-hosted Kubo
node** (`ipfs.transport-union.dev`, MFS `files/*` + `pin/add`); **Pinata**
(`neutralpress.mypinata.cloud`) is a separate pinning/CDN + path gateway used for action-code fetch
and preview links. See §3.2 (storage tiers) and OPEN-TASK-1 (subdomain gateway).

### 3.2 Storage tiers — Kubo canonical, Filecoin + Pinata durable

Two distinct asset classes have **different** storage profiles. Do not treat storage as uniform.

| Asset class | Canonical | Durability / availability backups | Who writes |
|---|---|---|---|
| **Content files** (encrypted content items, publication config trees) | **Kubo** (`ipfs.transport-union.dev`) — the referenced CID | **Filecoin** (Synapse Onchain Cloud, warm storage) **and** **Pinata** pin | authoring side: `0xobsidian` `FilecoinController`, `neutralpress` (`uploadJson` / `uploadTree`, fire-and-forget after Kubo) |
| **Rendered HTML** (site root + delta pages, the MERGED action output) | **Kubo** — quick view + the on-chain `contenthash_wrapped` pointer | **Pinata** pin + **Filebase** pin + **Filecoin** (Synapse warm storage, at least two committed copies) after a publish | the `update` Lit action (`libs/ipfs.factory`, Kubo-only) writes; the publishing host's post-render stage (author CLI/host or admin app) backs up both the root and the archive pointer |

**Post-render backup covers both rendered CIDs.** A publish produces a site root (`res.cid`) and,
when the maintain-cache action ran, an archive pointer (`res.maintainCache.data.cid`, the
`content_cache_<publication>` record). Both are backed up to Filebase, Pinata and Filecoin after the
render returns; the archive is **not** exempt, because a reader follows that pointer to a CID like
any other. Preview and dev renders are never backed up — nobody asked to keep their roots. The
backup is fire-and-forget: it never throws into the render or blocks the publish, and a failed leg is
a warning. Filecoin means at least two committed copies across provider pairs; fewer is not durable.

**CID parity is a hard invariant, not a nicety.** The Filecoin upload uses a CAR built with the
`unixfs-v1-2025` profile so the **`rootCid` it returns equals the CID Kubo produces** for the same
bytes; `neutralpress` asserts this parity and warns on mismatch. The Filecoin `pieceCid` is a
*separate* identifier (for on-chain deal/PDP audit) — it is never the referenced identifier. So:
**Kubo `rootCid` is always canonical**; Filecoin + Pinata are durability tiers over the same root.

**Lit actions are Kubo-only.** `protocol/actions/src` has no Filecoin/Synapse/PieceCID code path —
`libs/ipfs.factory` reads (`catFile`) and writes (`uploadFile`, MFS `files/*`, `pin/add`) exclusively
against `ipfs.transport-union.dev`. Filecoin is an **authoring-side + management-side** concern, not
a render-path concern. (Rationale: a Lit render must stay cheap and bounded; durability is staged
asynchronously after the canonical Kubo write.)

**Don't conflate "deal"** — the on-chain `deal`/`offer` in `S2SPublicationModuleV0_2` (§INV-append) is
the **publishing-license** state machine, *not* a Filecoin storage deal. Filecoin deals are
off-chain (Synapse/PDP verifier).

**Payer model (current vs intended):** uploads to Filecoin are paid in **USDFC**. Today the
**protocol acts as paymaster** via a funded root wallet + a session key
(`FilecoinStorage.initWithSessionKey`, set up by `protocol/scripts/filecoin/setup-session-key.ts` /
`setup-payment.ts`) — authors never touch USDFC. Intended: authors either **bring their own keys**
or **buy a subscription from the protocol**. Either future path keeps the session-key paymaster as a
fallback.

**Pinata is currently doubled, may deprecate.** HTML availability today is Kubo (quick view) +
Pinata gateway, and a publish also has a Filecoin copy (not yet served through a Filecoin IPFS
gateway). The plan is to add **Filecoin hot-storage IPFS gateways** as a second real-availability
path and *then* evaluate deprecating Pinata. Until that serving gateway is live, Pinata stays — do
not remove it.

---

## 4. Invariant Register — what an "isolated" change can break

Each invariant lists the symptom if violated. If your edit touches a row, your change is not isolated.

| ID | Invariant | Enforced across | Symptom if broken |
|---|---|---|---|
| **INV-1** | The auth message string is **exactly** `"lit actions auth"` everywhere it is signed or verified. A Safe signs it as a `SafeMessage` of `hashMessage("lit actions auth")` and every Lit input carries `signatureScheme: 'erc1271'`; the gates ask the Safe's `isValidSignature` through `@s2s/soul2soul-shared/signature :: verifySafeSignature`. An EOA proof is recovery over the same message | client signer ↔ `libs/gates.ts` (`canRead`,`canPublish`,`canPreview`,`canReset`,`canReview`) ↔ `@s2s/soul2soul-shared/signature` ↔ `render/main.ts` ↔ `update/main.ts` | a different string, or a proof that names the owner key instead of the Safe → every gate fails → "cannot publish" |
| **INV-append** | The append-log contract (`S2SPublicationModuleV0_2`) MUST gate every append after the first to the genesis author. The first append is ungated and sets `genesisAuthor[genesis]` to its sender; later appends require `msg.sender == genesisAuthor`. The content item's public part names the same thing, the author Safe's bare `0x` address (`shared/src/manuscript/identity`), so both sides compare addresses and nothing else. Each append also records the version's `objectId` (`makeOffer(genesis, objectId, cid)`); `getLatestObjectId(genesis)` returns only the latest version's recorded id (there is no per-index getter), and the press checks the latest entry it reads against it when present. This is the existing author/publication gate **extended to guard appends**, not only the initial publish. | `S2SPublicationModuleV0_2._append` ↔ `resolveLatest`/`getHistory` (identity module — **stubs**, see GAP-1) ↔ `buildContentItem` | forgeable version history — anyone could append a new version to someone else's document |
| **INV-2** | The manifest document's **shape** matches between writer and reader. The manifest module (`src/manifest/src/S2SManifestModuleV0_1.sol`) holds one JSON document per version, read as `getManifest()` (current release) or `getManifest(version)` (the snapshot filed under that version). The document is `version` (`x.y.z`, or `d.x.y` on the dev lane), `gateway`, `ensRegistry`, `ensRecords`, `publicationFactory`, `recordsFactory`, `pkp` (eth address string), `litActions` (`prep`/`render`/`update` required; `maintainCache`/`repointArchive`/`encrypt`/`decrypt` absent when not deployed, never the empty string), and optional `capabilities` (`unsignedRender`, `offerPreview`). Release versions strictly increase and the last release is live; dev versions are ordered only against other dev versions, are never live, and stay out of `getVersions()`. The document names its own `version`; the module carries no `VERSION()`, and neither reader compares against one. A publication pins a version in its records module's `manifest_version` record; a pin at another version re-reads `getManifest(version)` and never falls back. `x.y.z` means: major when the shape changes, minor when an optional field is added, patch when an action CID is repointed. The flat record keys that preceded the document (`data_gateway`, `lit_action_prep`, …) are gone: nothing writes them, and no reader falls back to them. (Source of truth: `shared/src/protocol/schemas.ts :: manifestSchema` + `types.ts :: S2SManifest`.) | `shared/src/protocol/index.ts :: getManifest`, `press/actions/src/libs/protocol.factory.ts :: getManifest` ↔ `press/scripts/lit/release.ts` (`pnpm update-protocol`) | a document without `version`, a missing field, or an index that disagrees with the document makes every action throw; the writer files the document with `setManifest` |
| **INV-3** | `S2SPublicationModuleV0_2` (C1) storage layout is append-only. Never reorder/insert existing storage slots — the per-genesis `versions` log, `versionObjectIds` (added in V0_2 after V0_1's slots), `genesisAuthor`/`latestIndex`, whitelists, and deal/offer sets (see [publication/SPEC-publication-agreements](../publication/SPEC-publication-agreements.md) for the declaration-order slot list). An existing V0_1 proxy upgrades in place to V0_2 through its Safe using factory approval; no new publication is needed. | the UUPS proxy + every future implementation | upgrade corrupts the version log / objectId record / author map / whitelist / deal-offer sets |
| **INV-4** | Module discovery is per call site, and only some paths treat the Safe's list as proof. The action's `getDomainOwnerAndModules` asks the factory `moduleAddress(safe, kind)` and accepts a non-zero address that has code; it checks no Safe list, name, or role. The client's `authoring/publication.ts :: resolvePublicationModules` reads `getModulesPaginated`, tries the CREATE2 prediction first, and otherwise scans `NAME()` with `isPublicationModuleName` (plain or `V<n>`); records must return exactly `"S2S Records Module"`. `getProtocolControllerAndModules` scans `NAME()` only. The author-side gates (`shared/src/gates/modules.ts :: resolveAuthorModules`) read the Safe's module list and ask `supportsInterface` for the drafts and owner-history roles, with factory predictions only ordering the probes. | `getDomainOwnerAndModules`, `authoring/publication.ts :: resolvePublicationModules`, `getProtocolControllerAndModules`, `resolveAuthorModules`, neutralpress `getModuleAdresses` (Safe list + `NAME()`, a listed prediction wins) | a call site treats a factory answer as authority where the Safe's list is what proves a module → a disabled module is read; a name scan against a module the factory deployed → not found → publication "missing config modules" |
| **INV-5** | Provenance canonicalization in the verifier must replicate `metadata.ts` **byte-for-byte**: JCS (RFC 8785) of the schema-without-proof concatenated with JCS of the proof options, and `keccak256(toUtf8Bytes(...))` for the digest. A page without `proof.canonicalization = JCS-RFC8785` is refused. | `render/metadata.ts` ↔ any external verifier | signatures fail to verify; provenance unprovable. **Also see GAP-2 (JCS canonicalisation).** |
| **INV-6** | `contenthash_wrapped` round-trips between `toHexString` (write) and `contenthashToIPFS` (read) through shared's `encodeContenthashWrapped` / `decodeContenthashWrapped`. The record is EIP-1577 ipfs-ns: `0xe3` `0x01` + the CIDv1 bytes. `toHexString` converts any root to CIDv1 before encoding, so stock parsers accept the record and the multihash (and so the blocks) is unchanged. | `update/main.ts` ↔ `libs/evm.ts` ↔ `libs/ipfs.factory.ts` ↔ `shared/src/ipfs/contenthash.ts` ↔ `ENSResolverDirect`/`ENSResolverWithCCIP` | a CIDv0 root encoded as-is produces bytes no standard parser accepts, and the name stops resolving; keep the write CIDv1-normalised. Codec home: `shared/src/ipfs/contenthash.ts` (GAP-14). |
| **INV-7** | Action source is runtime-agnostic: works under both the Bun shim (`Lit.Actions.*`, global `ethers@5`, **no signing, no decrypt**) and real Lit nodes. One renderer, two runtimes, three render modes (`dev`: all stages on the runner; `preview`: render on Lit, unsigned, decrypting while a deal is in force; `publish`: render and update on Lit, signed). | `protocol/serverless` shim ↔ `protocol/actions/*` ↔ `shared/src/rendering/sequence.ts` | a mode dispatches a stage to a runtime that cannot do its work — a decrypting preview on the runner, or a signing run on the shim |
| **INV-8** | A redeployed action requires **two** on-chain updates that must stay in sync. `swap-action.ts` swaps the Lit group's action CID (INV-8b). `release.ts` (`pnpm update-protocol`) then runs in stages: it proposes the version's group with the new action CIDs when that group is absent, and a later run files the manifest document with `setManifest` (INV-8a/INV-2); the document write is its own Safe batch proposed to the protocol multisig (not auto-executed). `swap-action.ts` reminds the operator to run it afterwards. | `swap-action.ts` (group) **and** `release.ts` (group + document) | **desync footgun:** document-only → orchestrator runs an unpermitted CID → enclave rejects; group-only → orchestrator still fetches the stale CID (also still permitted) → silently renders old code; proposal-not-executed → nothing changes |
| **INV-9** | Chain assumptions: gates read the L2 (`evmRead('L2', …)`, Base 8453); provenance `verificationMethod` is `did:pkh:eip155:8453:<pkp>` (in-action metadata) / the author's bare `0x` address (digested content item). Both hardcode Base (8453). | `libs/gates.ts`, `libs/evm.ts`, `render/metadata.ts` | cross-chain deploys silently mis-attribute or mis-gate |
| **INV-10** | Write authorization is **not** uniformly `onlySafe`. Records module: `onlySafe`. Publication module (`S2SPublicationModuleV0_2`): whitelist/reviewer management, `admit`, `reject`, and upgrade = `onlySafe`; `makeOffer(genesis, objectId, cid)` is open — the first version of a genesis is never gated, and its sender becomes `genesisAuthor`; a whitelisted author or the safe becomes an agreement, anyone else a pending offer. Later versions require `msg.sender == genesisAuthor[genesis]`, so the publication cannot append onto someone else's genesis. `retract` is the genesis author's. ENS records `setText`/`batchSetRecords` = `onlyAuthorized`. The neutral publisher writes the root via the **PKP** to the L1 records contract, never the Safe. | `S2SRecordsModuleV0_1`, `S2SPublicationModuleV0_2`, ENS records contract, `update` evmWrite | wrong assumption about who can call → reverts, or a security hole if loosened. See the [permissions matrix](../publication/SPEC-publication.md#permissions) |
| **INV-12** | The PKP's eth address must be an **`authorizedCaller`** on the L1 ENS records contract (`ENSSubdomainRecordsContract` on mainnet), separate from the Lit group permission (INV-8). `deploy-l1.ts` prints `records.authorizeCaller(<PKP address>, true)`; the protocol Safe, as owner or `protocolAddress`, performs it. Rotating the PKP requires the same grant again. | `deploy-l1.ts` ↔ ENS records contract `.authorizedCallers` ↔ `update` `batchSetRecords`/`setText` | publish-time record writes revert `"Not authorized"` even when the group permits the key — two independent grants gate a publish (INV-8 use-key, INV-12 write-root). |
| **INV-11** | **Assets contract:** safe-app `AssetsBuilder` fetches `js/css/fonts/img/svg` from the publication's GitHub repo, builds an MFS dir, and emits an **`assetsCid`** into the publication config; the MERGED action copies that CID into the site root at **`/assets`**. Templates therefore reference assets by **root-absolute** paths (`/assets/...`). | safe-app `AssetsBuilder`/`config-builder` (producer) ↔ publication config `assetsCid` ↔ `update` (consumer) ↔ templates ↔ serving gateway | wrong/missing `assetsCid` → unstyled site; **and** any path-prefixing gateway (`/ipfs/<cid>/…`) breaks `/assets/...` → previews/sites must be served origin-per-CID (subdomain gateway / ENS·`.limo`), never a path gateway — see OPEN-TASK-1 |
| **INV-13** | **CID parity across storage tiers.** The Kubo `rootCid` is the **canonical** referenced identifier for both content files and rendered HTML. Filecoin uploads use a CAR built with the `unixfs-v1-2025` profile so the returned `rootCid` **equals** Kubo's CID for the same bytes; `neutralpress` asserts parity and warns on mismatch. The Filecoin `pieceCid` is a *separate* audit identifier, never referenced as the content's address. | `0xobsidian`/`neutralpress` CAR builder (`filecoin-pin`, unixfs-v1-2025) ↔ Kubo `add`/`dag/export` ↔ `FilecoinStorage.uploadJson`/`uploadTree` | a non-matching CAR profile → Filecoin `rootCid` ≠ Kubo CID → silent content-address divergence; readers fetch one root, durability pins another |

---

## 5. Gap Register — unsettled / WIP (intended design + flag)

| ID | Where | Intended | Actual (as read) | Impact |
|---|---|---|---|---|
| **GAP-1** 🔶 | `render/main.ts` / content model | derive provenance + identity from the item's digested public metadata | **SUPERSEDED** by `HANDOFF-content-item`. The new flat `S2SContentItem` (EIP-712-digested, the author Safe's bare `0x` address, `objectId` = EIP-712 digest, append-log contract = `S2SPublicationModuleV0_2`) replaces the old Lens-driven content model entirely. **Migration in progress in action code:** `libs/module.factory.ts` adapts `S2SContentItem` (IPFS) → flat `S2SBody` (replacing `lens.factory`); `render/main.ts` builds provenance from the item's public metadata (no longer a hardcoded placeholder — confirmed against live code 2026-08-06). **Tail remaining:** (a) type-rename incomplete — `render/metadata.ts` and `render/main.ts` still import/type as `S2SContentInfo`; (b) the client-side history readers `resolveLatest`/`getHistory` (`shared/src/manuscript/identity/verify-content.ts`) are still stubs logging "append-log contract pending" — the contract is no longer pending, so re-stamp the comment and wire them to `S2SPublicationModuleV0_2`; (c) **resolved:** the genesis is the top-level `identifier` field of the signed JSON-LD, so the tree-mutation gate reads an explicit signed value and no fallback is involved. | See `shared/src/manuscript/identity/` and `src/publication/contracts/src/S2SPublicationModuleV0_2.sol` |
| **GAP-2** ✅ | `render/metadata.ts` `canonicalize` | deterministic canonical JSON | **RESOLVED.** `canonicalizeProofPayload` signs JCS (RFC 8785) of the schema-without-proof concatenated with JCS of the proof options, so nested objects are canonical. The renderer and the update gate share the helper (`shared/src/metadata/proof-canonicalization.ts`); every page carries `canonicalization: JCS-RFC8785` on its proof, and a page without the marker is refused. | none |
| **GAP-3** ✅ | `render/metadata.ts` | choose one signing primitive | **RESOLVED (see §2.1).** Lit V3/Chipotle is TEE-based, not threshold. `getPrivateKey` (active) is correct; `signAndCombineEcdsa` (commented) is the removed Datil/Naga threshold primitive — delete the dead block. | trust root is TEE attestation + on-chain Base permissions, not honest-majority nodes |
| **GAP-4** ✅ | `protocol/actions/src` | one renderer, one gates impl | **RESOLVED.** One renderer stage. `libs/gates.ts` is the runtime adapter that binds the shared gate rules (`shared/src/gates/`) to `evmRead` and the proof verifier, so the rules have a single copy. | — |
| **GAP-5** ✅ | `update/main.ts` | single merged action | **RESOLVED.** The `cbor` action is gone — not in `config.json`'s permitted set, no `cbor/` directory. The merged `update` action is the sole root-builder. (The old note about a lingering `cbor` action is stale.) | none |
| **GAP-6** ✅ | dev/preview | — | **NOT A GAP — design decision (see §3).** `dev` intentionally omits the signature, keeping the colophon, to stay free on the Bun runner; it is for template/content iteration, not trust validation. `preview` pays for a Lit render only to make a gated body open, and is unsigned and unwritten by the `unsigned` input, not by the shim. The cheap path and the decrypting path are now two modes, not one. | reader should not expect either non-publishing mode to produce a signed page; that is by design |
| **GAP-7** | module upgradeability | consistent policy | `S2SPublicationModule` is UUPS-upgradeable (V0_1 proxies upgrade in place to V0_2); `S2SRecordsModuleV0_1` is immutable (`onlySafe`, constructor-bound) | asymmetric migration story |
| **GAP-8** | `getProtocolControllerAndModules` (`shared/src/protocol/index.ts`) | one resolution path | `dev` branch resolves `dev.soul2soul.eth` instead of `soul2soul.eth` | **vestigial** — `dev.soul2soul.eth` was an abandoned preview idea, superseded by the Bun-runner dev mode (§3). Branch should be pruned; do **not** infer that preview needs a parallel on-chain deployment (note: the in-action `ens.factory` copy has no dev branch) |
| **GAP-9** (was ⚠) | ~~`protocol/actions/src/libs/constants.ts`~~ — secrets injected, not embedded | **Action-side extraction complete 2026-08-07** (after the 2026-08-06 partial re-audit). `libs/constants.ts` **and** `renderer/constants.ts` are **deleted**; zero hardcoded endpoints/keys remain in `protocol/actions/src` (verified: no `transport-union.dev` / `drpc` / `alchemy` / `PINATA` hits). Gateway + RPCs now arrive via the `endpoints:` input field (`ipfsGateway?: string`, `rpcs: { L1: string[]; L2: string[] }`) on all three action inputs (prep/render/update), required via `requireFields`. Actions are now endpoint-source-agnostic. **Alchemy is NOT dead** (corrects the 2026-08-03 audit, per `handoff-actions-extract-constants.md` §1): it is live and a valid fallback; `rpcs` is an ordered **agnostic array** (`[drpc, alchemy]` today, anything tomorrow). Pinata keys were in `constants.ts` but already dead in the action path (Kubo-only, §3.2) — deleted with no parameter. | **Remaining (none on the action side):** (a) orchestrator source of `rpcs` is **still unwired** — `shared/src/rendering/sequence.ts` throws a `endpoints.rpcs not wired` placeholder per handoff §6; the caller must populate `endpoints.rpcs` before dispatch (publication records vs. protocol `rpc_base` vs. caller session — deferred decision). (b) **rotate the previously-exposed keys** (they lived in public immutable CIDs). See GAP-15. |
| **GAP-10** ✅ | action content store | production data store | **RESOLVED.** Lens is gone from the action path (`libs/lens.factory.ts` deleted; replaced by `libs/module.factory.ts` reading the latest cid from the publication module + IPFS cat). `api.testnet.lens.xyz` is no longer called by actions. Lens remains only on the **authoring** side (`shared/src/publication/new.ts`, `neutralpress/src/publication/new.ts`) — confirm whether it is being phased out entirely or retained for authoring. | see `module.factory.ts`; §3.2 for the Kubo-canonical storage model |
| **GAP-11** ✅ | `release.ts`, `getManifest`, `S2SManifest`, INV-2 key set | one PKP identifier | **RESOLVED.** `S2SManifest.pkp` is a single eth-address string; Chipotle uses only the PKP's eth address. The document is filed with `setManifest(version, json)`; no `tokenId`/`publicKey` field remains. | none |
| **GAP-12** (partial) | ~~safe-app `ConfigBuilder`~~, neutralpress `uploadConfig`, website-starter `LocalConfigBuilder` | one config builder | **Partial resolution (2026-08-07 drift check):** safe-app no longer has a local builder — it imports `ConfigBuilder`/`AssetsBuilder` from `@s2s/soul2soul-shared/safe-app` (shared is now canonical). **Two local implementations remain:** neutralpress `uploadConfig` (`publication/config.ts`) and website-starter `LocalConfigBuilder` (`scripts/local-config-builder.ts`). | consolidate the two remaining local builders into `shared` (safe-app already done); shape-drift risk now limited to neutralpress + website-starter. |
| **GAP-13** | Filecoin hot-storage IPFS gateway for HTML serving | second real-availability path for rendered HTML | **Gateway not yet implemented.** A publish now stores the rendered root and archive on Filecoin (≥2 committed copies), but no Filecoin IPFS gateway serves them; HTML availability remains Kubo (quick view) + Pinata gateway. Planned: Filecoin hot-storage IPFS gateways as a second real-availability tier; Pinata may deprecate after it lands. Until then Pinata stays doubled (§3.2). | see §3.2 storage tiers; OPEN-TASK-1 (subdomain gateway) is the Kubo-side counterpart |
| **GAP-14** ✅ | contenthash codec + CIDv1-for-subdomain conversion | one decode/encode + one display-label helper | **RESOLVED.** `shared/src/ipfs/contenthash.ts` owns `parseCID` / `decodeContenthashWrapped` / `encodeContenthashWrapped` / `toPreviewLabel`, exported from the zod-free `lit-actions` entry and the root barrel. `libs/evm.ts :: toHexString` delegates to `encodeContenthashWrapped(parseCID(cid).toV1())`; `libs/ipfs.factory.ts :: contenthashToIPFS` delegates to `decodeContenthashWrapped`. | none |
| **GAP-15** | `protocol/actions/src/libs/evm.ts` `evmRead` | transparent, fail-safe RPC reads | **Two bugs; (2) fixed 2026-08-06, (1) superseded by the GAP-9 extraction 2026-08-07.** (1) **Single live provider — SUPERSEDED:** the static `RPC_URLS[chain]` map (DRPC `[0]` + Alchemy `[1]`-403) no longer exists; `evmRead` now takes `rpcs: string[]` from action input and iterates that array (throws if empty). Redundancy is now whatever the caller supplies; the old Alchemy-403 dead weight is gone with the static map. (2) **Error masking — FIXED (2026-08-06):** `evmRead` collects every provider failure in a `failures: string[]` and throws one aggregated `Error` (`.failures` attached), so no failure is discarded. **Co-fix attempted & reverted:** transport-vs-revert distinction (`SERVER_ERROR`/`error.status` → failover vs `error.reason` → throw) tried but **reverted** — ethers v5 wraps transport `SERVER_ERROR` as `CALL_EXCEPTION` (`data="0x"`), indistinguishable from a contract revert, so transient failures threw instead of failing over (broke the `getDeals`-3× case — see SPEC-protocol-actions fetch-budget gotcha). Current: pure catch-all `continue` + aggregated throw. Contract revert reason still not singled out. | transport-vs-revert distinction **blocked** by ethers v5 wrapping — migrate the action read path off ethers (cf. §8 Q7) or tag heuristically by `error.data === "0x"`; until then catch-all + aggregated-error is the safe default. The old "remove Alchemy" recommendation is resolved by GAP-9 — `rpcs` is now caller-supplied, not a static map. |

---

## 6. Dependency edges (build/runtime)

- `neutralpress` → `0xobsidian` at runtime (waits for Obsidian plugin `"oxo-core"`; uses its active user, chains, Lens, Safe).
- everyone → `shared`. Note `shared` exposes narrow entry points beside `index` (apps): `lit-actions` (action bundles), `gates` (the gate rules and proof types), `signature` (ERC-1271 Safe proofs), `rendering/action-io` (zod runtime schemas for the one action that needs them — added 2026-08-19 for the 413 fix), `safe-app`, `protocol`, `filecoin`, `chain-secured`. Importing the wrong entry pulls the wrong build target.
- `shared/src/manuscript/identity/` — new module consumed by authoring surfaces (0xobsidian/neutralpress) at build time, not by action bundles. Exports: `buildContentItem`, `verifyBodyHash`, `jcs`.
- `shared/src/signature/` — ERC-1271 Safe signatures. Exports: `safeMessageHash`, `signSafeMessage`, `verifySafeSignature`; hashing is viem, signing and reads are injected. The action gate adapter and the author-safe signers use it.
- `protocol/actions/*` → `@s2s/soul2soul-shared/lit-actions` for the shared types and ABIs, plus the narrow `gates`, `signature`, and `rendering/action-io` entries (must stay bundleable into a single Lit Action file; no root barrel, no Node built-ins beyond the shim).
- `safe-app` → `shared/safe-app` + Safe SDK; runs inside the Safe{Wallet} iframe.

---

## 7. Per-component spec template (use for SPEC-<component>)

```markdown
# SPEC-<component>

## Responsibility
One sentence: what this component owns, and what it explicitly does NOT own.

## Boundary interfaces
### Consumes (inbound contract)
- <fn/type/record/event> — from <source> — shape — invariant refs
### Produces (outbound contract)
- <fn/type/CID/tx/event> — to <consumer> — shape — invariant refs

## Shared surface consumed (shared code bundled INTO this package)
- entry point used (`@s2s/soul2soul-shared` | `/lit-actions` | `/safe-app`)
- the specific shared fns/types this package imports — they compile into this build, so treat them
  as part of this package's own code (not an external service). List them so an agent editing here
  knows exactly which shared pieces it depends on.

## On-chain / network calls
- chain, contract, method, read|write, signer (EOA | Safe | PKP)

## Invariants this component must preserve
- INV-n: how it shows up here

## Local gotchas
- runtime constraints, dead code (GAP refs), footguns

## Safe-to-change vs do-not-touch
- green: edit freely | red: changing breaks a cross-cutting contract
```

---

## 8. Open questions to resolve before deepening the spec

1. ~~**GAP-3**: is the neutral-publisher signing key a true threshold PKP, or a Lit *wrapped key*?~~
   **RESOLVED (§2.1):** neither — Lit V3/Chipotle is TEE-based, single enclave-held derived key,
   on-chain permissions on Base. `getPrivateKey` is canonical.
2. ~~Is `dev.soul2soul.eth` a parallel full deployment or only a preview namespace?~~
   **RESOLVED:** neither — it was an abandoned preview idea, superseded by the runner's dev mode
   (§3). The `dev`-branch in `getProtocolControllerAndModules` is vestigial dead code (GAP-8).
3. ~~Where is `contenthashToIPFS` / `toHexString` defined and is the codec versioned?~~
   **RESOLVED:** `toHexString` in `libs/evm.ts`, `contenthashToIPFS` in `libs/ipfs.factory.ts`.
   Standard EIP-1577 ipfs-ns (`0xe3` `0x01` + CIDv1 bytes); `toHexString` normalises any root to
   CIDv1 before encoding and `contenthashToIPFS` decodes it. Both delegate to
   `shared/src/ipfs/contenthash.ts` (GAP-14). Detail in SPEC-protocol-actions.
4. ~~The *mechanism* for INV-8(b)...~~ **RESOLVED:** the binding is a Chipotle Group on Base
   (§2.1); `swap-action.ts` performs the group remove/add and is **manual + per-action**
   (`action_name` is hardcoded in the script), separate from `release.ts` which files
   the manifest document — see the INV-8 desync footgun. *Note:* the `cbor` action is still listed as
   permitted in group `s2s`, consistent with GAP-5 (dead path not yet pruned).
5. ~~Code-vs-design drift — publication membership.~~ **RESOLVED (current = feed-per-publication).**
   The component's job is a *queryable distributed content store* (content bodies + public
   metadata, bound to author). History: **Ceramic/OrbisDB** → stopped functioning → replaced by
   **Lens**. Lens exposes almost no queryable parameters — effectively only the **feed address** —
   so the original *query-by-tag* idea (2025-10 thread) was abandoned and content is associated
   with a publication via a **per-publication feed**. The code (`lens.createFeed`, `feed`-scoped
   queries) is therefore current and correct. **Lens is the acknowledged weak/swappable link**
   (implementation-level, §0); the real contract is "indexable distributed store keyed by a
   publication identifier." *Doc drift:* `action-flow-diagram.md` still names OrbisDB
   (`getBodyOnce`/`getRipplesOnce`, "DB as OrbisDB") — stale from the Ceramic era; rewrite to Lens.
6. **Human authorship — out of scope for this (implementation) spec.** Proving *human* authorship
   (vs wallet ownership), explored via personhood attestations, is a **protocol-level requirement**
   deferred to the separate protocol-spec exercise (§0). Current provenance records a Lens identity
   + wallet only; that is the implementation's actual behavior and is correct *as an implementation*.
7. **Open: does Chipotle still force `ethers@5` in Lit Actions?** The monorepo carries **both viem
   (preferred) and ethers**, because the old Lit runtime injected `ethers@5` as an action global;
   Chipotle's sandbox is Deno-based and it's unconfirmed whether ethers is still required.
   - If still required: the dual stack stays; the rule is that any **shared** function usable from
     both sides must produce identical results under either lib, and the part to single-source is
     the **record-key set + `S2SManifest` shape** (not the read impl) — INV-2.
   - If no longer required: the action can move to viem and the two `getManifest` impls collapse
     into one (full dedup). Verify against Lit Chipotle action-runtime docs.

## 9. Open tasks (tracked work items, distinct from gaps)

- **OPEN-TASK-1 — preview subdomain CID gateway on the self-hosted Kubo node.** Stand up a
  dedicated gateway host `preview.transport-union.dev` so each preview root is viewable at
  `https://<cid>.preview.transport-union.dev/…`, giving every preview its own **origin**.
  **This is required, not cosmetic:** templates and assets use **root-absolute** paths
  (`/assets/...`, `/posts/...`, per INV-11). A *path* gateway (`/ipfs/<cid>/…`) reparents the
  site under a prefix, so every root-absolute reference resolves against the gateway root and
  breaks. Origin-per-CID is the only way previews render like the published site (ENS·`.limo`
  is likewise origin-per-name). **IPNS is explicitly rejected** — propagation is too slow for a
  per-render preview. The MERGED action already produces and pins the root CID to the Kubo node
  in `dev` and `preview` (`preview=true`) without an on-chain write, so this gateway is the natural
  way to view it.
  **Implementation constraints (IPFS subdomain-gateway spec):**
  - The subdomain label **must be a CIDv1 in Base32**. The MFS root is CIDv0 (`Qm…`, Base58),
    which is case-sensitive and invalid as a DNS/Origin label, so every preview link passes it
    through `toPreviewLabel` (`shared/src/ipfs/contenthash.ts`) and builds the label from the v1
    string. Re-encoding is loss-free (same multihash).
  - Standard scheme namespaces the label as `<cidv1b32>.ipfs.<host>`. A bare
    `<cid>.preview.transport-union.dev` (no `ipfs` label, as described) is non-standard and needs
    a custom reverse proxy; the namespaced form works with Kubo's native subdomain gateway.
  - Needs wildcard TLS for the chosen scheme (`*.ipfs.preview.transport-union.dev` or
    `*.preview.transport-union.dev`).
  *Status: **deployed**; the design was worked out in a prior thread (2026-06-14). Decided:
  Kubo-native subdomain gateway (`Gateway.PublicGateways["preview.transport-union.dev"]` with
  `UseSubdomains: true, Paths: ["/ipfs","/ipns"]`), which yields the **namespaced** scheme
  `<cidv1b32>.ipfs.preview.transport-union.dev` and serves root-absolute paths correctly.
  Remaining hard requirements: (1) **wildcard DNS** `*.preview.transport-union.dev` → server IP;
  (2) **wildcard TLS via DNS-01** — `certbot --nginx` uses HTTP-01 and cannot issue wildcards, so
  use a DNS plugin or `--manual --preferred-challenges dns`; (3) CIDv1 Base32 as above. The
  gateway supplements Pinata; author-cli and neutralpress preview links use the preview origin.*

  **Deployed state + client wiring:** the gateway is live; author-cli and neutralpress build
  preview links through it, while 0xobsidian links to the path gateway. Concretely:
  - **Gateway (deployed, nginx on the Kubo host):** `preview.transport-union.dev` rewrites
    `<cid>.preview.transport-union.dev/<path>` → `/ipfs/<cid>/<path>` (proxies to
    `ipfs.transport-union.dev`). This is the **bare-`<cid>` non-namespaced** form (no `ipfs.`
    label) flagged above as non-standard — implemented via the custom reverse proxy. The host
    regex `^(?<cid>[a-z0-9]+)\.` is **lowercase-only**, so the subdomain label **must be CIDv1
    (base32)**; a CIDv0 (`Qm…`, base58, mixed-case) does **not** match and will not resolve.
    Root-absolute `/assets/...` resolves correctly here because the CID lives in the host
    (origin-per-CID), not the path.
  - **safe-app — wired (reference pattern):** `s2s-app.ts:220` builds the preview link as
    `https://${rootCid}.preview.transport-union.dev`; `s2s-app.ts:119` converts the on-chain
    CIDv0 → CIDv1 via `CID.decode(bytes).toV1().toString()` before constructing the label.
    `multiformats` is a safe-app dep (`^13.4.1`).
  - **author-cli and neutralpress — wired:** `author-cli` `core/author.ts:1196` and neutralpress
    `render/render.helper.ts:208` build
    `https://${toPreviewLabel(cid)}.preview.transport-union.dev/...` with the shared helper. The
    gateways' lowercase host regex means the label is always v1.
  - **0xobsidian — path link only:** `src/filecoin/filecoin.view.ts:215` links to
    `https://ipfs.transport-union.dev/ipfs/<rootCid>`; it builds no preview-subdomain link.

- **OPEN-TASK-2 — pin down the non-publishing modes' unsigned guarantee (safety).** Preview HTML
  must carry a proof with **no** `proofValue` rather than a *failing* one. Since 0.1.4 the render
  action reads `unsigned` and skips only the key read, so a dev or preview render through that
  action carries the full colophon, provably unsigned; a dev render against an action pinned before
  0.1.4 reaches the same shape through `metadata.ts`'s `try/catch`, where the Bun shim's
  `getPrivateKey` throws. One case remains: a shim that returns a dummy key instead, which would
  emit a present-but-unverifiable `proofValue`, dangerous if a preview page ever reached a
  production origin. Releasing and pinning the 0.1.4 render action closes the older-action case.

- **OPEN-TASK-3 — object-ify + pre-flight-validate action I/O.** Refactor every Lit action to take a
  single **typed input object** (standardize away from scattered injected globals) and return a typed
  output object. Define one **zod schema per action input/output in `shared`** (authored from each
  action's Consumes/Produces table in SPEC-protocol-actions). **`renderwithLitActions` validates the
  assembled input before dispatch** (client-side, where zod is fine) — failing with the named field
  *before* paying the Lit render cost — and validates the output on return. Keep a tiny
  dependency-free in-action `requireFields` assert as a backstop (the bundle stays zod-free, INV-7).
  Notes: this is **developer-ergonomics/shape-correctness, not a trust boundary** (security stays the
  on-chain gates + TEE). Resolved: `bodySchema`↔`S2SBody` now a discriminated union (`protocol/types.ts` + `publication/validation.ts`),
  `S2STemplateConfig`/`S2SCollection` single-sourced in `protocol/types.ts`.
  **Test coverage:** which tests exist for action I/O + the preview sequence, and their status
  (stale/missing/skipped), are recorded in **SPEC-protocol-actions §Test coverage** — including the
  fixture requirement (bytes32 genesis, not Lens id) and the `.env` gaps that currently make the
  live preview test silently skip. Specs carry the coverage map; test code lives in the repo.

## 10. Working environment for an isolated agent (Hermes-harness / sandboxed container)

This spec assumes the editing agent may be running **isolated in a Docker container** (e.g. a
Hermes-harness agent), not a developer's pre-configured machine. Verify these before editing:

- **pnpm workspace.** This is a `pnpm` monorepo (`pnpm-workspace.yaml`); packages reference each
  other via the workspace protocol, not published versions. **A dependency used by multiple
  packages belongs on `shared`'s `package.json`, not duplicated into each consumer's** — consumers
  get it transitively through the workspace link. Do not `pnpm add <pkg>` into a consumer if the
  real fix is adding it to `shared` (this *is* the single-source rule, §0, applied to dependencies).
- **`pnpm install` may not be possible inside the agent's own container.** Confirm, before assuming
  otherwise: whether `node_modules`/the pnpm store is **pre-populated in the image**, vs whether the
  agent must run install itself; and whether the container has **registry network access at all** —
  sandboxed containers are commonly egress-restricted to an allowlist (e.g. `registry.npmjs.org`
  reachable, most other domains not), which silently breaks any install/build step that reaches
  outside it. **Do not assume install succeeds; check first**, the way action code must not assume
  Node built-ins exist (INV-7) — same class of environment precondition.
- **The `lit-actions` bundle constraint is a dependency-graph rule, not just a code rule (extends
  INV-7).** `zod` is correctly a dependency of `shared` (for `index.ts`/`/safe-app`), but **no import
  path from `@s2s/soul2soul-shared/lit-actions` may reach it, even transitively** through another
  shared module. This is exactly the kind of thing a partial/incremental edit can violate without
  the editor noticing — check the actual resolved bundle, not just the direct import list, before
  declaring an action-side change safe (relevant to OPEN-TASK-3).
- **Monorepo build/install command sequence, workspace conventions, and CI tooling** are
  intentionally **not** specced here — that is operational documentation for `AGENTS.md` /
  root `README.md`, not system-contract knowledge. If those are missing or stale, flag it rather
  than guess the commands.

---

*Next: confirm this skeleton, then I read each package end-to-end and fill in SPEC-protocol-actions and SPEC-contracts first (they carry the most invariants), followed by the front-ends.*