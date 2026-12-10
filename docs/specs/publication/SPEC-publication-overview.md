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
> **Audited against live code:** 2026-10-30 (source reading at `85e9671`; `website-starter` at
> `dde6b0f`). No chain state was read — see [Not verified](#not-verified).

---

## The model in one paragraph

A publication is **an account that can say yes**. It is a Safe, deterministically derived from its name
and living at one address on two chains, carrying two modules on Base: one that holds agreements, and one
that holds a handful of string records. A work arrives as a **signed object** (an author's `genesis` plus
a CID); the publication either already agreed to it (**deal**) or has not decided (**offer**), and only
the Safe can move a work from one to the other. What the publication _is_, visually, is a repo of templates
compiled to a CID and referenced by a record; what it _publishes_ is a tree of rendered HTML under a root
CID, whose only authoritative pointer is an ENS `contenthash_wrapped` record that the publication cannot
write itself. Everything a holder does is a Safe transaction; everything a reader sees is a CID.

## Anatomy

| piece      | what it is                                                                     | child                                        |
| ---------- | ------------------------------------------------------------------------------ | -------------------------------------------- |
| account    | Safe + `S2SPublicationModuleV0_1` (proxy) + `S2SRecordsModuleV0_1` (immutable) | [account](SPEC-publication-account.md)       |
| agreements | offer/deal sets, version log, whitelists                                       | [agreements](SPEC-publication-agreements.md) |
| read gate  | who may decrypt a pending offer                                                | [review](SPEC-publication-review.md)         |
| surface    | `safe-app` — the five tabs, proposals, config build                            | [admin-app](SPEC-publication-admin-app.md)   |
| look       | `mapping.json`, templates, assets, config CID                                  | [look](SPEC-publication-look.md)             |
| site       | MFS tree, copies, root, availability, mirror                                   | [storage](SPEC-publication-storage.md)       |

V5 is what a publication still running V2 or V3 upgrades to: V4's surface and storage prefix, `NAME()`
`"S2S Publication Module V5"`, and no factory slot — the factory that approves upgrades is an immutable
constructor argument, so a proxy that upgrades in place answers it without ever having written it. V4
recorded the factory in `initialize` and refused every later upgrade with `NoFactory()` when that slot
was empty, which is the state of any proxy upgraded in place; V5 reads no slot and never reverts
`NoFactory()`. Slot 119, the one V4 spent on the factory, holds a bool that guards the one-shot V2
backfill instead. A proxy still running V2
reaches V5 in one hop, with `reinitializeV3()` as the payload, and keeps its agreements, offers and
whitelists. A publication already running V4 is the exception and cannot take this hop: the right to
upgrade is checked by the code being replaced, and V4's check reverts `NoFactory()` on the slot state an
in-place upgrade leaves, so no target reaches it. V4, V3 and V2 stay as frozen implementations. V5 is
deployed nowhere today; when it is, the deploy key sends it and the protocol safe is what calls
`setImplementation`. Those are two acts, and the second is the gate: the implementation exists as soon
as the deploy transaction lands and no proxy can reach it until the protocol safe approves it, which is
what makes the deploy key unprivileged. A reader needs no change: `isPublicationModuleName`
already matches any `S2S Publication Module V<n>` (`shared/src/protocol/module-name.ts`), and a module
the app binds is addressed by kind — `moduleAddress(safe, kind)` on the factory, the same answer before
and after a create — so no version read stands between the record and the module.

The generations above are history. A contract's suffix is the manifest version's major and minor
joined by an underscore, `V0_1` while the manifest is `0.1.0`; a contract refactor moves that number,
and a build superseded inside it does not stay.

## Lifecycle

1. **Created** — by CLI (`newPublicationSafe`, salt `'publication_safe_' + name`, L1 subname, two modules,
   owners added, deployer removed → **N-of-N**) or by the app for an existing Safe (two batches: one
   `createModule(safe, kind, params)` per kind to the factory, then the enable+name batch; each address
   read back from `moduleAddress(safe, kind)` and accepted only once it has code, then a 10-minute wait
   for a human to enable). See [account](SPEC-publication-account.md).
2. **Configured** — `name`, `repo`, `branch`, optional `feed`, and `config` written as records; `config` is
   a CID built from a GitHub repo. See [look](SPEC-publication-look.md).
3. **Fed** — authors append versions (`makeOffer`); the first version of a genesis is ungated, and the
   `safe` or a whitelisted author becomes a deal while any other caller's version becomes an offer.
   Later versions require the genesis author. See [agreements](SPEC-publication-agreements.md).
4. **Decided** — `admit` (V3; `acceptOffer` is its deprecated alias), or `reject`, which the Safe uses to
   end an agreement reversibly (the work returns to offers) or decline an offer. The author's `retract`
   is the other half: on an agreement it is terminal and ends the genesis; on a pending offer it only
   withdraws the offer, and the author can offer again.
5. **Rendered** — the press decrypts, renders, signs a colophon, assembles the tree, writes the root as the
   PKP. See [storage](SPEC-publication-storage.md).
6. **Observed** — the tree tab and the storage tab read the root and probe retrievability.
7. **Torn down** — modules disabled, name record deleted; the site stays standing.

## Permissions

The whole surface, in one table. `onlySafe` is `msg.sender == safe`.

| target                                             | `onlySafe`                                                | also allowed                                                                                                                                                                                                                  |
| -------------------------------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| records: `setRecord`, `setRecords`, `deleteRecord` | ✓                                                         | —                                                                                                                                                                                                                             |
| `admit`                                            | ✓                                                         | — (`acceptOffer` is the deprecated alias of the same write)                                                                                                                                                                   |
| `reject`                                           | ✓ (demote deal → offer, or decline an offer — reversible) | —                                                                                                                                                                                                                             |
| `retract`                                          | ✗ (`NotAuthorized()` for the Safe)                        | the **genesis author** only. On an agreement it is terminal: ends the genesis and tombstones the latest version. On a pending offer it only withdraws it, and the author can offer again                                      |
| `makeOffer`                                        | ✓ (lands as a deal)                                       | any address for a genesis's first version — a non-author's version lands as an offer; `genesisAuthor` for later versions. `canPublish` (safe, a whitelisted developer or author) is the page-render gate, not the append gate |
| whitelist add/remove                               | ✓                                                         | —                                                                                                                                                                                                                             |
| `upgradeToAndCall`                                 | ✓ (`msg.sender` is the safe)                              | an implementation the protocol safe has set on the factory in the module's immutable, and no other — the holders carry out the upgrade, they do not choose the code                                                           |
| factory `createModule` / `createModuleEmpty`       | ✓ (the safe it names)                                     | the protocol safe, on that safe's behalf — see [the upgrade edge](SPEC-publication-account.md#upgradeability)                                                                                                                 |
| factory `setImplementation`                        | **not the publication**                                   | the protocol safe only, fixed at construction                                                                                                                                                                                 |
| ENS `contenthash_wrapped`                          | **not the publication**                                   | the PKP (INV-12), granted by the protocol                                                                                                                                                                                     |

## Invariants across the tree

- **INV-3** — module storage is append-only; the `Entry` struct is a return type, never storage.
- **INV-4** — modules are discovered by `NAME()`; the strings are interface.
- **INV-10** — every mutation is `onlySafe` or enumerated above; the app proposes, never sends.
- **INV-11** — templates and pages use root-absolute paths; serving is origin-per-CID.
- **INV-12** — the site root is written by the PKP, not by the publication.
- **INV-6** — `contenthash_wrapped`, EIP-1577, is the only authoritative pointer to a site.
- **One decision, one genesis.** `genesisAuthor` is written once and never changes; a work's identity and
  its owner are the same fact.
- **A deal is a bool.** Membership is the state; the version log is the history; nothing is deleted.

## Where the code wins over the folded specs

Recorded because the folded text was read by people who may still quote it.

| folded claim                                                                              | code                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `safe-app` workflow uses `grantLicense` / `acceptLicense` / `revokeLicense`               | `makeOffer` / `admit` / `reject` — V2 renamed the trio, V3 split the ending in two (see [agreements](SPEC-publication-agreements.md#corrections-to-the-folded-spec))                                                                         |
| "the offer path is only reachable through the publication Safe"                           | false: a whitelisted **developer** passes `canPublish` and their genesis becomes an offer                                                                                                                                                    |
| `retract` "author withdraws fully, safe demotes" listed under one row of `onlySafe`       | V2: the function has no modifier, the branch is on `msg.sender`. V3: two functions — `reject` is `onlySafe` and reversible, `retract` is the genesis author's: terminal on an agreement, a withdrawal on a pending offer                     |
| `NAME() == "S2S Publication Module V2"`, V1 "accepted for backwards-compatible discovery" | still true of the reader, which matches any `S2S Publication Module V<n>`; the admin app no longer probes. It asks `moduleAddress(safe, kind)`, binds `S2SPublicationModuleV0_1` for the publication kind and calls `admit`/`reject` by name |
| `ConfigBuilder` "fetch `mapping.json` verbatim" as _the_ description                      | still verbatim, but the build also pins the commit, `dagPut`s a template DAG with real IPLD links, and mirrors to two providers                                                                                                              |
| `website-starter` "legacy local render loop"                                              | replaced: the dev loop drives the real render action through `S2S_RUNNER_URL`, with `contract-pull` as a mode                                                                                                                                |
| `templateConfig` "filters" implied to work                                                | `templateConfig[].filters` is read by nothing                                                                                                                                                                                                |

## Deliberately not here

Ideas that exist as RFCs and are **not** part of this tree: media items as first-class content
(`RFC-media-items-1`), a protocol-wide deals ledger with `getBylines` (`RFC-protocol-wide-deals-ledger`),
a reviewer role and pre-decision read gate (nothing written yet — the gap is described in
[review](SPEC-publication-review.md)), and gateway warm-up (`RFC-gateway-keepalive-warmup`).

## Old → new paths

| was                                                | now                                                                                                       |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `brain/specs/SPEC-contracts-publication.md`        | `brain/specs/publication/SPEC-publication-account.md` + `…-agreements.md`                                 |
| `brain/specs/SPEC-safe-app.md`                     | `brain/specs/publication/SPEC-publication-admin-app.md` (+ `…-storage.md` for the tree/availability half) |
| `brain/specs/SPEC-website-starter.md`              | `brain/specs/publication/SPEC-publication-look.md`                                                        |
| `brain/specs/SPEC-contracts.md` (the split router) | this file, §Anatomy                                                                                       |

Live references (`SPEC-00`, `SPEC-shared`, `SPEC-author`, `SPEC-protocol-actions`, `SPEC-contracts-ens`,
`SPEC-summary`, `AGENTS.md`, `docs/code-map/MAP.md`, RFC headers) were updated with the move.
Time-stamped records under `brain/prototype/`, `brain/handoffs/` and `docs/research/` are **not**
rewritten — they keep the old filenames on purpose, since they describe the repo as it was at that date.

## Not verified

- That deployed bytecode matches this source; that any live publication's enabled modules, threshold, or
  aliases are what the code implies.
- That `authorizeCaller(pkp, true)` was executed on the deployed records contract, and with which PKP.
- That `VITE_KUBO_TOKEN` is provisioned in the shipped bundle, and at what scope.
- That a Filecoin storage session exists in the operator's install — the legs are wired and skip cleanly, so
  "five copies" is a capability, not a measurement.
- Why the admin render path mirrors nothing: it reads as an omission, not a decision.
