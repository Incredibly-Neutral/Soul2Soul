# SPEC-publication-account — the publication's Safe, its modules, and who may replace them

> **Parent:** [SPEC-publication](SPEC-publication.md) — the publication front door.
> **Sibling (agreements):** [SPEC-publication-agreements](SPEC-publication-agreements.md) — the offer/agreement
> state machine these modules host. **Sibling (naming):** [SPEC-contracts-ens](SPEC-contracts-ens.md).
>
> **Type:** component spec. It owns _existence_: how a publication's account comes to be, what is hung
> on it, who can change the code behind it, and how it is taken apart. It does **not** own what the
> modules do (that is the agreements child) or the ENS layer.
>
> **Audited against live code:** 2026-12-18 (`S2SPublicationModuleV0_2`; source reading, no chain
> state was read — see [what is not verified](#what-is-not-verified)).
>
> **Folded from:** `SPEC-contracts-publication` (C1 proxy/deploy/upgrade, teardown), `SPEC-safe-app`
> (`lib/publication-init.ts`, `lib/ens-registration.ts`), `SPEC-contracts.md` (the split router).

---

## Responsibility

A publication is **one Safe on two chains at one address**, with exactly two purpose-built modules
enabled on the Base instance. Everything else about a publication is either a record in those modules
or a CID. This spec covers:

- address determinism (the same address on L1 and L2, from a name);
- the two creation routes (CLI deployment, admin-app initialisation of an existing Safe);
- module deployment through factories, and how the app finds them afterwards;
- upgradeability — per publication, and the factory's own;
- teardown.

## Address determinism

|                     | value                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------- |
| salt                | `'publication_safe_' + name`                                                                |
| saltNonce           | `keccak256(salt)`                                                                           |
| Safe implementation | SafeL2 v1.5.0                                                                               |
| EntryPoint          | v0.7 (part of the address, via the 4337 module)                                             |
| consequence         | `publicationAddress1 === publicationAddress2` — checked in `src/author/author-cli/src/core/publication-create.ts` |

The name is the only input. Two publications cannot share a name and a salt, which is why the name is
also the ENS label (`<name>.eth`, or a subname of the protocol's parent) and the record key
`records.name`. Renaming a publication is therefore not a rename: it is a different address.

## Two creation routes

Both end in the same Safe at the same address, the same ENS name, and the same two modules enabled. They
differ in who owns the Safe while it is being built, and in the end state: the CLI hands the Safe on both
chains to one owner and removes the creating EOA, so both chains end 1-of-1 owned by the author Safe by
default (or both keep the creating EOA when no extra owner is named), while the admin app initialises an
existing Safe without touching its owner set.

### Route A — CLI

`s2s publication new` (`src/author/author-cli/src/core/publication-create.ts`) runs the sequence on one machine,
sequentially:

1. `connectToFreshSafe('publication_safe_' + name)` on L1 and L2 → same address, both returned and
   checked equal.
2. `registerSubdomain` on **L1**, as its own step. It cannot be batched with anything: the registry has
   no code on Base, so there is nothing to batch it with.
3. Create both modules on L2 through the **one kind factory**: `createModule(safe, RECORDS_KIND,
   '0x')`, then `createModule(safe, PUBLICATION_KIND, abi.encode(authors, devs))`.
4. Poll `moduleOf(safe, kind)` for both kinds (≤ 5 attempts at 1 s). `moduleAddress` is only a
   prediction to check the recorded address against; a contradiction is an error before anything is
   enabled.
5. Enable both modules on the Safe in one L2 batch, then poll `isModuleEnabled` (≤ 10 attempts at 1 s).
6. `setRecordsWithRetry` — one `setRecords` call writing all five keys (`name`, `config`, `repo`,
   `branch`, `feed`), retried 3× at 3 s. `config` may legitimately be empty at this stage. Route A
   writes no `manifest_version`, so a CLI-created publication is read at the deployment's current
   document until its Safe writes a pin.
7. Handover, when an owner is named (the CLI defaults to the author Safe): it accepts at most one
   extra owner (`publication_owners` otherwise). Handover runs per chain in order L1 then L2: on
   each chain it adds the owner with `addOwnerWithThreshold(owner, 1)`, polls `isOwner`, reads back
   the two owners, removes the signing EOA with `removeOwner`, and polls removal. Each Safe ends
   with exactly one owner — the author Safe by default, or the address given with `--owner` — so
   both chains are **1-of-1**. With no extra owner the EOA stays the only owner on both chains.
8. Store the publication row, then render the starter homepage with content id `init` in publish
   mode and write the rendered CID as the site root to `contenthash_wrapped`; the root is backed up
   through Pinata, Filebase and Filecoin only after that root-CID write succeeds. The proof signs as
   the publication Safe when the creation EOA or the author Safe owns it — nested through the author
   Safe under the default handover — or directly as the active author Safe when that Safe is a
   whitelisted author and not an owner; when no identity may sign, the command fails with
   `starter_home_failed` before calling the render. A render, signer or root-CID write failure keeps
   the stored row and fails the command with `starter_home_failed`.

**The runner stays on the fresh account until both creates are sent.** The first L2 userOp carries
the initCode that deploys the salted Safe; reconnecting to the Safe before that would target an
undeployed account with no saltNonce and never deploy it. `connectToExistingSafe` therefore comes
after both `createModule` calls, not before them.

The handover is the last write on each chain, because once the EOA is off that Safe's owner list it
can no longer sign for it. Both chains therefore end with the same owner set: the named owner, the
author Safe by default, or the creating EOA when no extra owner is named.

### Route B — admin app

For an **existing** Safe that is not yet a publication (`safe-app/src/lib/publication-init.ts`). Two proposals, not three:

| batch | contents                                                                                                                                        | on   |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 1     | `moduleFactory.createModule(safe, recordsKind, '0x')`, `moduleFactory.createModule(safe, publicationKind, abi.encode(authors, devs))`            | Base |
| 2     | `enableModule(records)`, `enableModule(publication)`, `setRecord("name")`, `setRecord("repo")?`, `setRecord("branch")?`, `setRecord("manifest_version")?` | Base |

Batch 2 is atomic for a reason worth recording: `setRecord` is `onlySafe` and does **not** require the
module to be enabled, so the whole finalisation fits one MultiSend and the half-initialised state
("modules enabled, name never written") is unreachable. `enableModule` is not idempotent — the Safe
reverts `GS102` for a module it already has — so the builder reads `isModuleEnabled` first and leaves
an enabled module out of the batch; re-running init is safe for that reason, not because the call
repeats cleanly. An earlier three-proposal flow had exactly that dead end.
The `manifest_version` write is added only when the records module has no value for it: a publication
already pinned keeps its document, because moving to a newer manifest is its own Safe's decision, not a
side effect of re-running init.

**Module addresses are computable, and the app still reads them back.** The factory derives a module's
address from `(factory, safe, kind)`: the proxy takes no constructor arguments, so `proxyInitCodeHash`
is a constant, and the salt is `keccak256(abi.encode(kind, safe))`. `moduleAddress(safe, kind)` answers
the module already recorded for the pair, or the address the create will deploy at. The address does
not depend on the implementation, the authors or the devs, so `setImplementation` does not move it and
a create before and after an implementation change lands at the same address. `createModule` deploys
the shared `S2SModuleProxy`, records `moduleOf[safe][kind]` and `recordOf[module]`, emits
`ModuleCreated(safe, kind, module, implementation)`, and calls `initialize(safe, params)` on the proxy
itself in the same transaction.

The caller still confirms. Discovery accepts a module from the factory only when the Safe lists it,
since a disabled module keeps its code and every write to it reverts; init accepts the address once
it has code, because enabling it is the next step. Both kinds are answered the same way, including
the records module: one factory, one formula, a different kind. The app uses the same answer as its
existence check before proposing a create: code at the address is a module already deployed, so no
create is proposed for it. A factory from an earlier generation has no
`moduleAddress(safe, kind)` selector, so the read reverts and that failure surfaces; the app's
"names no module for the kind" refusal is for a zero answer from a factory that does have the
selector. It does not scan or fall back to a log read.

After batch 2 the flow waits on a human: poll `isModuleEnabled` every 2 s for up to **10 minutes**
(`DEFAULT_ENABLE_TIMEOUT_MS = 600_000`). The app cannot confirm its own proposal; a holder has to.
After the config record lands, the app signs as the Safe, renders the starter homepage with content
id `init` in publish mode, and writes the site root to the rendered CID (backed up through Pinata,
Filebase and Filecoin).

## What is hung on the Safe

| module                     | proxy                                                   | NAME / VERSION                          | notes                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------- | ------------------------------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `S2SPublicationModuleV0_2` | `S2SModuleProxy` → `Initializable + UUPSUpgradeable` impl | `"S2S Publication Module"` / `"0.2"` | the current build, and what a fresh deployment runs: it keeps V0_1's surface and adds per-version `objectId` records (`versionObjectIds`), written by `makeOffer(genesis, objectId, cid)` and read by `getLatestObjectId(genesis)`, which answers only the latest version's recorded id (there is no per-index getter). The name says what the module is and `VERSION()` says which build, so a new version renames nothing. `factory()` is an immutable read, not a slot, and `_authorizeUpgrade` asks that factory whether the target is approved for this kind. `MODULE_KIND` is `keccak256("s2s.module.publication")` |
| `S2SPublicationModuleV0_1` | `S2SModuleProxy` → `Initializable + UUPSUpgradeable` impl | `"S2S Publication Module"` / `"0.1"` | the predecessor layout: one initializer, one approval set, no reinitializer and no slot spent by a predecessor. It records each version's CID, timestamp and author, not its `objectId`. An existing proxy upgrades in place to V0_2 through its Safe once the factory approves V0_2 for the publication kind; no new publication is needed. Versions appended before the upgrade have no recorded `objectId` and render unanchored until their next append |
| `S2SRecordsModuleV0_1`     | `S2SModuleProxy` → `Initializable + UUPSUpgradeable` impl | `"S2S Records Module"` / `"0.1"`      | KV records: string to string, insertion-ordered with a swap-pop on delete. The keys this tree writes are `name`, `config`, `repo`, `branch`, `feed` and `manifest_version`; the module accepts any key and every write is `onlySafe`. `MODULE_KIND` is `keccak256("s2s.module.records")` |
| ERC-4337 module            | installed by the Safe host                              | n/a                                     | the only module on the **author** Safe; a publication Safe created by route A may carry it too                                                                                                                                                                                                                                                                                                |

Both modules sit behind the same `S2SModuleProxy`, deployed by the one factory. The proxy takes no
constructor arguments and reads its implementation from the deployer through transient storage at
construction, so its creation code is a constant and its address is a function of
`(factory, safe, kind)` alone. The factory records `moduleOf[safe][kind]` and `recordOf[module]`, and
calls the kind's own `initialize` on the proxy after it exists; no argument can move the address.

**Earlier generations are not in this tree.** V2 through V5, their factories and the records
factories they used are audited on their own branches; no row here describes them. The V0 line starts
at V0_1; V0_2 is the current implementation over the same proxy and storage, adding
`versionObjectIds` after the existing slots. Existing V0_1 proxies upgrade in place through their
Safe using the factory's approval; no new publication is needed. Entries appended before the upgrade
have no recorded `objectId`, so the press reads them unanchored until their next append.

**Discovery is by kind, and the Safe's list is the proof.** The app asks
`moduleAddress(safe, kind)` on the factory the `publication_factory` record names, binds the ABI of
that kind (`S2SPublicationModuleV0_2`, `S2SRecordsModuleV0_1`) and accepts the address only when the
Safe lists it; a factory answer of zero is refused. A reader without the factory still scans
`getModulesPaginated` and matches `NAME()` through `isPublicationModuleName`, which accepts the plain
name and the older ` V<n>` forms. The app does no `NAME()` probe and no version read.

**There is no ownership check beyond the Safe's list.** The app never compares `module.safe()` to the
Safe it is talking to: the factory's `recordOf`/`moduleOf` says which Safe a module was deployed for,
and the Safe's own enabled-module list says whether it still uses it. A `NAME()` match is not evidence
of ownership — see [the upgrade edge](#upgradeability).


## Upgradeability

Two upgrade surfaces: a module's own, and the factory's.

**Per publication — guarded, and the approval is per kind.** `upgradeToAndCall` arrives through
`UUPSUpgradeable`; `_authorizeUpgrade` is `onlySafe`, so the publication's Safe is `msg.sender` and
no third party reaches the call, and it then asks `isApproved(MODULE_KIND, newImplementation)` on the
factory in its immutable `FACTORY`, reverting `ImplementationNotApproved(address)` when the answer is
false. The module's constructor refuses a factory with no code, `InvalidFactory(address)`, and a
factory whose `protocolSafe()` is not its second constructor argument,
`ProtocolSafeMismatch(address,address)`. That check catches a wrong factory at the only moment it can
be caught, before the immutable is fixed, and it is not proof that the factory is the protocol's: the
binding act is the protocol safe's `setImplementation` on that factory, and an implementation it has
not approved is a target no proxy can reach. `FACTORY` is a constant, not a slot, so an upgrade cannot
change it and no proxy depends on a write having happened.

The approved set is `isApproved[kind][implementation]`, a bool per kind. `implementationHistory[kind]`
records every implementation ever accepted, revoked ones included, and `versionOf` gives its 1-based
position. `setImplementation` adds to both; `revokeImplementation` clears `isApproved`, sets
`isRevoked`, and leaves the history entry in place, so a revoked implementation keeps its version but
is no longer a target. `_authorizeUpgrade` reads `isApproved` at the moment of the upgrade, so a target
withdrawn later cannot be used, while a module already running it keeps running it. Rollback to an
earlier approved implementation is legal. Storage layout is append-only (INV-3), so an upgrade cannot
reorder what exists. `S2SPublicationModuleV0_2` is approved for the publication kind on the existing
factory; each publication upgrades its existing proxy in place with `upgradeToAndCall`, keeping the
module address and its state. No new publication or module is deployed for the upgrade.

**Per deployment — guarded, one address.** `S2SPublicationModulesFactoryV0_1`:

| fn | access control | effect |
| --- | --- | --- |
| `createModule(safe, kind, params)` | the named safe, or the protocol safe on its behalf | returns the module recorded for `(safe, kind)`; otherwise deploys a proxy at `moduleAddress(safe, kind)`, writes `moduleOf[safe][kind]` and `recordOf[module]`, emits `ModuleCreated(safe, kind, module, implementation)`, and calls `initialize(safe, params)` on it in the same transaction |
| `setImplementation(kind, implementation)` | **the protocol safe only** | makes the implementation a legal upgrade target and what future modules of the kind are built over. Refuses a zero kind, a zero or codeless implementation, a revoked one, one whose `factory()` is not this factory (`ImplementationNotGated`), one whose `moduleKind()` names another kind (`ImplementationKindMismatch`), and one that does not answer `proxiableUUID()` with the ERC-1967 slot (`NotUUPS`); emits `ImplementationSet(kind, implementation, version)` |
| `revokeImplementation(kind, implementation)` | **the protocol safe only** | clears approval for good; if it was the latest, points `latestImplementation` at the newest still-approved implementation, or zero; emits `ImplementationWithdrawn` |
| `moduleAddress(safe, kind)` | read | the recorded module, else the CREATE2 prediction under `latestImplementation`, else zero |
| `moduleOf(safe, kind)` / `provenance(module)` | read | the created module and its `(safe, kind)` record |
| `isApproved(kind, implementation)` / `versionOf(kind, implementation)` / `implementationHistory(kind, i)` / `implementationCount(kind)` / `getImplementationByVersion(kind, version)` | read | the approved set and its 1-based history |
| `latestImplementation(kind)` / `bootstrapImplementation()` / `proxyInitCodeHash` | read | the pointer, the transient implementation a proxy reads while it is being created, and the constant creation-code hash |

The salt is `keccak256(abi.encode(kind, safe))`: fixed per safe and kind, no counter and no caller
input, so one publication has one module address per kind and nobody can grind a salt. The proxy takes
no constructor arguments and its creation code is a constant, so the init code is the same for every
create and the prediction depends on the safe and the kind alone. The implementation is not part of
that init code: `setImplementation` does not move a module address, which is why a client computes it
offline and why `moduleAddress` answers the same before and after a create. It answers zero only when
the kind has no implementation, because then no create could succeed.

`createModule` is idempotent per `(safe, kind)`: a safe that already has a module gets it back, with
nothing deployed, no second `ModuleCreated`, and the repeat call's `params` ignored. It names a safe
the caller must be, or the protocol safe on that safe's behalf, so a third party cannot mint a module
carrying somebody else's safe. The implementation is written to transient storage just before the
CREATE2 and cleared immediately after; the factory then calls `initialize` itself with the safe it
recorded, so a module cannot come into existence uninitialised or be initialised for another
publication. A revert in `initialize` reverts the create with `InitializerFailed(module, reason)`,
leaving nothing at the predicted address.

`recordOf(module)` is the factory's provenance statement: which safe and which kind. It is written
only by `createModule`, and nothing reads `NAME()` to decide what a module is. The Safe's enabled-module
list remains the authority (INV-4): a module the Safe does not list, or has since disabled, is not one
to read, whatever the factory answers. The record says which module the protocol deployed for the
publication; the Safe says whether the publication still uses it.

The module binds to exactly one factory, in code: every proxy over the implementation answers the same
`FACTORY`, and `setImplementation` on that factory is the only way a target enters the approved set.
The trust edge is therefore: **what code a publication runs, at birth and after every upgrade, is set
by the protocol's governance, not by the publication's holders.** The Safe can carry out an upgrade and
cannot choose what the upgrade contains. Nobody else can change it either.

**The gate binds a module, not a publication.** A Safe can enable a second proxy, disable the gated one,
and the contract cannot prevent it: the Safe is the only caller, and which module it enables is its own
choice (INV-4). What the app relies on is the factory answer plus the Safe's list: `moduleAddressFor`
in `src/publication/safe-app/src/lib/publication-init.ts` asks `moduleAddress(safe, kind)` and refuses a
zero answer, and `initialize()` binds a module only when the Safe lists the address the factory gave. A
substituted proxy the factory does not name is therefore not served while the factory answer stands, and
the app cannot be pointed at an ungated copy of the current surface.

The shared resolver (`resolvePublicationModules` in `src/shared/src/authoring/publication.ts`) and
neutralpress's `getModuleAdresses` still ask the factory with the single-argument `moduleAddress(safe)`
selector the kind factory does not have. That call reverts, and both fall back to a `NAME()` match,
which the shared resolver keeps only when the Safe lists it. `getProtocolControllerAndModules` is
scan-only: the factory record is not read yet when it runs. None of them asks a module for `factory()`,
so the fallback is a name claim rather than proof, and that drift is in the readers, not in the
factory.

Nothing here stops an owner running other code under their own name, or withdrawing the name
altogether: the gate protects the implementation of a publication that keeps its identity, not the
identity.

## Teardown

`buildDeletePublicationBatch` proposes `[disableModule(prev, later), disableModule(prev, earlier),
deleteRecord("name")]`, in **descending** list order because `disableModule` takes the _previous_
module in the linked list (sentinel `0x…001`). The name record is deleted only when it is known and
not suppressed — deleting an unwritten key reverts `KeyNotFound`, which would blow up the gas estimate
for the whole batch.

What teardown does **not** do: unpin any CID, re-render or remove any page, unregister the ENS subname,
or delete the Safe. It removes the publication's _ability to act_, and leaves the site standing.

The init run that follows a teardown reuses both modules: the factory returns the module it already
recorded for each kind, and the run re-enables them with their existing state. The whitelist is what
changes authors and devs, not a second `initialize`, and the repeat create's `params` are ignored. A
publication that wants a fresh pair needs a new Safe, which means a new name and salt.

## Invariants

- **INV-3 — append-only storage.** Declaration order is part of the contract: `safe`, `versions`,
  `genesisAuthor`, `latestIndex`, `whitelisted_authors`, `whitelisted_devs`, `_isAgreement`,
  `agreementList`, `agreementPos`, `agreementAt`, `_isOffer`, `offerList`, `offerPos`, `offerAt`,
  `reviewers`, `reviewerList`, `agreementsHeldBy`, `_ended`, `authorSet`, `devSet`, then
  `versionObjectIds` appended for V0_2. `FACTORY` is immutable and occupies no slot. Never reorder.
- **INV-4 — the Safe's list is the proof.** The app asks the factory by kind and binds a module only
  when the Safe lists it; `NAME()` stays interface for a reader without the factory.
- **INV-10 — write authorisation.** Every mutation is either `onlySafe` or explicitly enumerated; the
  matrix lives in [the agreements child](SPEC-publication-agreements.md#permissions-matrix) and in
  [the overview](SPEC-publication-overview.md#the-whole-surface).
- **Two addresses, one account.** An L1 write (subnode registration) and an L2 write (modules) act as
  the same Safe because the address is chain-independent.
- **Creation is idempotent at the factory; the enable batch is built from state.** `createModule`
  returns the module it already recorded for `(safe, kind)`, so re-running route A or B deploys
  nothing twice. The init builder omits a module the Safe has already enabled, because
  `enableModule` reverts `GS102` rather than repeating cleanly.

## Safe-to-change vs do-not-touch

- 🟢 add module functions/events; add records keys (coordinate INV-2 with the readers); improve
  enumeration gas; add an owner-management surface; have readers compare `module.safe()` to the Safe
  (additive).
- 🟢 add access control to the factory — strictly additive, nothing depends on it being open.
- 🟢 supersede the factory with a new generation at a new address — it is the only way to change a
  deploy path already on chain.
- 🔴 reorder module storage (INV-3); change the `NAME()` strings (INV-4); loosen `onlySafe` on the
  records module or `_authorizeUpgrade`; let `_authorizeUpgrade` accept an implementation the factory
  has not approved; give the module's `FACTORY` a setter; make `createModule` non-idempotent or give it
  a caller-chosen salt; change the salt or the proxy's constant creation code, which must keep the
  address a function of `(factory, safe, kind)` alone; add an adoption write that overrides
  `moduleOf`; bind a module the Safe does not list.

## Test seams

- Route A: assert `publicationAddress1 === publicationAddress2`; when an owner was named, assert both
  Safes end with that one owner — the author Safe by default — and the EOA is gone from both; with no
  extra owner assert the EOA remains the only owner on both chains.
- Route B: a mocked `moduleAddress(safe, kind)` plus code checks → assert one create batch names both
  kinds; assert batch 2 is one MultiSend with both enables, the name record and the `manifest_version`
  pin; a second run proposes no pin.
- Discovery: the app refuses a zero factory answer; a Safe that omits the factory's address does not
  bind it; a factory without the kind selector reports no module.
- Upgrade: `upgradeToAndCall` from a non-Safe EOA reverts `OnlySafe`; from the Safe to an
  implementation the factory has not approved reverts `ImplementationNotApproved`; a former approved
  implementation succeeds; an implementation approved for another kind is refused. Upgrading a V0_1
  proxy to V0_2 keeps its version log, offers and agreements; old versions have no recorded
  `objectId`, and a new append records one and returns the latest version's id from
  `getLatestObjectId`.
- Factory: `moduleAddress(safe, kind)` equals the deployed proxy for both kinds, before and after the
  create, and is unmoved by `setImplementation`; a second create returns the same address, emits no
  `ModuleCreated` and ignores `params`; a stranger naming another safe reverts
  `NotSafeOrProtocolSafe`; `initialize` from a non-factory reverts `OnlyFactory`; `setImplementation`
  refuses a non-gated, wrong-kind, non-UUPS or revoked implementation; `revokeImplementation` clears
  approval and moves `latestImplementation` back; `recordOf` names the `(safe, kind)` the module was
  created for.
- Teardown: `disableModule` ordering against a 3-module list; `deleteRecord` suppressed when the name is
  unknown.

## What is not verified

- That deployed bytecode matches this source, and that any live publication's module is the
  implementation the factory records last.
- Whether any live publication is 1-of-1, or has ever been through route B.
- Which modules a live publication actually has enabled — the app's own view of this was not read.
