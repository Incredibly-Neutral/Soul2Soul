# SPEC-author-drafts — the draft log on the author Safe

> **Parent:** [SPEC-author](SPEC-author.md) — the authoring front door.
> **Sibling (the log this mirrors):** [SPEC-publication-agreements](../publication/SPEC-publication-agreements.md) —
> the same append log plus the deal layer, which this one does not have.
> **Siblings (context):** [SPEC-publication-account](../publication/SPEC-publication-account.md) — how a
> module is installed on a Safe; [SPEC-author-shared](SPEC-author-shared.md) — where the genesis id comes
> from.
>
> **Type:** component spec. It owns the drafts half of one package — `src/author/contracts`,
> `DraftsModuleV1`, `DraftsModuleV2` and their side of `AuthorFactory` — and the meaning of the log it keeps.
>
> **Status:** the package is written and tested (`src/author/contracts`, 28 node-test cases for the
> drafts modules) and V1 is deployed on Base — implementation `0x4Af56578974F04AF041CDE6CFB2676f9Ce96905C`, via
> `AuthorFactory` `0xeE0edDB23909f38eA39bb441aA95ed06e63e147c`. `DraftsModuleV2` adds a per-genesis label
> and is in this tree, not yet deployed. The previous factory
> `0xC70eEA1E873DDa4D260f080e3b1698fBC8BD9f2E` carried no records role and is not shipped. The **per-Safe proxy is
> installed by the CLI** (`s2s author new`, or `s2s author init` for an author that already exists),
> which calls `createDraftsModule(safe)`, and the Safe enables the proxy in the same transaction that
> installs the owner-history guard — see [SPEC-author-cli](SPEC-author-cli.md#installing-the-author-contracts). The interface below is
> frozen; anything under [open questions](#open-questions) is not
> decided and must not be treated as a guarantee.

---

## Responsibility

A UUPS module installed on an author Safe, keeping **drafts**: the versions an author uploaded,
offered to a publication or not. V2 is V1 plus one label per genesis. Its storage, per instance, is
exactly five declaration-ordered storage variables — the order is part of the upgrade contract, so
read it here rather than from a diff:

| declaration | type | holds |
|---|---|---|
| `safe` | `address` | the only writer, set once by `initialize` |
| `versions` | `mapping(bytes32 => Version[])` | the version log, per genesis; the count **is** the array length, there is no separate counter |
| `genesisAuthor` | `mapping(bytes32 => address)` | the binding, written once on a genesis's first append |
| `genesisList` | `bytes32[]` | every bound genesis, insertion order; its length is `count()` |
| `_labels` | `mapping(bytes32 => string)` | the display name per genesis; empty means none |

The label mapping is appended **after** every V1 declaration: nothing above it moved, so a V1 proxy
reads its old slots unchanged after the upgrade. There is no `mapping(bytes32 => bool) isDraft` and
no stored `authorOf` map: both are **view functions** over `genesisAuthor` — `isDraft(g)` is
`genesisAuthor[g] != address(0)`, `authorOf(g)` returns the mapped address (or `address(0)`).
`Entry` is assembled on read and never stored.

It does not hold content, encryption, deals, offers, whitelists, config, or the site root. Its only
display data is the label. It never
learns which publication a draft is for, because a draft has none — that is the whole difference from
the publication module, and it is what makes the module small.

`src/author/contracts` is the first contracts package in the author tree; the publishing contracts live
under `src/publication/contracts`. Same toolchain, same deployment shape: one implementation per version,
one ERC-1967 proxy per Safe, the factory tracking which proxy belongs to which Safe. `pnpm deploy:draftsv2`
deploys a V2 implementation and moves `draftsImplementation()`; it refuses a factory with no code, a zero
`protocolSafe()`, and a key that is not `deployer()`, verifies the pointer after the set, and sends
nothing when the factory already names the address it just deployed.

## The identifiers

| | what it is |
|---|---|
| `genesis` (`bytes32`) | the document's permanent identity — same convention as the publication module, `toBytes32Id(ref)` from `shared`: keccak256 of anything that is not `0x` + 64 hex, passthrough otherwise. Stable across revisions. |
| `cid` (`string`) | *this version's* bytes. Not stable. |
| `label` (`string`, at most 128 bytes) | the manuscript's display name, keyed by genesis, not by version. Empty means none. Written only by `setLabel`. |
| `timestamp` (`uint64` stored, `uint256` on the read) | block time at append. |
| `blockNumber` (`uint64` on the read) | block at append. `0` means the version was written before this implementation, or carried in by `absorb()`, and the log holds no block for it. Never block zero of a chain. |

The genesis is **the same value** the note's frontmatter carries and the value `makeOffer` would use.
Nothing converts between the draft log and the publication log, because there is nothing to convert: it
is one id, kept in two places.

## `append` and `setLabel` — the writes

```solidity
function append(bytes32 genesis, string calldata cid) external onlySafe
function setLabel(bytes32 genesis, string calldata label) external onlySafe
```

`append` is the only write to the log; `setLabel` writes only `_labels`. Both are `onlySafe`, and
their order against each other does not matter: a label needs a version to exist, and a version
never reads or writes a label.

- `genesis == bytes32(0)` → `ZeroHash()`; `cid.length == 0` → `EmptyCid()`.
- `initialize(address(0))` → `ZeroAddress()`. A zero `safe` passes no caller check ever, so the module
  would be born dead — writes and upgrades both unreachable and nothing able to repair it. The
  initializer runs inside the proxy's constructor, so `createDraftsModule(address(0))` reverts with
  `ZeroAddress()` and no proxy is left behind.
- **First append of a genesis** — `genesisAuthor[genesis] = safe` and the genesis is pushed onto
  `genesisList`. Nothing else is written: `isDraft` and `authorOf` derive from that one map, so there is
  no second flag to keep in step.
- **Every append** — push `Version { cid, timestamp, blockNumber }`, emit
  `Appended(bytes32 indexed genesis, string cid, uint256 versionIndex, address indexed author)`.
- **Both numbers come from the block, never from a parameter.** A caller-supplied block would let
  an author stamp a version into any block, and the log's whole value is that its ordering is the
  chain's.
- **The label is not a version.** `setLabel` on a known genesis writes `_labels[genesis]` and emits
  `LabelSet(genesis, label)`; it never touches `versions`, `genesisAuthor` or `genesisList`. An
  empty string clears the label. An unknown genesis (no version in this instance) reverts
  `UnknownGenesis(genesis)`; more than 128 **bytes** reverts `LabelTooLong(label)`. The cap is bytes,
  not characters, so a label may be shorter than 128 characters in a multi-byte script and still
  fit. Appending a version neither requires a label nor changes one.

The CLI writes the label where the title is already known. After a real append,
`s2s author upload` / `offer` / `publish` calls `setLabel(genesis, parsed.label)` as the author Safe:
the frontmatter `label` is the manuscript's public short name, and the heading title is not. A note
without a `label` gets no label, and `drafts list` shows its genesis instead. The value is trimmed and
capped at 128 bytes; an empty or over-long label is not written and the append stands. `s2s drafts label <genesis> <label>` backfills one for an existing row under the same
rules: an unknown genesis fails with the module's own `UnknownGenesis`, and a Safe above one owner
proposes the self-call instead of sending it. A V1 module has no `setLabel`, so both paths skip the
write and say on stderr that the drafts module needs the V2 upgrade before labels are recorded. A
label write that fails never turns a landed append into a failed command: the append result stands,
the failure is a warning.

The gate is `msg.sender == safe` and nothing else. There is no `canPublish`, no whitelist, no developer
list, no author EOA. Read that against `makeOffer`
([agreements](../publication/SPEC-publication-agreements.md)), which admits any `canPublish` address and
then sorts the caller into offer or deal: the draft log admits no one but the Safe, because a draft is
not a public act and there is no second party to admit.

INV-10 still holds — **the Safe acts, the EOA signs** — and it costs more here than it looks. The Safe's
owners must propose an `append` through the Safe, so on an N-of-M author Safe *recording a draft* is a
governance act. That is the price of putting the index on-chain at all; see AUTHOR-1 below.

## Reads

| call | answers |
|---|---|
| `fetchAll() -> Entry[]` | every draft, insertion order |
| `fetchAllPaged(uint256 offset, uint256 limit) -> Entry[]` | a window of the same list |
| `fetch(bytes32 genesis) -> Entry` | one draft; **unknown genesis returns a zeroed `Entry` with `versionCount == 0` and never reverts** |
| `history(bytes32 genesis) -> (uint256[] timestamps, string[] cids)` | parallel arrays, insertion order |
| `blocksOf(bytes32 genesis) -> uint64[]` | the block behind each entry of `history`, index for index; `0` where none was recorded |
| `versionCount(bytes32 genesis) -> uint256` | versions logged for one genesis |
| `count() -> uint256` | number of drafts (the list length) |
| `isDraft(bytes32 genesis) -> bool` | bound to this Safe |
| `authorOf(bytes32 genesis) -> address` | the Safe that bound it, or `address(0)` |
| `labelOf(bytes32 genesis) -> string` | the label set for the genesis, or `""` when none is set or the genesis is unknown |

```solidity
struct Version { string cid; uint64 timestamp; uint64 blockNumber; }
struct Entry   { bytes32 genesis; address author; string cid; uint256 timestamp; uint256 versionCount; string label; }
```

`Entry` is assembled on read and never stored — as on the publication side. Its `cid` and `timestamp` are
the **latest** version's; `versionCount` is how many there are; `label` is the genesis-keyed label, an
empty string when none was set. Every read that returns an `Entry` — `fetch`, `fetchAll`,
`fetchAllPaged` — fills all six fields, so a label set once appears in every listing without a second
read. An unknown genesis still returns the zeroed `Entry`, whose `label` is `""`.

`Version` is two words per element: `cid` is a string and always starts with its length word, and
the two `uint64`s pack into the second word. That is why recording the block moved no stored entry
and renumbered no declaration. A version written before this implementation reads back as one
`uint256` timestamp, which the two-`uint64` layout reads as that timestamp in the low word and
zero above it — so `blockNumber == 0` is the pre-upgrade form, and `timestamp` is unchanged.

`blocksOf` is a separate call rather than a third return value of `history`, so the read existing
callers use keeps its shape and a reader that does not need blocks pays nothing for them.

**The CLI decodes pages with the V2 ABI, and falls back to V1.** A proxy still on V1 answers a
five-field `Entry` where V2 declares six, so the same page is re-read with the V1 ABI and every
later page stays on it; a V1 read has no label field, which is the truthful answer for that module.
`s2s drafts list` prints the label in the genesis's place and an entry without one prints its
genesis.

**Call `fetchAllPaged`, not `fetchAll`.** The paged read is what a UI should use: `s2s drafts list`
is one, reading `count()` and then `fetchAllPaged` in pages of 100. An unpaged `fetchAll` builds
and returns the whole log in one `eth_call` and fails once the log is big enough to matter. The
unpaged `fetchAll` and `history` are for scripts and small logs — `history` is per genesis and
bounded by that genesis's version count, `fetchAll` is bounded by `count()` and is not.

Paging never reverts: `offset >= count` or `limit == 0` returns an empty array, and a limit past the end
— including `type(uint256).max` — is clamped to `count - offset`, never overflowed.

The first four fields match the publication `Entry` (`genesis, author, cid, timestamp`) field for field;
this `Entry` appends `versionCount` and then `label`. The two structs are still distinct types with
distinct ABIs — a decoder written against one must never be pointed at the other, and nothing catches it
for you, but at least the shared prefix reads identically.

## Events and upgrade

- `Appended(bytes32 indexed genesis, string cid, uint256 versionIndex, address indexed author)`
- `LabelSet(bytes32 indexed genesis, string label)`
- `ContractUpgraded(address indexed implementation)`

`LabelSet` is emitted on every `setLabel`, including the clear, so a reader indexing labels sees the
empty string that removed one.

UUPS. `initialize(address safe)` sets the Safe and rejects `address(0)`; `_authorizeUpgrade` is
`onlySafe` and the module's own `ContractUpgraded` is the record of the implementation swap. Assert the
module's event, not the base's — OZ's proxy also emits its own, and the two are not the same guarantee.

**The Safe upgrades with `upgradeTo`, not `upgradeToAndCall`.** OZ 4.9.6's `upgradeToAndCall` forces the
delegatecall (`forceCall = true`) and this module has no fallback, so `upgradeToAndCall(impl, "0x")`
reverts with `Address: low-level delegate call failed` even from the Safe. The empty-calldata upgrade is
`upgradeTo`.

**V2 upgrades V1 in place.** `DraftsModuleV2` is a copy of V1 plus `_labels` at the end of the
storage declarations and `label` at the end of `Entry`. It keeps `IDraftsModule` and therefore
`0xefb74036`, keeps `proxiableUUID`, and keeps `_authorizeUpgrade` as `onlySafe`, so a proxy created
over V1 takes V2's code with the same `upgradeTo` and no migration call. The label of every genesis is
empty until the Safe sets one, which is the same state a genesis had before the field existed. A V1
proxy cannot call `setLabel` — V1's code has no such function — until it has been upgraded. A V2-ABI
reader pointed at an unupgraded V1 proxy fails to decode (`labelOf` reverts, and a five-field `Entry`
does not match the six the V2 ABI declares), so treat that failure as "no labels" and fall back to
the V1 read.

**Discovery is ERC-165, not the name.** The module answers
`supportsInterface(0xefb74036)` — the id of `IDraftsModule`, which is `append`, `isDraft`,
`authorOf` and `count` — and `0x01ffc9a7`, and nothing else. The id is a compile-time constant of
the deployed contract and may never change after publication: a reader that already holds an id
cannot be reached by an upgrade, so a changed id makes every published module undiscoverable for
good. `blocksOf`, `history`, `labelOf`, `setLabel` and `Entry.label` sit outside the id, so a reader
that needs them cannot discover them by role. `IDraftsModule` is defined once, in
`DraftsModuleV1.sol`; V2 imports it rather than redeclaring it, which is what keeps the id one value.

`NAME()` returns `"S2S Drafts Module V2"` and is a human-readable diagnostic. Nothing discovers a
module by it, and copying the string proves nothing. `NAME()` in V1 said V1; it may change.

The implementation in `src/author/contracts` answers the id; the deployment this spec records
predates it and answers nothing, so a gate cannot resolve an unmigrated Safe by role until that Safe
adopts the new modules.

## The factory

One factory for the whole package — `AuthorFactory(draftsImplementation, ownerHistoryImplementation,
protocolSafe)`, shared with [owner history](SPEC-author-owner-history.md). It also carries the
records role: `recordsImplementation`, `RECORDS_KIND`, `createRecordsModule(safe)`,
`recordsModuleAddress(safe)`, `setRecordsImplementation`, `latestImplementation(kind)` and
`isApproved(kind, implementation)`, described in
[SPEC-author-cli](SPEC-author-cli.md#installing-the-author-contracts). The drafts half:

| member | behaviour |
|---|---|
| `createDraftsModule(address safe) -> address` | CREATE2-deploy an ERC-1967 proxy over `draftsImplementation()`, initialised with `safe`; push the proxy onto `getDraftsModulesForSafe(safe)` |
| `draftsModuleAddress(address safe) -> address` | the address the next `createDraftsModule(safe)` would land on, for the current implementation and nonce |
| `setDraftsImplementation(address)` | **`onlyDeployer`** — set `draftsImplementation()`, push onto the drafts implementation history |
| `getDraftsModulesForSafe(address) -> address[]` | every proxy anyone told this factory about for that Safe |
| `draftsImplementationCount() -> uint256` | history length |
| `getDraftsImplementationByVersion(uint256) -> address` | 1-based; reverts `InvalidVersion()` outside `1..count` |
| `deployer() -> address` | `immutable`, set to `msg.sender` at construction; the only address any `set*Implementation` admits (`OnlyDeployer()`) |
| `protocolSafe() -> address` | `immutable`, the protocol Safe the records implementation compares its own constructor argument against; not an authority here |

**`setDraftsImplementation` is gated because the ungated version is a takeover.** Whoever moves
`draftsImplementation()` decides what the next `createDraftsModule` deploys, and a proxy over an
attacker's implementation executes as the Safe the moment that Safe uses it. The gate is an immutable
constructor-set deployer rather than an owner: there is no admin slot to rotate, and none to compromise.
The owner-history pointer is a separate slot with a separate history, so moving one never silently moves
the other.

**`createDraftsModule` stays permissionless, deliberately.** Deploying a proxy costs the caller gas and
installs nothing on any Safe — the Safe must still call the module in its own transaction. Gating it would
buy nothing and would put a trusted party between an author and their own module. That is why the CLI can
run it for any author Safe (`s2s author new` / `s2s author init`, which check the Safe's enabled list
first so a second run deploys nothing): the drafts side needs a Safe call only to be enabled, because
the proxy's gate is `msg.sender == safe` and the Safe sends `append` to it directly.

**The factory also names the upgrade path.** `draftsImplementation()`, `ownerHistoryImplementation()`
and `recordsImplementation()` are the implementations the next create would deploy, and they are the
targets an existing proxy moves to: `s2s author upgrade` reads each enabled proxy's EIP-1967 slot and
has the Safe send `upgradeTo(target)` on that proxy, in the order drafts, owner history, records. The
proxies keep their addresses and their storage; only the implementation slot changes. It is
`upgradeTo` because of the empty-calldata rule above: `upgradeToAndCall(target, 0x)` forces the
delegatecall and reverts against an implementation with no fallback.
Setting an implementation is `onlyDeployer` and approves nothing retroactively, so a moved pointer is
what makes the target legal for existing modules; the records module additionally checks its own
factory's `isApproved(moduleKind, target)` before its upgrade.

**The address is predictable, and a prediction is a hint.** The salt is
`keccak256(abi.encode(role, safe, nonce))` — the role keeps the two module kinds apart, the Safe and
a per-role counter keep every create apart, and no caller can choose a salt. The initializer is part
of the init code, so two Safes cannot collide. `draftsModuleAddress` returns the CREATE2 result for
the next create, exactly, until something intervenes: another caller creates for the same Safe first
and takes the nonce, or `setDraftsImplementation` lands and changes the code hash. Neither is a
branch the view can see. Creation is permissionless, so the prediction is never a reservation: read
it, then let the Safe check what it was actually handed.

The prediction is a fast path, never proof. The implementation pointer is settable, so the address a
view answers is the address the factory would deploy *now*, not the module a Safe adopted. Only the
enabled list answers that.

One consequence of that openness, which readers get wrong:

- **`getDraftsModulesForSafe` is forgeable.** `createDraftsModule(victimSafe)` from any account pushes an
  entry into the index for `victimSafe`, so the list contains proxies that Safe never created and never
  used. A Safe's own record of use — an event it emitted, a call it made — is the only proof; treat an
  index entry as a lead, not as installation.

The factory is an index for readers, not a permission: neither `getDraftsModulesForSafe` nor the
implementation history authenticates anything.

## Two logs, one genesis

The draft log is the author's; the publication log is the publication's. A genesis that later becomes an
offer exists in **both**, and the second write is an **explicit copy** — the author calls `makeOffer`
with a CID — not a pointer, not a reference, not a shared row. Nothing in either contract reads the
other. What follows:

- **The two logs can disagree, and that is normal.** Append draft v3, offer v2, and each log has a
  different "latest". No function compares them, and no reader may assume they match.
- **The draft log is untouched by everything the publication does.** Retract, demote, revoke a
  whitelist entry, upgrade the publication module — the draft entry stays. That is AUTHOR-3 and AUTHOR-9
  working at the author's end of the relation.
- **`authorOf` here is not evidence of authorship for the publication.** The record a gate and a byline
  read is the publication-side `genesisAuthor`, written when the offer is made. The draft-side binding
  says only "this Safe kept this document here".
- **Being a draft is not a step in a state machine.** Nothing transitions; a genesis may be a draft
  forever, a draft and a deal at once, or a deal with no draft entry ever having existed.

## Opening a draft

The press's drafts decrypt path asks this log through `canAuthorVerdict`, the shared gate, which
does the whole decision in one call: resolve the Safe's drafts module and owner-history module from
the Safe's enabled-module list, require `authorOf(genesis)` to name the Safe it was asked about, and
answer ownership. The proof that this log names a Safe is part of that answer: a genesis kept in
another Safe's log, or an unknown one the zeroed `Entry` answers for, is refused there. A Safe whose
modules cannot be resolved is refused too, not answered live: without the drafts module there is no
`authorOf` and no height. A drafts log with no owner-history module beside it is refused only where
the log records a block; at no height the live owner set answers, and needs no history. The gate's rules, and the version with a block of 0, are stated in
SPEC-gates and not repeated here.

The verdict carries what the gate read — the modules, the entry author, the judged block and which
owner set answered — so the caller resolves nothing a second time and reads the entry from the module
the answer came from. On the append-block path the entry read is pinned to the block ownership was
judged at, so the ciphertext opened and the owner set it was judged under are one version, and a
version appended since cannot be read at the head under an older owner's answer. Where the log
records no height there is nothing to pin to and the entry is read at the head, the present the live
answer was given in.

## Reading a draft back

`canAuthorVerdict` answers whether a caller may open a version; the CLI carries that request for its
author. `s2s drafts fetch <order|genesis>` reads the row's latest `cid`, reads the item there, and —
when the item says `encryption: true` — signs `'lit actions auth'` as a personal message and asks the
decrypt action with the protocol PKP, the Safe the row bound and the genesis. `s2s drafts pull
<folder>` does the same per row and writes the result into a folder. Both resolve the same module the
listing did, so the row a number names and the rows a pull walks are one log.

The body is the author's, not the chain's: what comes back is the document that was signed, and the
CLI rebuilds it into a note carrying the row (`genesis`, `cid`, `author`), the dates the version was
signed with, `encrypted`, and the public block's post type, locale, tags, parent, position and label,
with the body document's `custom` bag written out key for key — so that note is what the next
`upload` appends to the same draft as its next version. What an upload derives — the proof, the
objectId, the plaintext hash, and the new `modifiedDate` — is not in a note and is not preserved. A
plaintext version is copied without asking Lit, because its bytes were never closed. Nothing on the
write side changes: the log still holds a genesis, a CID and a binding, and neither read command
writes to it.

## Adoption

An author keeps their Safe and adopts new modules on it. The Safe address is the byline and the
publisher of the log, so it must not move; what changes is which proxy answers for the log, and
the enabled-module list says which one.

`absorb()` carries the log across. It is a Safe call that copies the previous module's whole log —
every genesis, in order, with its binding and every version — into the new instance. The imported
versions answer `blockNumber` 0: they were written at a block this instance cannot see, and nothing
in the copy records which block it was. Ownership is judged at the append block, and 0 is no block,
so the copied versions are judged against the Safe's live owner set instead: whoever owns the Safe
now can open them, and the owner set they were written under is not recoverable from the copy. The
same holds for a version appended before the module recorded `blockNumber` at all. Absorbing keeps
the history and moves the access to the present, which is the price of the copy rather than a second
reading of the same question.

What does not survive is the log's source. Nothing records which module a version came from, so an
absorbed log cannot be checked against the old proxy except by reading it. Only the log is carried:
owner-history eras recorded before the migration stay in the old proxy and are not part of the new
one.

Adoption is one Safe transaction: `enableModule(new)`, `setGuard(newGuard)`, `disableModule(old)`.
The guard is bound to the module it was minted with, so it moves too, and `disableModule` needs the
old module's linked-list predecessor. A module the Safe cannot disable is a call surface it has given
away for good; the module never asks to be enabled, and nothing in this package writes the Safe's
storage.

## Invariants

- **Append-only.** No function removes a version, a draft, or a binding. `onlySafe` cannot delete either.
  `setLabel` can clear a label, and that clears a display string, never a version.
- **The genesis binding is write-once.** `genesisAuthor[genesis]` is set on the first append and never
  reassigned; there is no transfer, no re-bind, no adoption path. A later append to the same genesis
  writes only a `Version`, never the binding and never a second list entry. Scope caveat: the binding lives in one
  module instance, so a second drafts module installed on the same Safe has its own empty map. The
  invariant is **per instance**, not per account.
- **Only the Safe writes.** Every mutating function is `onlySafe`, including the upgrade; the label is
  no exception.
- **Version order is insertion order** — within a genesis, and across the draft list. There is no
  swap-pop and no removal, so pagination is stable: appends only extend. The publication sets get their
  ordering hazard from removal; this log cannot have it.
- **The log holds identities and CIDs, never bodies.** A genesis gets a binding and every version a
  `cid`; a public gateway serves the bytes that CID names, and nothing in the module reads them. Those
  bytes are ciphertext by default — the CLI encrypts a draft the way AUTHOR-2 encrypts a manuscript —
  so the CID is public and the document is not, and opening it is the decrypt action's decision, taken
  against this log rather than against the item. A version uploaded plaintext stays plaintext: the log
  cannot tell the two apart, and neither can a reader without the item's own `encryption` flag.
- **The block is the chain's.** `timestamp` and `blockNumber` are read from the block at append, never
  taken as arguments, and never rewritten. `blockNumber == 0` marks a version this instance did not
  write, or wrote before the field existed.
- **The role id is fixed.** `supportsInterface(0xefb74036)` answers true on every published drafts
  module, from a compile-time constant that no upgrade and no storage can move.
- **Reads never revert on unknown input.** `fetch`, `history`, `blocksOf`, `versionCount`, `isDraft`,
  `authorOf` all answer for a genesis that was never appended.
- **AUTHOR-1 holds: the log never causes the write.** The bytes are pinned before the append runs,
  and `append` is a separate, deliberate, signed act by the Safe. Saving a note never waits on the
  log; a version the publish path could not append is recorded later with `s2s drafts append`
  ([SPEC-author-cli](SPEC-author-cli.md)). The log is an index of what was uploaded.

## What the log does not do

These hold for V1 and V2 alike; the label is the one addition, and it is metadata, not a version.

- **No dedupe.** Appending the CID that is already the latest one is not a no-op: it pushes another
  version with the same `cid` and a new `timestamp`, and `history` then shows it twice. A retried
  append — the same `append` sent twice — is how it happens in practice, and the log
  cannot tell a retry from a deliberate re-record. Readers that care compare CID and timestamp.
- **No delete, no tombstone.** And no `tombstone` field at all — do not copy the publication module's
  dead one.
- **No encryption.** No ciphertext, no access control, no Lit gate, no collection.
- **No publication side.** No offer, no deal, no accept, no whitelist, no `publication` field anywhere.
- **No cross-log verification.** Nothing checks that a CID offered to a publication matches a CID in the
  draft log.
- **No metadata beyond `cid`, `timestamp`, `blockNumber` and the one label.** No title, slug, tags,
  locale, or per-version name — those stay in the note and in the signed content item. The label is
  per genesis and is the only display string the module stores.
- **No writes beyond the publish path, the backfill and the label.** `s2s author upload`, `offer` and
  `publish` append; `preview` does not, because a preview is not a version, and nothing but
  `s2s author migrate` calls `absorb()`. The log accepts an append from one caller: the Safe,
  through `append(bytes32 genesis, string cid)`, so the appending key has to meet the Safe's
  threshold — a Safe above it refuses before sending. Reading is the other direction:
  `s2s drafts list` lists the log, and `s2s drafts append <genesis> <cid>` records a version a
  failed publish did not. `s2s drafts label <genesis> <label>` sets only the display name, never a
  version, and a real append writes that name too ([SPEC-author-cli](SPEC-author-cli.md)). The
  package's own surface stays contracts only.

## Open questions

1. **Writer auth beyond the Safe.** Today every draft is an N-of-M governance act, the CLI's own
   appends included: it sends `append` as a Safe transaction, so a multi-owner Safe needs its
   owners. A scoped signer is the obvious relief — undecided.
2. **Who can read a draft besides its author.** Encryption is settled: an upload encrypts by default,
   and opening the bytes is the GATES-1 decrypt action, which asks this log whether the caller was an
   owner when the version landed. What is undecided is anything wider — a gated collection that shares
   a draft before an offer, a press reading one on the author's behalf, what a key rotation does to
   versions encrypted under the old one.
3. **Deletion.** Append-only means a mistaken upload is in the index forever. A `tombstone` that means
   something, or an `onlySafe` hide flag, is undecided — and the publication module's dead field is the
   cautionary example of adding one without a feature.
4. **The label is settled in V2; who writes it is not.** A draft entry now carries a short label
   (`setLabel`, capped at 128 bytes) so a listing can show a name without fetching the envelope. It is
   `onlySafe`, so setting one is the same governance act as appending; whether a scoped signer should be
   able to set it is open with question 1. The CLI writes it after a real append and through
   `s2s drafts label`.
5. **Is this the works list (AUTHOR-9)?** No — [RFC-001](../../rfc/RFC-001-portable-byline.md) is the
   byline and covers works that carry agreements. Whether the byline should also read drafts is open.
6. **Is a draft entry ever pruned?** Not in V1 (INV: append-only). If storage cost on Base becomes the
   complaint, an `onlySafe` prune that keeps the CID but drops the record is the first thing to weigh
   against the invariant that `history` is a complete trail.

Settled by the implementation, recorded here so it stops being a question: `versionIndex` is
**0-based** (the index the new version just took, i.e. the old length); a paged read returns an
**empty array** when `offset >= count` or `limit == 0`, and otherwise **clamps** the end at `count`;
`fetch` on an unknown genesis returns the zeroed `Entry` rather than reverting. **The CLI reads the
log: `s2s drafts list`, `s2s drafts fetch`, `s2s drafts pull`.** They list the active author Safe's
drafts, take the module from the Safe's enabled list first and from the factory index after that, page
the read, and turn a row back into a note through the decrypt action — see
[SPEC-author-cli](SPEC-author-cli.md). **The write path owns the append.** The CLI appends as part
of the command that produced the bytes — after the Kubo upload, before the offer — and
`s2s drafts append <genesis> <cid>` is the retry when that send fails; no other host writes the log.
The count in the result is a read taken after the send, not this version's index, and a failed
read drops it rather than failing a command whose transaction already landed: the retry it would
advise appends a second version, and the module does not dedupe.

## Safe-to-change vs do-not-touch

- 🟢 read helpers; events; a `tombstone` that does something; explicit paging bounds; a second factory
  entry point; another keyed display string beside `_labels` (a new variable goes at the end).
- 🔴 append-only and the write-once binding; **per-draft metadata** — adding a field to the storage
  struct `Version` changes its element stride, so every existing `versions[genesis][i]` decodes shifted
  and every stored version is corrupted. `Entry` is a return type and may grow; `Version` may not.
  Nothing in the storage declarations may be reordered, including `_labels`, which must stay after
  `genesisList` (moving it above a V1 declaration changes what V1 wrote); the `onlySafe` gate on both
  writes; the `Entry` tuple order once an ABI is generated and consumed; the role id `0xefb74036` (a
  reader that holds it cannot be told about a new one); the plaintext statement in V1 (it is a claim
  the code has to keep true). `NAME()` is a diagnostic and may change.

## Test seams

- `append` truth table: the Safe (happy path); the Safe's own owner EOA; another Safe; the module itself
  → all revert. `ZeroHash` on `bytes32(0)`; `EmptyCid` on `""`.
- First append binds, second append must not move `authorOf`; a genesis appended twice has
  `versionCount == 2` and `history` returns both cids in insertion order.
- `fetch(unknown)` → zeroed `Entry`, `versionCount == 0`, no revert; `fetchAll` order equals append
  order; paged windows tile `fetchAll` exactly.
- `history` returns arrays of equal length, same order, non-decreasing timestamps; `blocksOf` returns
  one block per version, `0` only where the entry predates the field.
- A version appended now carries the block it landed in, and `blocksOf` widens to `uint64` in the same
  order as `history`.
- `supportsInterface` answers `0xefb74036` and `0x01ffc9a7`, and `0xffffffff` is false; the id differs
  from the owner-history id and the guard's.
- Factory: two `createDraftsModule` calls for one Safe → two proxies, `getDraftsModulesForSafe`
  length 2; `setDraftsImplementation` then `createDraftsModule` → new proxy on the new implementation,
  old one untouched; `getDraftsImplementationByVersion(0)` and `(count + 1)` revert `InvalidVersion()`.
- Upgrade: `upgradeToAndCall` from a non-Safe reverts `OnlySafe`; `initialize` on the
  bare implementation reverts `Initializable: contract is already initialized`; a second `initialize`
  on the proxy reverts the same; the Safe's `upgradeTo` succeeds, emits exactly one `ContractUpgraded`,
  and leaves `safe`, `count()` and the log readable afterwards. V1 → V2: append two versions on a V1
  proxy, `upgradeTo(V2)`, set a label, then read back both versions in order, `authorOf`, `count()` and
  the label through `fetch`; `supportsInterface(0xefb74036)` still answers true.
- Label: set and read through `fetch`, `fetchAll` and `fetchAllPaged`; the Safe writes and a stranger
  reverts `OnlySafe`; an unknown genesis reverts `UnknownGenesis(genesis)`; 129 bytes reverts
  `LabelTooLong(label)` and 128 bytes is accepted; `""` clears it and emits `LabelSet`; two appends do
  not move it.
- Factory: a V2 proxy from `createDraftsModule` after `setDraftsImplementation(V2)` appends and labels
  end to end, and the V2 implementation is the second entry in the drafts history.
- Factory auth: `setDraftsImplementation` from a non-deployer reverts `OnlyDeployer` and leaves
  `draftsImplementation()` unchanged; the deployer's call moves it, appends to the history, and the next
  `createDraftsModule` deploys over the new implementation. `createDraftsModule` from a stranger still
  succeeds and still lands in `getDraftsModulesForSafe` — the forgery is asserted, not assumed.
- `initialize(address(0))` through `createDraftsModule` reverts `ZeroAddress` and records no proxy.
- Paging edges: `offset + limit == count` returns a full page (not clamped short); `limit =
  type(uint256).max` returns to the end instead of overflowing; `offset >= count` and `limit == 0` return
  empty arrays.
- Repeat append: a second and third append to one genesis leave `authorOf`, `count()` and the binding
  untouched while `versionCount` and `history` grow — including two appends of the identical CID.
