# SPEC-publication-agreements — offers, agreements, and the version log

> **Parent:** [SPEC-publication](SPEC-publication.md) — the publication front door.
> **Sibling:** [SPEC-publication-account](SPEC-publication-account.md) — the Safe and modules that host
> this state machine. **Sibling (read gate):** [SPEC-publication-review](SPEC-publication-review.md) —
> what a holder may decrypt, which is a different question from what is an agreement.
>
> **Type:** component spec. It owns the *state machine*: what an agreement is, how one is made, what
> admitting, rejecting and ending do, and what the version log means. Contract semantics only — the
> operator workflow that drives them is in [the admin app](SPEC-publication-admin-app.md).
>
> **Audited against live code:** 2026-12-18 (`S2SPublicationModuleV0_2.sol`).
>
> **Folded from:** `SPEC-contracts-publication` — the C1 write/read API, the permissions matrix, and the
> V1→current migration table.

---

## Responsibility

`S2SPublicationModuleV0_2` holds, per publication:

- **the version log** — `versions[genesis]` append-only, `versionObjectIds` recording each version's `objectId`, `latestIndex[genesis]`, `genesisAuthor[genesis]`;
- **the agreement set** — works this publication has agreed to publish;
- **the offer set** — works offered and not yet decided;
- **the whitelists** — authored in `authoring` terms on the account side
  ([whitelist mechanics](#whitelists) here, because they decide what `makeOffer` does).

It does not hold content, the site root, the config, or the name. Content is addressed by CID; the root
is in the ENS layer; config and name are records on the sibling module.

## The three identifiers

| | what it is | who computes it |
|---|---|---|
| `genesis` (`bytes32`) | the document's permanent identity — the EIP-712 digest of the first version's public part | the authoring host, before any upload |
| `cid` (`string`) | *this version's* bytes | the upload |
| `objectId` | *this version's* digest, carried in the item, recorded at append and read by the press; it equals `genesis` on the first version that established the genesis | the host |

Chain-side identifiers are `bytes32`. Off-chain code passes string refs and converts with
`toBytes32Id(ref)` in `shared`: keccak256 of anything that is not already `0x` + 64 hex, passthrough
otherwise. **`genesis` is stable across revisions; `cid` is not.** Everything a publication decides is
decided about a `genesis`; everything it renders is read from the `cid` at `latestIndex`.

## The state machine

### `makeOffer(bytes32 genesis, bytes32 objectId, string cid)` — the append, and the decision

One function does two things in a fixed order:

```solidity
function makeOffer(bytes32 genesis, bytes32 objectId, string calldata cid) external returns (bool agreed) {
    if (_ended[genesis]) revert Ended();
    if (objectId == 0) revert ZeroObjectId();
    _append(genesis, objectId, cid, msg.sender);                         // 1. log the version and its objectId

    if (msg.sender == safe || authorSet[msg.sender]) {                    // 2a. entitled → agreement
        if (_isOffer[genesis]) _removeOffer(genesis);
        if (!_isAgreement[genesis]) { _addAgreement(genesis); emit AgreementStruck(...); }
        return true;
    }
    if (_isAgreement[genesis]) {                                          // 2b. a revision suspends
        _removeAgreement(genesis);
        if (!_isOffer[genesis]) _addOffer(genesis);
        emit AgreementSuspended(genesis, genesisAuthor[genesis]);
    } else if (!_isOffer[genesis]) {                                      // 2c. first offer
        _addOffer(genesis); emit OfferMade(genesis, genesisAuthor[genesis]);
    }
    return false;
}
```

`_append`'s gate is **not** `canPublish`:

- **first version of a genesis** — ungated. Any address may create a genesis in its own name, and
  `_append` writes `genesisAuthor = author` from `msg.sender`.
- **later versions** — requires `author == genesisAuthor`; else `NotGenesisAuthor()`. There is no
  exemption for the Safe.
- `genesis == 0` → `ZeroHash()`; `objectId == 0` → `ZeroObjectId()`; empty cid → `EmptyCid()`.

Every append records the item's `objectId` beside its CID and timestamp. `getLatestObjectId(genesis)` returns only the latest version's recorded id; there is no per-index getter. The press anchors the latest entry it reads by comparing the fetched item's `objectId` with that id. The old first-version genesis anchor is removed: it required a genesis's first append to carry the genesis as its `objectId`, which wrongly refused a note created in one publication and later offered to another. An entry written before V0_2, or on a module that has not upgraded, has no recorded `objectId`; the press skips the comparison for it and renders it unanchored until its next append.

**Consequence, and it is the one most often got wrong: a developer's new work becomes an offer.** A
developer's first version is appended because the first write to a genesis is ungated; `_append` never
consults `canPublish`. Entitlement is the second question, and it is `safe ∨ whitelisted_authors` —
developers are not in that list. So a dev's first version is an `OfferMade`, and it needs the Safe to
accept it. The same holds for anyone the Safe has not put on the
author list. (The V1-era spec claimed the offer path was "only reachable through the publication";
that is false in the code. See [corrections](#corrections-to-the-folded-spec).)

**A revision by an untrusted author suspends a live agreement.** Only the genesis author may append a
later version, and entitlement is re-evaluated per call. A whitelisted author's revision keeps the
agreement, and so does the Safe's when the Safe is the genesis author; a revision by a genesis author
who is not whitelisted removes the
genesis from the agreement set, re-adds it to the offers and emits `AgreementSuspended`, because the
newest version is not the one the publication admitted. The agreement returns when the Safe
admits it again. Removing an author from the whitelist does not touch an existing agreement; it changes
what that author's next write does.

### `admit(bytes32 genesis)` — `onlySafe`

```solidity
if (_ended[genesis]) revert Ended();
require(_isOffer[genesis], "no offer");
_removeOffer(genesis);
if (!_isAgreement[genesis]) _addAgreement(genesis);
emit OfferAccepted(genesis, genesisAuthor[genesis]);
```

Offer → agreement. One-sided: there is no author-side equivalent, which is the point — admission is the
publication's act alone.

### Two verbs remove an agreement; only `retract` sets the ended state

The Safe's half is `reject`:

```solidity
function reject(bytes32 genesis) external onlySafe {
    require(_isAgreement[genesis] || _isOffer[genesis], "not an agreement or offer");
    if (_isAgreement[genesis]) {
        _removeAgreement(genesis);
        if (!_isOffer[genesis]) _addOffer(genesis);                                  // demote
        emit Rejected(genesis, genesisAuthor[genesis], true);
    } else {
        _removeOffer(genesis);                                                       // decline
        emit Rejected(genesis, genesisAuthor[genesis], false);
    }
}
```

`reject` removes the genesis from the agreement set and puts it back in the offers, so `hasAgreement`
answers false at once; it does not set `_ended`, and the Safe can admit the work again under the same
genesis. The author's verb is `retract`, and it is terminal on an agreement:

```solidity
function retract(bytes32 genesis) external {
    if (msg.sender != genesisAuthor[genesis]) revert NotAuthorized();
    require(_isAgreement[genesis] || _isOffer[genesis], "not an agreement or offer");

    if (_isAgreement[genesis]) {
        _ended[genesis] = true;                 // nothing re-opens it
        versions[genesis][latestIndex[genesis]].tombstone = true;
        _removeAgreement(genesis);
    } else {
        _removeOffer(genesis);
    }
    emit Retracted(genesis, msg.sender);
}
```

On a bare offer `retract` removes the offer and writes no flag, so that genesis can be offered again.
On an agreement it is terminal: `_ended` stays true and `makeOffer`/`admit` revert `Ended()`.

| verb | caller | on an agreement | on an offer | afterwards |
|---|---|---|---|---|
| `reject` | `safe` only | **demoted**: leaves the agreement set, re-enters offers (`hasAgreement` flips false) | declined | admit is possible again |
| `retract` | `genesisAuthor` only | removed from agreements, latest version tombstoned | removed | on an agreement the genesis **ended**: `makeOffer` and `admit` revert `Ended()`; a withdrawn offer is not ended and can be re-offered |

**Nothing is ever deleted from the version log.** A rejected work keeps its versions, its CIDs, and its
`genesisAuthor`. Rejection is a statement about the sets, not about history — a publication that rejects
and re-admits returns to the same log position.

The Safe's demote-instead-of-delete is a design statement: a publication can stop publishing something
and cannot erase it. That is why the admin app's "Revoke" leaves the page live until a render removes
it, and why the author's own `retract` is the only path that takes a work out entirely — and, on an
agreement, the only one that ends the genesis, so a re-offer under the same genesis is not possible.

## The sets are enumerable, unordered, and swap-popped

| | representation |
|---|---|
| membership | `mapping(bytes32 => bool) _isAgreement / _isOffer` — one slot, the read the gate uses |
| list | `bytes32[] agreementList / offerList` |
| position | `mapping(bytes32 => uint256) agreementPos / offerPos` — zero-based index into the list, written before the push and used as a direct index on removal, so `0` is both the first slot and the default for a genesis never added; membership is decided by `_isAgreement` / `_isOffer`, never by the position |
| removal | swap-with-last, pop, fix the moved element's position |

The published set is the agreement set, and the gate's read is `hasAgreement`. The contract has no
`deal` name.

`getAgreements(offset, limit)` / `getOffers(offset, limit)` return `Entry[]` assembled on read:

```solidity
struct Entry { bytes32 genesis; address author; string cid; uint256 timestamp; }
```

**`Entry` is not stored anywhere.** There is no `entries[]`. Each entry is built from
`versions[genesis][latestIndex[genesis]]` plus `genesisAuthor[genesis]`. Two consequences: (a) an
`Entry`'s `cid` is the *latest* version's, never a historical one; (b) pagination pages the **sets**,
not a log, and because removal swaps the last element into the hole there is **no ordering guarantee**
across pages — a render that pages while a retraction lands can double-count or miss an entry. Readers
that need a stable list should snapshot and diff (the app's tree tab does exactly this).

Historical versions are reachable per genesis: `getVersion(genesis, i)`, `getVersionCount(genesis)`,
`getLatest(genesis)`, `isGenesis(genesis)`, `authorOf(genesis)`. `getLatestObjectId(genesis)` answers
only the latest version's recorded id; there is no per-index getter. The objectId record is per
version; old versions have none.

## `tombstone` marks the withdrawn version

`Version { string cid; uint256 timestamp; bool tombstone; }` — `tombstone` is written `false` on every
append and `true` only by `retract`, on the latest version of an agreement's genesis. `getVersion`
returns it, so a reader can see it, and no reader acts on it. The press gate reads `hasAgreement`;
`hasEnded(genesis)` is a separate read that no gate consumes.
Its meaning is "this version was withdrawn when the agreement ended"; `hasEnded` is what
distinguishes an ended agreement from a work the publication never admitted.

## Whitelists

Two lists, both `onlySafe` to modify, both capped, both enumerable:

| | cap | constant | grants |
|---|---|---|---|
| authors | 100 | `MAX_WHITELISTED_AUTHORS` | `canPublish`, and `makeOffer` → immediate agreement |
| developers | 20 | `MAX_WHITELISTED_DEVS` | `canPublish` only — a dev's work is an **offer** |

- `whitelistAuthor` / `removeWhitelistedAuthor`, `whitelistDev` / `removeWhitelistedDev`.
- Removal is **silent**: absent address → no revert, no event, swap-pop no-op. A caller cannot tell
  "removed" from "was not there".
- The cap is checked **before** the duplicate check, so re-adding someone who is already present while
  the list is full reverts on the cap.
- Removal does **not** revoke agreements, retract offers, or affect the version log. It withdraws the
  privilege, not the history.
- `canPublish(addr)` = `addr == safe ∨ whitelisted dev ∨ whitelisted author`. It is an **address**
  check, so a Safe *owner* EOA does not pass. The reviewer list is separate and grants no publish
  right: `setReviewer` (cap 20, `onlySafe`) is read by the module's `canRead` and `canReview`, never
  by `canPublish`.

## Corrections to the folded spec

Three claims in `SPEC-contracts-publication` did not survive this audit:

| claim | code |
|---|---|
| `retract` is `safe ∨ genesisAuthor` "withdraws fully" for the author **and** the safe demotes | the Safe cannot fully withdraw: `reject` demotes or declines and is reversible, and only the `genesisAuthor` can `retract`, which is terminal on an agreement |
| "a whitelisted author's first version is still a deal, so the offer path is only reachable through the publication" | **wrong**: a whitelisted **developer** passes `canPublish` and their genesis becomes an offer |
| `NAME() == "S2S Publication Module V2"` with V1 accepted "for backwards-compatible discovery" | the current module answers the plain `S2S Publication Module`; `isPublicationModuleName` accepts the plain name and a ` V<n>` suffix for a scan, and the app binds the surface by kind, not by the string — see [the account child](SPEC-publication-account.md#what-is-hung-on-the-safe) |

## V1 → the current surface (kept for readers of older material)

| V1 (deprecated) | current | note |
|---|---|---|
| `grantLicense(pub, content_id)` | `makeOffer(genesis, objectId, cid)` | the only append; an entitled caller lands an agreement, anyone else an offer |
| `acceptLicense(content_id)` | `admit(genesis)` | `onlySafe`; the V2 build spelled it `acceptOffer`, this build has no alias |
| `revokeLicense(content_id)` | `reject(genesis)` / `retract(genesis)` | the Safe's half is `reject` (reversible, demotes an agreement to an offer); the author's is `retract` (terminal on an agreement) |
| `isLicensed(string)` | `hasAgreement(bytes32)` | the read the gate uses |
| `isLicensedBulk(string[])` | — | replaced by `getAgreements(offset, limit)` |
| `getAllContentIds()` | `getAgreements(offset, limit)` | `Entry[]`, not id arrays |
| `getLicenseAuthor(string)` | `authorOf(bytes32)` / `Entry.author` | |
| `hasPendingLicense(string)` | `hasOffer(bytes32)` | |
| `getPendingLicense(string)` | `getOffers(offset, limit)` | `Entry[]` |
| `append(genesis, objectId, cid)` | `makeOffer(genesis, objectId, cid)` | `objectId` dropped in V0_1 and recorded per version again in V0_2 |
| `NAME() == "S2S Publication Module"` | the same plain string | discovery strings: `isPublicationModuleName` accepts the plain name and a ` V<n>` suffix (`src/shared/src/protocol/module-name.ts`) |

## Invariants

- **INV-3** — the storage layout above is the contract; `Entry` is a return type, never storage.
- **INV-10** — see the matrix below; anything not listed reverts.
- **`genesisAuthor` is written once and never changes.** The first writer owns the document forever,
  including the right to withdraw it. Transfers do not exist.
- **The objectId record is per version.** V0_2 records each appended version's `objectId`;
  `getLatestObjectId` reads the latest version only, and the press checks the latest entry it reads
  against it when present. Entries from V0_1 or earlier have no record and are read unanchored.
- **An agreement is a bool, not a record.** `hasAgreement` is one slot read; the human-readable history is the log.
- **`onlySafe`** is `msg.sender == safe`, and `safe` is a storage address, not an immutable — an upgrade
  that never touches it leaves it fixed.

## Permissions matrix

| target | `onlySafe` | also allowed |
|---|---|---|
| whitelist add/remove | ✓ | — |
| `admit` | ✓ | — |
| `upgradeToAndCall` | ✓ (`msg.sender` is the safe) | an implementation the protocol safe has set on the factory, and no other — see [the account child](SPEC-publication-account.md#upgradeability) |
| `makeOffer(genesis, objectId, cid)` | ✓ (as entitled) | any address for a genesis's first version; `genesisAuthor` for later versions |
| `reject` | ✓ (demote an agreement, or decline an offer — reversible) | — |
| `retract` | ✗ (`NotAuthorized()`) | `genesisAuthor` only (withdraws an offer, or ends an agreement) |
| records writes | ✓ | — |

## Safe-to-change vs do-not-touch

- 🟢 add read helpers; add events (e.g. a real decline event); add a decision record keyed by genesis;
  make `tombstone` mean something; add pagination bounds.
- 🔴 change `_append`'s gate (it is the whole authoring contract); make `admit` author-callable;
  let the Safe delete log entries; reorder storage; remove the swap-pop unless every reader is fixed
  first (the tree tab depends on snapshot diffing *because* of it).

## Test seams

- Truth table for `makeOffer`: {safe, author, dev, stranger} × {new genesis, existing genesis, existing
  agreement, existing offer} — 16 cases, of which the dev/offer and untrusted-revision rows are the ones
  that regress.
- `reject` matrix: safe on an agreement (demote, `hasAgreement` false, `_ended` false), safe on an
  offer (decline), author and stranger revert.
- `retract` matrix: author on an agreement (ends, tombstones), author on an offer (withdraws, no
  flag, re-offerable), safe and stranger revert `NotAuthorized()`.
- Caps: add 100 authors then re-add an existing one at cap → reverts.
- Silent removal: `removeWhitelistedAuthor(absent)` → no revert, no event, list unchanged.
- Pagination with a concurrent retraction — the unordered-set hazard, asserted deliberately.
