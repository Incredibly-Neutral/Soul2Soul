# SPEC-publication-overview — the publication across its parts

> **Type:** overview branch. Part of the PUBLICATION domain; its twin, which carries the invariants and
> the record index, is [SPEC-publication.md](SPEC-publication.md). This file carries the model, the
> anatomy, the lifecycle and the old → new path history. It is **not** a component spec: the detail
> lives in the branches, and where this file and a branch disagree, the branch wins for its own area.
>
> **Read first:** [SPEC-00](../system/SPEC-system-contract.md) (system contract + invariants).
>
> **Children:** [`publication/SPEC-publication-account.md`](SPEC-publication-account.md),
> [`publication/SPEC-publication-agreements.md`](SPEC-publication-agreements.md),
> [`publication/SPEC-publication-review.md`](SPEC-publication-review.md),
> [`publication/SPEC-publication-admin-app.md`](SPEC-publication-admin-app.md),
> [`publication/SPEC-publication-look.md`](SPEC-publication-look.md),
> [`publication/SPEC-publication-storage.md`](SPEC-publication-storage.md).
>
> **Dependencies (siblings, not children):** [SPEC-shared](../system/SPEC-shared.md) (types, orchestration,
> `cid-view`), [SPEC-protocol-actions](../press/SPEC-protocol-actions.md) (the press: gates, decrypt, render,
> tree write), [SPEC-contracts-ens](SPEC-contracts-ens.md) (naming, `contenthash_wrapped`, the root
> write), [SPEC-author](../author/SPEC-author.md) (the other side of every offer).
>
> **Restructured:** 2026-10-30 — `SPEC-contracts-publication`, `SPEC-safe-app`, `SPEC-website-starter`
> and `SPEC-contracts.md` were folded into this tree. See [Old → new paths](#old--new-paths).
>
> **Audited against live code:** 2026-12-18 (`S2SPublicationModuleV0_2`,
> `S2SPublicationModulesFactoryV0_1`, the safe-app init and the shared gate reads). The 2026-10-30
> reading covered the fold at `85e9671`; no chain state was read — see [Not verified](#not-verified).

---

## The model in one paragraph

A publication is **an account that can say yes**. It is a Safe, deterministically derived from its name
and living at one address on two chains, carrying two modules on Base: one that holds agreements, and one
that holds a handful of string records. A work arrives as a **signed object** (an author's `genesis` plus
a CID); the publication either already agreed to it (**agreement**) or has not decided (**offer**), and only
the Safe can move a work from one to the other. What the publication _is_, visually, is a repo of templates
compiled to a CID and referenced by a record; what it _publishes_ is a tree of rendered HTML under a root
CID, whose only authoritative pointer is an ENS `contenthash_wrapped` record that the publication cannot
write itself. Everything a holder does is a Safe transaction; everything a reader sees is a CID.

## Anatomy

| piece      | what it is                                                               | child                                        |
| ---------- | ------------------------------------------------------------------------ | -------------------------------------------- |
| account    | Safe + `S2SPublicationModuleV0_2` (proxy) + `S2SRecordsModuleV0_1` (proxy) | [account](SPEC-publication-account.md)       |
| agreements | offer/agreement sets, version log, whitelists                                 | [agreements](SPEC-publication-agreements.md) |
| read gate  | who may decrypt a pending offer                                          | [review](SPEC-publication-review.md)         |
| surface    | `safe-app` — the five tabs, proposals, config build                      | [admin-app](SPEC-publication-admin-app.md)   |
| look       | `mapping.json`, templates, assets, config CID                            | [look](SPEC-publication-look.md)             |
| site       | MFS tree, copies, root, availability, mirror                             | [storage](SPEC-publication-storage.md)       |

The current build is `S2SPublicationModuleV0_2`: it keeps the `S2S Publication Module` name, sets
`VERSION()` to `0.2`, and extends V0_1's storage with `versionObjectIds`, written at
`makeOffer(genesis, objectId, cid)` and read through `getLatestObjectId(genesis)`, which answers
only the latest version's recorded id (there is no per-index getter). Its factory,
`S2SPublicationModulesFactoryV0_1`, deploys both kinds behind one proxy at an address derived from
`(factory, safe, kind)`; the implementation is approved per kind, and the module reads its factory from
an immutable constructor argument rather than a slot. Existing V0_1 proxies upgrade in place to V0_2
through their Safe once the factory approves the implementation; no new publication is needed, and
versions appended before the upgrade have no recorded `objectId` and render unanchored until their
next append. The V2–V5 generations are audited on their own branches and are not part of this tree.
A contract's suffix moves with the contract build (`V0_1`, then `V0_2`), while `NAME()` says the role.

## Lifecycle

1. **Created** — by CLI (`createPublication`, salt `'publication_safe_' + name`, L1 subname, two
   modules; by default one owner is added and the deployer removed, → **1-of-1**) or by the app for an
   existing Safe
   (two batches: one `createModule(safe, kind, params)` per kind to the factory, then the
   enable+name+manifest-pin batch; each address read back from `moduleAddress(safe, kind)` and
   accepted only once it has code, then a 10-minute wait for a human to enable). See
   [account](SPEC-publication-account.md).
2. **Configured** — `name`, `repo`, `branch`, optional `feed` and `config` written as records;
   `config` is a CID built from a GitHub repo. The app route also pins `manifest_version`; a
   CLI-created publication has no pin until its Safe writes one, so it reads the current document.
   See [look](SPEC-publication-look.md).
3. **Fed** — authors append versions (`makeOffer(genesis, objectId, cid)`), recording each version's
   `objectId` on the module; entitled callers become agreements, everyone else becomes an offer, and
   an untrusted revision moves an agreement back to an offer. See
   [agreements](SPEC-publication-agreements.md).
4. **Decided** — `admit` (`onlySafe`), or `reject`, which the Safe uses to demote an agreement or decline an
   offer, reversibly. The author's `retract` is a different matter: on an agreement it is terminal and
   ends the genesis; on a bare offer it withdraws the offer.
5. **Rendered** — the press decrypts, renders, signs a colophon, assembles the tree, writes the root as the
   PKP. See [storage](SPEC-publication-storage.md).
6. **Observed** — the tree tab and the storage tab read the root and probe retrievability.
7. **Torn down** — modules disabled, name record deleted; the site stays standing.

## Permissions

The whole surface, in one table. `onlySafe` is `msg.sender == safe`.

| target                                             | `onlySafe`                                                | also allowed                                                                                                                                                        |
| -------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| records: `setRecord`, `setRecords`, `deleteRecord` | ✓                                                         | —                                                                                                                                                                   |
| `admit`                                            | ✓                                                         | —                                                                                                                                                                   |
| `reject`                                           | ✓ (demote agreement → offer, or decline an offer — reversible) | —                                                                                                                                                                   |
| `retract`                                          | ✗ (`NotAuthorized()` for the Safe)                        | the **genesis author** only; terminal on an agreement (ends the genesis), withdraws a bare offer                                                                    |
| `makeOffer(genesis, objectId, cid)`                | ✓ (lands as an agreement)                                 | any address for a genesis's first version; `genesisAuthor` for later versions. A whitelisted author's work is an agreement, a **developer's** is an offer         |
| whitelist add/remove                               | ✓                                                         | —                                                                                                                                                                   |
| `setReviewer`                                      | ✓                                                         | — (cap 20)                                                                                                                                                          |
| `upgradeToAndCall`                                 | ✓ (`msg.sender` is the safe)                              | an implementation the protocol safe has approved for this kind on the factory in the module's immutable `FACTORY`, and no other — the holders carry out the upgrade, they do not choose the code |
| factory `createModule(safe, kind, params)`         | ✓ (the safe it names)                                     | the protocol safe, on that safe's behalf; idempotent per `(safe, kind)` — see [the upgrade edge](SPEC-publication-account.md#upgradeability)                        |
| factory `setImplementation` / `revokeImplementation` | **not the publication**                                 | the protocol safe only, fixed at construction                                                                                                                       |
| ENS `contenthash_wrapped`                          | **not the publication**                                   | the PKP (INV-12), granted by the protocol                                                                                                                           |

## Invariants across the tree

- **INV-3** — module storage is append-only; the `Entry` struct is a return type, never storage.
- **INV-4** — the Safe's enabled-module list is the authority. The app asks `moduleAddress(safe,
  kind)` and binds a module only when the Safe lists it. The shared resolver still asks the
  single-argument `moduleAddress(safe)` first, so against the kind factory that call reverts and it
  falls back to a `NAME()` scan over the Safe's list; the app does not scan.
- **INV-10** — every mutation is `onlySafe` or enumerated above; the app proposes, never sends.
- **INV-11** — templates and pages use root-absolute paths; serving is origin-per-CID.
- **INV-12** — the site root is written by the PKP, not by the publication.
- **INV-6** — `contenthash_wrapped`, EIP-1577, is the only authoritative pointer to a site.
- **One decision, one genesis.** `genesisAuthor` is written once and never changes; a work's identity and
  its owner are the same fact.
- **An agreement is a bool.** Membership is the state; the version log is the history; nothing is deleted.
- **The objectId record is per version.** V0_2 records each appended version's `objectId`, but only
  `getLatestObjectId(genesis)` reads it, for the latest version. The press checks the latest fetched
  item against it when present. Old entries have no recorded `objectId` and are unanchored until
  their next append.

## Where the code wins over the folded specs

Recorded because the folded text was read by people who may still quote it.

| folded claim                                                                              | code                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `safe-app` workflow uses `grantLicense` / `acceptLicense` / `revokeLicense`               | `makeOffer` / `admit` / `reject`, with `retract` as the author's terminal verb (see [agreements](SPEC-publication-agreements.md#corrections-to-the-folded-spec))                                                                            |
| "the offer path is only reachable through the publication"                           | false: a whitelisted **developer** passes `canPublish` and their genesis becomes an offer                                                                                                                                                  |
| `retract` "author withdraws fully, safe demotes" listed under one row of `onlySafe`       | the two are separate functions: `reject` is `onlySafe` and reversible, `retract` is the genesis author's and terminal on an agreement                                                                                                      |
| `NAME() == "S2S Publication Module V2"`, V1 "accepted for backwards-compatible discovery" | the reader matches the plain name and any `S2S Publication Module V<n>`; the admin app asks `moduleAddress(safe, kind)`, binds `S2SPublicationModuleV0_2` for the publication kind and calls `admit`/`reject` by name                        |
| `ConfigBuilder` "fetch `mapping.json` verbatim" as _the_ description                      | still verbatim, but the build also pins the commit, `dagPut`s a template DAG with real IPLD links, and mirrors to two providers                                                                                                            |
| `website-starter` "legacy local render loop"                                              | replaced: the dev loop drives the real render action through `S2S_RUNNER_URL`, with `contract-pull` as a mode                                                                                                                              |
| `templateConfig` "filters" implied to work                                                | `templateConfig[].filters` is read by nothing                                                                                                                                                                                              |

## Deliberately not here

Ideas that exist as RFCs and are **not** part of this tree: media items as first-class content
(`RFC-media-items-1`), a protocol-wide deals ledger with `getBylines` (`RFC-protocol-wide-deals-ledger`),
a reviewer role and pre-decision read gate (nothing written yet — the gap is described in
[review](SPEC-publication-review.md)), and gateway warm-up (`RFC-gateway-keepalive-warmup`).

## Old → new paths

| was                                                | now                                                                                                       |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `brain/specs/SPEC-contracts-publication.md`        | `docs/specs/publication/SPEC-publication-account.md` + `…-agreements.md`                                  |
| `brain/specs/SPEC-safe-app.md`                     | `docs/specs/publication/SPEC-publication-admin-app.md` (+ `…-storage.md` for the tree/availability half)  |
| `brain/specs/SPEC-website-starter.md`              | `docs/specs/publication/SPEC-publication-look.md`                                                         |
| `brain/specs/SPEC-contracts.md` (the split router) | this file, §Anatomy                                                                                       |

Live references (`SPEC-00`, `SPEC-shared`, `SPEC-author`, `SPEC-protocol-actions`, `SPEC-contracts-ens`,
`SPEC-summary`, `AGENTS.md`, `docs/code-map/MAP.md`, RFC headers) were updated with the move. The move
retired `brain/`; only the `docs/specs/` paths exist now. Time-stamped records under `docs/research/`
are **not** rewritten — they keep the old filenames on purpose, since they describe the repo as it was
at that date.

## Not verified

- That deployed bytecode matches this source; that any live publication's enabled modules, threshold, or
  aliases are what the code implies.
- That `authorizeCaller(pkp, true)` was executed on the deployed records contract, and with which PKP.
- That `VITE_KUBO_TOKEN` is provisioned in the shipped bundle, and at what scope.
- That a Filecoin storage session exists in the operator's install — the legs are wired and skip cleanly, so
  "five copies" is a capability, not a measurement.
- Why the admin render path mirrors nothing: it reads as an omission, not a decision.
