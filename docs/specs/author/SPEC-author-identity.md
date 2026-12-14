# SPEC-author-identity — 0xobsidian (author identity, Safe, key custody)

> **Parent:** [SPEC-author](SPEC-author.md) — the authoring front door. Sibling:
> [SPEC-author-publishing](SPEC-author-publishing.md), which runtime-depends on this package.
>
> **Audited against live code:** 2026-08-03. Handle registry read against `S2SRegistry.sol`
> and `scripts/deploy-registry.ts` on 2026-12-01.
>
> Component spec for `0xobsidian/` — Obsidian plugin id **`oxo-core`**, the **author identity &
> account** layer. Read **SPEC-00** first; types from **SPEC-shared**. It is the runtime dependency
> of **SPEC-author-publishing** (which reads the active user/accounts from it). Follows SPEC-00 §7.
>
> Invariants touched: INV-1 (the author proves its identity to the gates by a signature over the
> `"lit actions auth"` digest) and INV-10 (the Safe acts, a key signs), plus the cross-chain
> **same-address** Safe requirement (SPEC-contracts-ens).

## Responsibility

Owns **who the author is** and **their wallet**: a generated keypair (EOA), per-chain **ERC-4337
Safe smart accounts** (gasless via a pimlico paymaster), and the author's **Lens account/profile**.
Also provides shared infra handles (LitService, Lens, IPFS/pinning) to dependent plugins.
Does **not** own publications, content authoring/encryption, or render triggering — that is
neutralpress, which *depends on this plugin*.

**Broader intent (scope beyond S2S).** `oxo-core` is designed as a **general-purpose web3-primitives
provider for the Obsidian ecosystem** — exposing IPFS, blockchain accounts (4337 Safes), Lens, and
Lit to *any* Obsidian plugin, not just S2S. neutralpress (S2S publishing) is **one consumer**. So
this package is closer to reusable *infrastructure* than to S2S domain logic (cf. the
protocol-vs-implementation split, SPEC-00 §0) — its API surface should stay S2S-agnostic, and the
S2S-specific imports it currently carries (e.g. `S2SBody`/`S2SContentInfo` types) are a slight
layering smell worth watching.

## The handle registry

A handle is a unique public name. One address holds at most one handle, and one handle names
exactly one address. On chain the handle is the bare name, `alice`; the CLI prints it as
`alice.s2s`, and that suffix is a display convention only. There is no ENS name, no DNS record and
no onchain suffix: the mapping is the storage of the `S2SRegistry` contract on Base.

A handle is the identity and the name the CLI files the author under. The Safe's records module
holds the bio, read and written by `s2s author bio`
([SPEC-author-cli](SPEC-author-cli.md#the-author-profile-records-s2s-author-bio)), and the authored
works list, read and written by `s2s works`
([below](#the-authored-works-record)). The name is resolved by contract; the bio is a string a
page may show.

`S2SRegistry` is an `ERC1967Proxy` in front of an `S2SRegistry` implementation. The proxy is the
registry address and the CLI and readers use it; the implementation behind it holds the code.
`upgradeToAndCall` is authorized only for `protocolSafe`, `initialize` runs once through the
proxy's construction call, and storage is append-only across upgrades: no slot is reordered or
deleted, and a new address is appended to the address block. There is no owner and no pause.

It keeps one live entry per handle, with the fields `safe` (the owner), `handle` (the exact
registered spelling), `version`, `registeredAt` and `recordsLocation`. The two reads are the
mapping in both directions: `resolve(handle)` returns the owning address or the zero address, and
`nameOf(owner)` returns the handle or the empty string. `entry(handle)` returns the whole live record.

`recordsLocation` is the records module the owner named at registration. It is written as given;
the registry does not check that it belongs to the owner. The owner may move it later with
`setRecordsLocation`, which requires only a live handle, e.g. after installing a new records
module.

## The authored works record

AUTHOR-9 asks every account for a public list of its works. This build keeps that list on the
author Safe's records module under the key `works`, as one JSON value
([SPEC-author-cli](SPEC-author-cli.md#the-authored-works-list-s2s-works)). It is the author's
assertion, not a derived index: the Safe's `onlySafe` write is the whole curation rule, and anyone
can read it with one call.

**One read, not many.** `getRecord('works')` returns the entire list. The module supports
enumeration with `getAllKeys`, but enumerating one key per work would make a portability read
proportional to the corpus; one value makes it one call. The cost is in the write: every append
rewrites the value, which is why the CLI caps it at 16384 bytes and refuses the write rather than
truncating.

**The publication is the module, not the Safe.** A publication Safe can own several publication
modules, and `authorOf(genesis)` and `hasDeal(genesis)` are reads on the module. Recording the Safe
would name the owner of the module rather than the ledger the work is written on, and a reader
checking the claim would have to guess which module was meant. The module address is the only value
that resolves to exactly one append log.

**The path is the preview's.** The render path is a presentation decision — the publication's
template and `createPath` derive it, and the author may move a page without changing the genesis or
the publication. Recording it beside the genesis lets a reader link the work without re-rendering
the publication, so `works append` always runs the render and records the path it returned; a
render that produces no root-absolute path is refused rather than recorded without one. An entry
read from an older record without a path is shown without one and left as it is. It is a path,
never a URL: the host that shows it chooses the origin.

**The row names the work.** A works row shows the title in the genesis's place: the byline is
what the reader needs, and 64 hex digits name nothing to them. The genesis stays in the record and
in the JSON because `works remove` takes it, or resolves one from a note; an entry from an older
record without a title shows its genesis instead.

**No agreement list.** AUTHOR-9 also names agreements, and this record does not carry them. They
are read from the publication's own log (`getDeals` / `getOffers`), which is the ledger that can
prove them; a copy here would be an assertion the CLI could not verify. The derived half of the
byline remains the check on the authored half.

### Handle name rules

The rules are byte rules on the raw UTF-8 bytes, checked in this order: length 3 to 32 bytes; then
the bytes `a-z`, `0-9` and `-` only; then no leading, trailing or doubled hyphen; then reservation;
then the skeleton claim; then the cooldown. Uppercase is rejected, never folded, and
`InvalidChar(index)` names the first offending byte. The same structure check runs in `reserve`,
`unreserve` and `assignReserved`, so governance cannot reserve or assign a spelling `register`
would refuse.

### The skeleton

The skeleton is the name lowercased, then every `-` removed, then one pass over the remaining
bytes mapping `0` to `o`, `1` and `i` to `l`, `5` to `s`, `rn` to `m`, and `vv` to `w`. Hyphens go
first, so `corn`, `cor-n` and `c0rn` all fold to `com`: a hyphen between `r` and `n` does not
suppress the fold. The skeleton is what the one-name-per-spelling rule keys on: `alice`, `a1ice`,
`al-ice` and `allce` all claim the same name. `skeletonOf(handle)` is public, pure and canonical
even for input `register` refuses, and validation uses the same function, so `check` cannot
disagree with `register`.

### Reserved names and governance

Governance can `reserve(handles)` and `unreserve(handles)` the skeletons of a list of names, and
`assignReserved(handle, owner, recordsLocation)` a reserved name to a free address. It can also
`transferGovernance`. `initialize(protocolSafe, governance)` fixes the protocol Safe and
governance; the deploy script defaults governance to the protocol Safe, so the two start as one
address unless the operator names another. `transferGovernance` changes governance only and does not move upgrade
rights; `setProtocolSafe` is the reverse, moving upgrade rights and nothing else, and refuses the
proxy's own address with `NotSelf`, which would leave no reachable upgrader. Its governance
limits are explicit: governance cannot change a live entry's `safe`, `version` or
`recordsLocation`; only the owner can move `recordsLocation`, through `setRecordsLocation`, and
no function moves the other two. There is also no way to release a handle on another address's
behalf. `assignReserved` refuses an entry that already exists, so it can give away an unclaimed
reserved name but never move one that is live. It leaves the reservation set, so a released
assigned name returns to the reserved pool, not to public registration.

### Release, cooldown and versions

`register(handle, recordsLocation)` is called by the owner itself and reverts `AlreadyRegistered`
before it looks at the name; `release()` deletes the entry and frees every spelling of its
skeleton. A release starts a 90-day cooldown on that skeleton, during which no one may register
it, including the address that released it. Versions are keyed to the skeleton, not to the spelling:
`lastVersion[skeletonHash]` survives the release, so after `alice` is released and the cooldown
passes, `al-ice` registers at version 2, not 1. `versionOf(handle)` reads the same slot for every
spelling of the skeleton, and the next registration gets the previous version plus one, so a
version is never reused. A first registration is version 1.

`check(handle)` returns `(available, reason)` and is caller-independent: it does not consider
whether the caller already holds a handle, and `register` still reverts `AlreadyRegistered` in that
case. The reasons are 0 free, 1 invalid character, 2 invalid length, 3 invalid hyphen, 4 reserved,
5 skeleton taken by another spelling, 6 cooling down, 7 this exact handle already registered.
Structure reasons precede the storage checks. `isAvailable(handle)` is the boolean form: true
exactly when `check` returns reason 0, sharing the same internal path so the two cannot disagree.

### Registration and deployment

There is no authorship check. Any address may claim a free name: `register(handle,
recordsLocation)` writes the caller as the owner, and `check(handle)` is the only preflight. The
CLI submits that call from the author Safe, so the owner the registry records is the Safe and
never a signing key: `nameOf(safe)` is the author's handle and `resolve(handle)` returns the Safe.
No render, gate, index or reader reads a handle today; the byline is the Safe's address. The
name rules, skeleton, reservation, cooldown and version are the registry's only refusals. The
registry is an `ERC1967Proxy`; `initialize(protocolSafe, governance)` runs once through the
proxy's construction call and fixes the protocol Safe and governance, both of which must have
code. The protocol Safe is the only upgrader.

`pnpm deploy:registry` reads `PROTOCOL_PRIVATE_KEY`, refuses a chain that is not Base, requires
`PROTOCOL_SAFE_ADDRESS`, and accepts `GOVERNANCE_ADDRESS`, which defaults to the protocol Safe and
must have code when set. It reads `protocolSafe()` and `governance()` back from the proxy before
printing the addresses. The address it prints is the proxy, not the implementation.
`RESERVED_HANDLES` is an optional comma-separated seed list: every name is checked against the
handle byte rules before the first deploy, so one bad seed sends nothing; once the registry exists
the list is reserved, signed by the deployer when it is governance and printed as a call
otherwise, and a reverted reserve receipt fails the run. The registry address the CLI reads is not
part of this deployment record; see [SPEC-author-cli](SPEC-author-cli.md#the-author-rename-s2s-author-rename).

### Non-goals

A handle is not an NFT and not transferable. There is no token, no transfer function and no market:
the owner claims the name and only the owner can release it.

A handle is not recoverable by governance. Governance can reserve a free name and assign it to a
free address, but it cannot reassign a live handle. If the owner's keys are lost, the handle stays
with the address; the registry is not a recovery mechanism.

A handle is not an ENS name or a DNS name. It is not a subdomain, it has no resolver outside this
contract, and `.s2s` is not stored on chain.

## Runtime context

Obsidian plugin, **esbuild**-built, with browser polyfills (`polyfills.js`) and a `fetch-interceptor`
(to make web3/Lens SDKs work in Obsidian's Electron environment). Entry `main.ts` (`OxO extends
Plugin`) → `MainController` orchestrates everything. Settings hold `authors[]`; the **active** author
drives init.

## Boundary interfaces

**Consumes:** Obsidian Plugin API; `permissionless` + pimlico (4337 bundler/paymaster); Lens SDK;
Pinata + remote Kubo; shared `LitService` + types.

**Produces (to neutralpress, via the loaded `oxo-core` plugin instance):** the active **`IOXOUser`**
(`{name, active, eoa, private_key, lens?, safe?}`), the per-chain **`account`** map
(`{[chain]: PermissionlessSafeService}`), handles `lit`, `lens`, `pinata`, `ipfs`, `waap`, and
**`storage`** (`FilecoinController` — CAR builder + dual-path upload to Kubo/Filecoin SPs).
neutralpress reads these off `app.plugins.plugins["oxo-core"].ctrlr`.

## Shared surface consumed (bundled into the esbuild output)

Entry point: **`@s2s/soul2soul-shared`** (full index — esbuild handles tree-shaking). Imports:
`LitService` (Chipotle, `prod`); types `S2SBody`, `S2SContentInfo`, `S2SPublicationConfig`,
`S2SRipple`, `S2STemplateConfig`; and Lens helpers (`postToLens`/`updateToLens` family) +
content types (`S2SPublicContent`, `S2SToEncrypt`, `S2SContentItem`) where used. These compile into
the plugin bundle — part of this package's code.

## Sub-component map

| path | role | state |
|---|---|---|
| `main.ts` | `OxO` plugin (onload, settings tab, builds `MainController`) | live |
| `main.ctrlr.ts` | `MainController` — `account` map, `pinata`, `lit` (shared), `lens`; init/newAuthor/initChain | live |
| `user/user.ts` | `OXOUser` — keypair gen (`Wallet.createRandom`), EOA derive, Safe addr, Lens link | live |
| `user/author.modal.ts`, `user/ens.ts` | author UI + ENS helpers | live |
| `eth/permissionless.safe.service.ts` | per-chain **4337 Safe** (publicClient + pimlicoClient + signer) | live |
| `eth/` (safe.contracts, *.abi, tx.factory, provider.factory, chains.factory, waap.service) | Safe contracts/ABIs, tx building, chains | live; **ABIs overlap shared** |
| `paymaster/` (userop.factory, paymaster.factory) | 4337 user-op + paymaster sponsorship | live |
| ~~`lens/lens.ctrlr.ts`~~ | ~~`LensService` — profile check/register, posting (local)~~ | **gone** — file removed (2026-08-07 drift check). Only commented-out remnants remain (`main.ctrlr.ts`: `lens: any` fields + commented `checkLensProfile`/`addLensAccount` calls; `settings.ts`: commented Lens-profile UI). Reconcile whether lens is fully dead — residual `lens: any` fields still typed. |
| `ipfs/` (pinata.ctrlr, remotekubo.service, ipld.factory, pin.factory) | pinning + IPFS (local); **`addJson()`** for dual-path upload | live |
| ~~`lit/_lit.service.ts`~~ | ~~old Lit SDK service (Naga/Chronicle Yellowstone, PKP minting)~~ | **removed** (was DEAD — pre-Chipotle, superseded by shared `LitService`). File deleted; shared `LitService` is current. |
| `filecoin/filecoin.ctrlr.ts` | `FilecoinController` — CAR builder (filecoin-pin, unixfs-v1-2025), `uploadJson` (Filecoin SPs), `uploadToKubo` (delegates `addJson`), `retrieveJson` | **NEW** |
| `settings.ts`, `settings.factory.ts` | persisted `authors[]` (incl. encrypted `key_blob`); `kubo_url` defaulting to `ipfs.transport-union.dev` | live; **plaintext never written** |
| `keystore/keystore.ts` | `IKeystore`, `SafeStorageKeystore`, `PlaintextKeystore` fallback | **NEW** — Track A |
| `keystore/spike.ts` | safeStorage reachability check (A0) | **NEW** — Track A |

## Key flows (from FLOW.md)

- **Init:** `onload` → `MainController.init()` (account map, pinata, shared LitService, LensService)
  → find active author → `OXOUser` (generate keypair if missing) → `checkLensProfile` /
  `addLensAccount`. No active user → stops with a Notice.
- **New author:** `newAuthor()` → OXOUser (keypair) → `initChains(['ETH_MAINNET','BASE'])` →
  `connectToFreshSafe()` (4337) → `addLensAccount` (Lens `createAccountWithUsername`) → save settings.
- **Per-chain:** `initChain(chain)` → `PermissionlessSafeService` (publicClient + pimlicoClient +
  signer) → connect/create Safe.

## Invariants this component preserves

- **INV-1 origin:** authority is the author Safe's. A manuscript carries no author signature:
  authorship is the chain record, the publication module's `authorOf(genesis)` and the `Entry.author`
  of the append that published the item, and the Safe's own append transaction is the authorisation.
  The `"lit actions auth"` proof remains: it is the packed owner signatures over the Safe's
  `SafeMessage` of `hashMessage("lit actions auth")`, and every Lit input carries
  `signatureScheme: 'erc1271'`. A gate hands that proof and digest to the host's verifier, which
  asks the Safe's own `isValidSignature`; the Safe's threshold decides, so no owner set is read at a
  block. A reviewer, or any other EOA identity the publication admitted, signs for itself with
  `scheme` absent or `'eoa'`.
- **INV-10 (the actor split):** the Safe acts and a key signs. The author's key signs the Safe's
  messages and the Safe's own transactions; the Safe is `public.author`, the identity the gate
  checks, and `msg.sender` for its writes. The manuscript does not carry the key's signature, so
  there is no proof field to name the wrong signer.
- **Cross-chain same-address (SPEC-contracts-ens):** the author Safe address must be consistent so
  it can be the ENS subnode owner (L1) and the gated identity (L2). Safe-address determinism is owned
  here (4337 Safe deployment) — do not change derivation casually.

## Local gotchas / gaps (incl. single-source-of-truth violations)

- **`lit/_lit.service.ts` removed** (was dead — pre-Chipotle: `@lit-protocol/*` SDK, `nagaTest`,
  `CRONICLE_YELLOWSTONE`, PKP minting). File deleted; shared `LitService` is current. Done.
- **`lens/lens.ctrlr.ts` gone** — file removed; only commented-out remnants in `main.ctrlr.ts`/
  `settings.ts` (`lens: any` fields + commented calls). Reconcile residual typing + whether the
  neutralpress `oxo.ctrlr.lens.createFeed` call (publication/new.ts) still resolves here.
- **Duplication to consolidate into `shared` (SPEC-00 single-source rule):** Safe factory/
  implementation **ABIs** (`eth/*.abi.ts`) overlap `shared/contracts`; **IPFS/Pinata**
  (`ipfs/*`) overlaps `shared/ipfs` + `shared/pin`; **Lens** posting overlaps `shared/lens`. Each is
  a candidate to dedupe into shared (note: neutralpress likely duplicates some of the same).
- **`IPKPInfo` local type** (`name, tokenId, publicKey`) carries the vestigial pre-Chipotle PKP
  fields (cf. GAP-11).
- **`lit`/`lens` typed `any`** on MainController — weak boundary; tighten to shared types.
- **Private key at rest:** the author `private_key` is encrypted via Electron's
  `safeStorage` (delegates to macOS Keychain / Windows DPAPI / Linux Secret Service)
  before being written to disk. The in-memory `OXOUser.private_key` remains
  plaintext for signing; the on-disk `key_blob` (base64) is encrypted. See
  `src/keystore/keystore.ts` for the implementation, `src/keystore/spike.ts` for
  the runtime check that verified `safeStorage` is reachable.
- **Linux degraded mode:** on headless/minimal Linux where `isEncryptionAvailable()`
  is false, the `PlaintextKeystore` is used with an explicit logged warning on every
  use (no silent fallback). Install `gnome-keyring` or `keepassxc` and restart
  Obsidian to enable encryption.
- **A Safe above threshold 1 refuses in the plugin.** `PermissionlessSafeService.signMessage` packs
  one owner signature and throws when the Safe's `getThreshold()` is above 1, naming the Safe app;
  the remaining owners sign there. A manuscript takes no signature; the Safe's append transaction
  is the authorisation.

## Safe-to-change vs do-not-touch

- 🟢 author UI/modal, settings layout, chains list, dead-code removal (`_lit.service`).
- 🔴 keypair generation/derivation; Safe-address determinism (cross-chain + ENS ownership); the
  signer used for `"lit actions auth"` (INV-1); the `oxo-core` plugin id and the `ctrlr` surface
  neutralpress reads.

## Test seams

- `OXOUser`: keypair gen + EOA/Safe address derivation are pure → unit-test determinism.
- `PermissionlessSafeService`: existing `test/integration/safe.service.test.ts` is the seed; assert
  the Safe address is stable across chains for the same owner.
- Auth: assert the Safe's `isValidSignature` answers the magic value for a packed owner signature
  over the `SafeMessage` of `hashMessage("lit actions auth")`, and that a proof naming the Safe is
  admitted while one naming its owner key is not.
