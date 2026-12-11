# @s2s/author-contracts

The author-side Safe contracts for Polyphony, on Base.

One factory, `AuthorFactory`, deploys every per-author proxy: the drafts log, the owner history, and the records module.

| contract               | what it is                                                                                                                                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AuthorFactory`        | the deploy path: one UUPS proxy per author Safe for the drafts log, one for the owner history **plus the guard wired to it**, one for the records module, and the implementation pointers everything proxies onto            |
| `DraftsModuleV1`       | the author's draft log                                                                                                                                                                                                       |
| `DraftsModuleV2`       | V1 plus one label per genesis (`setLabel`, `labelOf`, `Entry.label`). Same storage order, same role id `0xefb74036`, same upgrade gate, so a V1 proxy upgrades in place |
| `OwnerHistoryModuleV1` | who was an owner of the author Safe, and from which block                                                                                                                                                                    |
| `OwnerHistoryGuard`    | a Safe transaction guard that keeps the owner history current; installed with `setGuard`, which checks ERC-165 first — a guard that does not answer `0xe6d7a83a` reverts `GS300` and cannot be installed at all              |
| `S2SRegistry`          | handles: one unique name per address, one address per name. Upgradeable by the protocol Safe, 90-day cooldown after release, versions never reused                                                                          |

## Deployed on Base

| contract                                | address                                      |
| --------------------------------------- | -------------------------------------------- |
| `DraftsModuleV1` (implementation)       | `0x4Af56578974F04AF041CDE6CFB2676f9Ce96905C` |
| `OwnerHistoryModuleV1` (implementation) | `0x72AEa9722fe3d615F36c2b28dd77117459078Bd0` |

`AuthorFactory` has no address in this table: use the one `pnpm deploy:authorcontracts`
printed. `contracts.authorFactory` (`S2S_AUTHOR_CONTRACTS_FACTORY`) overrides it per
environment, and the three implementations are whatever that factory reports.

A factory deployed before this change has no records role: two implementations, no
`recordsImplementation`, no `createRecordsModule`. Deploy a new `AuthorFactory` with the same
script, which then deploys the records implementation against that new factory. The records
implementation is not compiled in this package: `S2SRecordsModuleV0_1` comes from the artifact
`@s2s/publication-contracts` exports, with `(authorFactory, protocolSafe)` as its constructor
arguments, and the script calls `setRecordsImplementation` on the factory.

`createDraftsModule(safe)`, `createOwnerHistoryModule(safe)` and `createRecordsModule(safe)` are
**permissionless**, and none installs anything: deploying a proxy (and, for the history, a guard)
spends the caller's gas and writes nothing to any Safe. Adoption is the Safe's own transaction —
`setGuard(guard)`, one transaction, `onlySelf`. The factory cannot do it and does not try.

`createRecordsModule(safe)` differs from the other two in one way: the records module's
`initialize` must arrive from the factory, so the proxy is deployed with an empty initializer and
the factory calls `initialize(safe, "")` itself, immediately after. One module per Safe, at
`recordsModuleAddress(safe)`: the salt carries no nonce, the recorded module is returned on every
retry, and the address is zero when no records implementation is set. The factory approves exactly
one records upgrade target at a time (`isApproved(RECORDS_KIND, current)`), which is what the
module's upgrade gate reads.

Adoption is three things, not one: the proxies exist, the guard is in the slot, and the modules
are enabled. A gate finds a role by asking `supportsInterface(roleId)` of each address on
the Safe's `getModulesPaginated` list — `0xefb74036` for drafts, `0xee855023` for owner history —
so an unenabled module has no role to find. Enabling costs the Safe no authority: the modules
never call `execTransactionFromModule`, write only their own storage and answer views. The guard
still matters separately, because a guard is what sees writes. The factory's
`getDraftsModulesForSafe`, `getOwnerHistoryModulesForSafe` and `guardFor` are **indexes, not
proof** — creation is open, so anyone can append an entry for any Safe — and so are the CREATE2
prediction views `draftsModuleAddress` / `ownerHistoryModuleAddress` / `recordsModuleAddress`,
which order the probes and prove nothing. `recordsModule` is a mapping rather than a list, but it
is still not proof of installation: a proxy exists before any Safe enables it.

Source in `src/`, tests in `test/`, deploy script in `scripts/`.

`DraftsModuleV2` is `DraftsModuleV1` plus a label. The storage declarations are V1's, in V1's
order, with `mapping(bytes32 => string) _labels` appended after `genesisList`; nothing is renamed
or resized. The label is keyed by genesis, so appending a version or clearing the label never
touches the log. `setLabel` is `onlySafe`, refuses an unknown genesis with `UnknownGenesis`,
refuses more than 128 bytes with `LabelTooLong`, treats an empty string as "clear", and emits
`LabelSet`. `Entry` gains a `label` field at the end, filled by `fetch`, `fetchAll` and
`fetchAllPaged`; `labelOf` answers `""` for an unknown genesis. `NAME()` says V2, but the role id
is V1's id unchanged: labels are not part of what makes a contract a drafts module. Upgrade a V1
proxy with `upgradeTo(V2)`, never `upgradeToAndCall` (OZ 4.9.6 forces the delegatecall and this
module has no fallback). `AuthorFactory.setDraftsImplementation` is the only switch needed, and
`pnpm deploy:draftsv2` does it; a proxy created after it is V2.
`pnpm compile && pnpm test`; `pnpm deploy:authorcontracts` deploys both author implementations,
the factory, and the records implementation, sets it, and prints the four addresses.
`pnpm deploy:registry` deploys the registry on Base (see below).

## Deploying `DraftsModuleV2`

`pnpm deploy:draftsv2` deploys a `DraftsModuleV2` implementation and calls
`setDraftsImplementation` on an existing factory. It deploys with no constructor arguments, waits
for each receipt, and reads `draftsImplementation()` back to verify the pointer; the implementation
address and both transaction hashes are printed.

| env var                         | required | meaning                                                          |
| ------------------------------- | -------- | ---------------------------------------------------------------- |
| `PROTOCOL_PRIVATE_KEY`          | yes      | the factory's `deployer()` key; pays gas                         |
| `S2S_AUTHOR_CONTRACTS_FACTORY`  | yes      | the live factory; there is no default                            |
| `VITE_DRPC_API_KEY`             | no       | falls back to `https://mainnet.base.org`                          |

The script refuses to run when the RPC is not Base, the factory has no code, `protocolSafe()` is
zero, or the key's address is not the factory's `deployer()`. `setDraftsImplementation` appends to
an implementation history that is permanent, so the script checks again after the deploy: if the
factory already points at the address it just deployed, it exits 0 with a note and sends nothing.

Nothing is installed on a Safe by this. Every Safe that already has a drafts proxy keeps its
current implementation until that Safe sends its own `upgradeTo(<V2 address>)` — not
`upgradeToAndCall`. `s2s author upgrade` sends exactly that. A drafts proxy created after this run
is V2 from its constructor.

## Migrating a 1.4.1 Safe to 1.5.0

New Safes are created at Safe 1.5.0 (SafeL2 singleton
`0xEdd160fEBBD92E350D4D398fb636302fccd67C7e`, proxy factory
`0x14F2982D601c9458F93bd70B218933A6f8165e7b`, CompatibilityFallbackHandler
`0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4`). A Safe already deployed at 1.4.1 keeps its
address; the version is a storage slot, not part of the proxy.

`scripts/migrate-safes.ts` is the one-off operator script for the existing ones. It sends the Safe
a DELEGATECALL to Safe's canonical `SafeMigration` at
`0x6439e7ABD8Bb915A5263094784C5CF561c4172AC`, calling `migrateL2WithFallbackHandler()`, which
writes slot 0 and the handler slot. Before building a transaction it reads `SAFE_L2_SINGLETON()`,
`SAFE_FALLBACK_HANDLER()` and `SAFE_SINGLETON()` on that contract and refuses unless the first two
are the pinned 1.5.0 pair, the Safe answers `VERSION() == "1.4.1"`, and slot 0 is not already the
1.5.0 singleton. After a broadcast it requires `VERSION() == "1.5.0"` and the fallback handler to
be `0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4`.

It prints the Safe transaction and its `safeTxHash` by default; `--broadcast --private-key` sends
it for a 1-of-N Safe. It is not a CLI command and not a package script, and it is deleted once no
1.4.1 Safe remains.

## Handles: `S2SRegistry`

The handle is the unique name. `.s2s` is display only: no ENS, no DNS, no suffix onchain. The
author's records module holds the bio; the name is not written to it. `S2SRegistry` is upgradeable
only by the protocol Safe. It has no owner and no pause, and holds one live entry per handle:

| field             | meaning                                                                               |
| ----------------- | ------------------------------------------------------------------------------------- |
| `safe`            | the owning address; `resolve(handle)` returns it, or zero                             |
| `handle`          | the exact registered spelling, not the stripped one                                   |
| `version`         | 1 for a first registration, +1 per registration of this skeleton                      |
| `registeredAt`    | block timestamp of the live registration                                              |
| `recordsLocation` | the pointer named at registration; the owner can move it with `setRecordsLocation` |

Every rule is a byte rule on the raw UTF-8, checked in this order: 3–32 bytes, then `a-z 0-9 -`
only (uppercase is refused, never folded), then no leading, trailing or doubled hyphen, then
reservation, then the skeleton claim, then the cooldown. `InvalidChar(index)` names the byte that
was refused, so a two-byte character reports the index of its first byte.

The skeleton is the handle lowercased, `-` removed, then `0→o`, `1→l`, `i→l`, `5→s`, `rn→m`,
`vv→w`, applied in one pass over the hyphen-free bytes. The order matters: hyphens go before the
pair rules, so `cor-n` and `corn` both fold to `com`. The skeleton is what the one-name-per-spelling
rule keys on, so `alice`, `a1ice`, `al-ice` and `allce` claim the same name. `skeletonOf(handle)` is
public, `pure`, and canonical even for input registration refuses: `skeletonOf('ALICE')` is
`allce`. Validation uses the same function, so `check` cannot disagree with `register`.

One handle per address and one address per handle. `register(handle, recordsLocation)` is called by
the owner itself; there is no authorship check. It reverts `AlreadyRegistered` before it looks at
the name. `release()` deletes the entry, frees every spelling of the skeleton and starts a
**90-day cooldown** during which the name is unavailable to everyone, including the address that
released it. The version is keyed by the skeleton in `versionOf`, so any later spelling of it gets
version + 1 and a version is never reused. `setRecordsLocation` is the owner's only other write.

Governance can `reserve`/`unreserve` skeletons, `assignReserved(handle, owner, recordsLocation)` a
free reserved name, and `transferGovernance`. All three name writers run the same structure check
`register` does, so a spelling nobody could register reverts instead of reserving an unmatchable
skeleton. It has no function that changes a registered entry's `safe`, `version` or
`recordsLocation`, and no way to release on another owner's behalf. `assignReserved` leaves the
reservation set: a released assigned name returns to the reserved pool, not to public registration.

Upgrade rights belong to `protocolSafe`. `setProtocolSafe(address)` is `onlyProtocolSafe`; it
moves upgrade rights and nothing else, so a new protocol Safe can take over without redeploying the
registry. It refuses the registry's own address, which would leave no reachable upgrader.
`transferGovernance` does not move upgrade rights.

`check(handle)` returns `(available, reason)` and is caller-independent: it does not consider
whether the caller already holds a handle, and `register` still reverts `AlreadyRegistered` in
that case. `isAvailable(handle)` is the boolean form of `check`: it is true exactly when `check`
returns reason 0, carries no reason, and shares the same internal path.

| reason | constant                | meaning                                         |
| ------ | ----------------------- | ----------------------------------------------- |
| 0      | `REASON_FREE`           | registrable now                                 |
| 1      | `REASON_INVALID_CHAR`   | a byte outside `a-z 0-9 -`                      |
| 2      | `REASON_INVALID_LENGTH` | under 3 or over 32 bytes                        |
| 3      | `REASON_INVALID_HYPHEN` | leading, trailing or doubled hyphen             |
| 4      | `REASON_RESERVED`       | governance keeps the skeleton out of `register` |
| 5      | `REASON_SKELETON_TAKEN` | another handle with this skeleton is live       |
| 6      | `REASON_COOLING`        | released, still inside the 90 days              |
| 7      | `REASON_REGISTERED`     | this exact handle is live                       |

## Deploying the registry

`pnpm deploy:registry` deploys the `S2SRegistry` implementation, then an `ERC1967Proxy` with
`initialize(protocolSafe, governance)` as the construction call. It waits for each receipt, reads
`protocolSafe()` and `governance()` back from the proxy, and prints both addresses. The proxy is the
registry: that is the address the CLI and readers use. The implementation address is not.

The proxy is upgradeable only by the protocol Safe. The script refuses to run when the RPC's chain
id is not Base (8453), when any entry is malformed, or when the protocol Safe has no code.
`GOVERNANCE_ADDRESS` is optional and defaults to `PROTOCOL_SAFE_ADDRESS`; when set it must have
code. There is no default protocol Safe. `RESERVED_HANDLES` is checked against the handle byte rules
before anything is sent, and a `reserve` receipt that is not a success aborts instead of printing
`Reserved`.

| env var                 | required | meaning                                                                                                                                      |
| ----------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROTOCOL_PRIVATE_KEY`  | yes      | deployer key, pays gas                                                                                                                       |
| `PROTOCOL_SAFE_ADDRESS` | yes      | the only upgrader of the registry proxy; must have code                                                                                      |
| `GOVERNANCE_ADDRESS`    | no       | registry governance; defaults to the protocol Safe, must have code when set                                                                  |
| `RESERVED_HANDLES`      | no       | seed names to reserve. Only governance can send `reserve`, so unless the deployer is governance the script prints the `to`/`data` to execute |
| `VITE_DRPC_API_KEY`     | no       | falls back to `https://mainnet.base.org`                                                                                                     |

The proxy is not in the `Deployed on Base` table above: use the address the script prints, and
record it where the CLI reads its contract address from. Nothing is installed on any Safe by this
deployment.

## Per author Safe — the CLI does this

The per-Safe steps are not a manual chore any more: `s2s author new <pet>` installs on the author
it just created, and `s2s author init` does the same for an author that already exists. Both call
`createDraftsModule(safe)` and `createOwnerHistoryModule(safe)`, check `getDraftsModulesForSafe` /
`getOwnerHistoryModulesForSafe` first so a re-run deploys nothing, and then send the Safe's
`setGuard(guard)`. On a multisig author Safe — where one key cannot execute that transaction — the
factory calls still run, the command stops at `pending-safe` and prints the `to`/`data` to propose,
and an existing guard is never overwritten. See
`docs/specs/author/SPEC-author-cli.md#installing-the-author-contracts`.

The same three steps by hand, when the CLI is not the tool in hand:

1. `createDraftsModule(safe)` on the factory → the drafts proxy. Nothing else to do: its gate is
   `msg.sender == safe`, so the Safe sends `append` to the proxy directly.
2. `createOwnerHistoryModule(safe)` on the factory → `(module, guard)`.
3. One transaction **from the Safe** carrying the batch: `setGuard(guard)` and
   `enableModule(drafts)`, `enableModule(history)` (`to = safe`, the three calls in one `multiSend`
   or one Safe transaction). `setGuard` checks ERC-165 first and reverts `GS300` for anything that
   does not answer `Guard`'s interface id; `enableModule` is `onlySelf` and reverts `GS102` when
   the module is already enabled, so send only what is missing.

`enableModule` is part of the install. What it does not give the modules is the ability to execute
as the Safe: neither calls `execTransactionFromModule`, `setGuard` is `onlySelf`, `sync()` is
permissionless, and every read is a `view` call.

## The owner-history hook is best-effort. Read this before proposing a rotation.

Safe 1.4.1 has no owner-rotation callback. The only tap is a transaction guard:
`execTransaction` calls `checkAfterExecution` after every execution, and every
owner mutation is `onlySelf`, so a guard _sees_ every rotation. Seeing is not the
same as recording.

`OwnerHistoryGuard` forwards at most 600k of gas to `sync()` and keeps 20k back so
the Safe's own transaction can never fail because of it — a guard that reverts is
a permanent brick, so the guard is written to swallow everything. The consequence
is that a Safe transaction whose gas limit is the _estimated_ cost starves the
hook: the sync is skipped, `SyncFailed(blockNumber)` is emitted, the era is
stamped at the next successful `sync()` instead of at the rotation block, and the
gap is legible as `lastSyncedBlock()` lagging behind the rotation.

So, when rotating owners on a guarded author Safe:

- propose the transaction with **at least `600_000 + 40_000` of headroom** above
  the estimate, **or** include an explicit `sync()` call in the batch (which needs
  no headroom, because it is the call itself);
- afterwards check that `SyncFailed` was not emitted and that
  `lastSyncedBlock()` moved;
- if it did not, anyone can repair it with a plain `sync()` — `sync()` is
  permissionless, reads nothing but `safe.getOwners()`, and writes nothing but
  what the Safe already says.

The guard's job is the safety net for rotations that arrive through other clients
(the Safe web app, a hardware wallet, a script). The primary path for a rotation
proposed by this project's own tooling should be an explicit `sync()`.

Two holes worth knowing, both properties of Safe 1.4.1:

- `execTransactionFromModule` is a self-call and skips guards, so an enabled Safe
  module can rotate owners — and can `setGuard(address(0))` — with no hook at all.
  The guard covers transactions, not a malicious module. It is also the only path
  that can remove a bricked guard.
- An owner rotation too large for the 600k ceiling (an era beyond ten owners
  gaining one, measured) always misses the hook and is always repaired later.

## The publish surface

`main` is `generated/abis/index.ts`, which is generated on `pnpm compile` by
`hardhat-deploy`'s `generateTypedArtifacts` hook and exports the ABIs of everything in `src/` —
the five contracts above and the interfaces they share — because the hook has no include/exclude
option. It skips files whose path ends in `.t.sol`, which is why the test fixtures live in
`test/MockSafe.t.sol` and `test/RegistryMocks.t.sol`. Keep fixtures in a `.t.sol` file or they
will be published as if they were part of the ABI surface.
