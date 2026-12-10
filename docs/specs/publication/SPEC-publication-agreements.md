# SPEC-publication-agreements — offers, deals, and the version log

> **Parent:** [SPEC-publication](SPEC-publication.md) — the publication front door.
> **Sibling:** [SPEC-publication-account](SPEC-publication-account.md) — the Safe and modules that host
> this state machine. **Sibling (read gate):** [SPEC-publication-review](SPEC-publication-review.md) —
> what a holder may decrypt, which is a different question from what is a deal.
>
> **Type:** component spec. It owns the _state machine_: what an agreement is, how one is made, what
> admitting, rejecting and ending do, and what the version log means. Contract semantics only — the
> operator workflow that drives them is in [the admin app](SPEC-publication-admin-app.md).
>
> **Audited against live code:** 2026-11-09 (`S2SPublicationModuleV3.sol`; the V2 pair it replaced is
> `S2SPublicationModuleV2.sol` at `85e9671`, still what a V2 publication runs).
>
> **Folded from:** `SPEC-contracts-publication` — the C1 write/read API, the permissions matrix, and the
> V1→V2 migration table.

---

## Responsibility

`S2SPublicationModuleV2` holds, per publication:

- **the version log** — `versions[genesis]` append-only, `latestIndex[genesis]`, `genesisAuthor[genesis]`;
- **the deal set** — works this publication has agreed to publish;
- **the offer set** — works offered and not yet decided;
- **the whitelists** — authored in `authoring` terms on the account side
  ([whitelist mechanics](#whitelists) here, because they decide what `makeOffer` does).

It does not hold content, the site root, the config, or the name. Content is addressed by CID; the root
is in the ENS layer; config and name are records on the sibling module.

## The three identifiers

|                       | what it is                                                                       | who computes it                       |
| --------------------- | -------------------------------------------------------------------------------- | ------------------------------------- |
| `genesis` (`bytes32`) | the document's permanent identity — EIP-712 digest of the signed public envelope | the authoring host, before any upload |
| `cid` (`string`)      | _this version's_ bytes                                                           | the upload                            |
| `objectId`            | the same digest, carried in the item for verification                            | the host                              |

Chain-side identifiers are `bytes32`. Off-chain code passes string refs and converts with
`toBytes32Id(ref)` in `shared`: keccak256 of anything that is not already `0x` + 64 hex, passthrough
otherwise. **`genesis` is stable across revisions; `cid` is not.** Everything a publication decides is
decided about a `genesis`; everything it renders is read from the `cid` at `latestIndex`.

## The state machine

### `makeOffer(bytes32 genesis, string cid)` — the only author-write

One function does two things in a fixed order:

```solidity
function makeOffer(bytes32 genesis, string calldata cid) external returns (bool agreed) {
    if (_ended[genesis]) revert Ended();
    _append(genesis, cid, msg.sender);                                   // 1. log the version

    if (msg.sender == safe || authorSet[msg.sender]) {
        if (_isOffer[genesis]) _removeOffer(genesis);                     // 2a. entitled → agreement
        if (!_isAgreement[genesis]) {
            _addAgreement(genesis);
            emit AgreementStruck(genesis, genesisAuthor[genesis]);
        }
        return true;
    }

    // Non-whitelisted author: an existing agreement does not survive the write.
    if (_isAgreement[genesis]) {
        _removeAgreement(genesis);
        if (!_isOffer[genesis]) _addOffer(genesis);
        emit AgreementSuspended(genesis, genesisAuthor[genesis]);
    } else if (!_isOffer[genesis]) {
        _addOffer(genesis);
        emit OfferMade(genesis, genesisAuthor[genesis]);
    }
    return false;
}
```

`_append`'s gate is **not** `canPublish`:

- **first version of a genesis** — ungated. Any address may append it, and that address becomes
  `genesisAuthor`. This is deliberate: an author on none of the lists must be able to leave a pending
  offer rather than revert. `canPublish` is not consulted here.
- **later versions** — requires `author == genesisAuthor`; else `NotGenesisAuthor()`. There is no
  `safe` exemption in the current module (V2 had one).
- `genesis == 0` → `ZeroHash()`; empty cid → `EmptyCid()`.

**Consequence, and it is the one most often got wrong: every non-author's first version is an offer.**
The placement step entitles only the `safe` and whitelisted authors; every other caller's version,
including a developer's, becomes an `OfferMade` and needs the Safe to `admit` it. A developer is the
example of a `canPublish` address whose work is still an offer. (The V1-era spec claimed the offer path
was "only reachable through the publication Safe"; that is false in the code. See
[corrections](#corrections-to-the-folded-spec).)

**A revision is placed again by the same rule, and a de-listed author's revision suspends the
agreement.** A whitelisted author's next version lands in the agreement set at once. A whitelisted
author whose listing is later removed keeps the agreement only until their next write: that write takes
the genesis out of the agreement set, adds it to the offers, and emits `AgreementSuspended` for the
genesis author. The site, which renders agreements, stops showing the work until the Safe `admit`s the
new version. An agreement ends when the author `retract`s it, terminally, or when the Safe `reject`s
it, reversibly; removing a whitelist entry alone does not withdraw the agreement, but it makes the next
revision suspend it.

**Known divergence from the paper.** The paper says an untrusted author's revision waits for review
and the last approved version stays on the site in the meantime. The module does not keep it live: the
de-listed branch above removes the agreement and emits `AgreementSuspended`, so the genesis leaves the
rendered set until admission. This build does not implement the paper's last-approved-version
guarantee; the contract is unchanged.

### `admit(bytes32 genesis)` — `onlySafe`

```solidity
function admit(bytes32 genesis) public onlySafe {
    if (_ended[genesis]) revert Ended();
    require(_isOffer[genesis], "no offer");
    _removeOffer(genesis);
    if (!_isAgreement[genesis]) _addAgreement(genesis);
    emit OfferAccepted(genesis, genesisAuthor[genesis]);
}
```

Offer → agreement. One-sided: there is no author-side equivalent, which is the point — admission is the
publication's act alone. `acceptOffer(bytes32 genesis)` is kept as a deprecated alias of the same write:
a V2 module implements only that name, so a caller of a V2 publication still sends it.

### Ending has two verbs, and only one is reversible

V2 had a single `retract` that branched on `msg.sender`. V3 splits it. The Safe's half is `reject`:

```solidity
function reject(bytes32 genesis) external onlySafe {
    require(_isAgreement[genesis] || _isOffer[genesis], "not an agreement or offer");
    if (_isAgreement[genesis]) {
        _removeAgreement(genesis);
        if (!_isOffer[genesis]) _addOffer(genesis);
        emit Rejected(genesis, genesisAuthor[genesis], true);
    } else {
        _removeOffer(genesis);
        emit Rejected(genesis, genesisAuthor[genesis], false);
    }
}
```

The author's half is `retract`. It is terminal on an agreement; on a pending offer it is only a
withdrawal:

```solidity
function retract(bytes32 genesis) external {
    if (msg.sender != genesisAuthor[genesis]) revert NotAuthorized();
    require(_isAgreement[genesis] || _isOffer[genesis], "not an agreement or offer");

    if (_isAgreement[genesis]) {
        _ended[genesis] = true;
        versions[genesis][latestIndex[genesis]].tombstone = true;
        _removeAgreement(genesis);
    } else {
        _removeOffer(genesis);
    }
    emit Retracted(genesis, msg.sender);
}
```

| verb      | caller               | on an agreement                                                                    | on an offer    | afterwards                                                                             |
| --------- | -------------------- | ---------------------------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------- |
| `reject`  | `safe` only          | **ends it reversibly**: leaves agreements, re-enters offers (`hasAgreement` false) | declined       | admit is possible again                                                                |
| `retract` | `genesisAuthor` only | **ends the genesis**: leaves agreements, latest version tombstoned                 | withdrawn only | agreement: `makeOffer` and `admit` revert `Ended()`; offer: the author may offer again |

**Nothing is ever deleted from the version log.** A rejected work keeps its versions, its CIDs, and its
`genesisAuthor`, and its latest version is not tombstoned; only `retract` tombstones it. Rejection is a
statement about the sets, not about history — a publication that rejects and re-admits returns to the
same log position.

The Safe's demote-instead-of-delete is a design statement: a publication can stop publishing something
and cannot erase it. That is why the admin app's "Revoke" leaves the page live until a render removes
it, and why the author's own `retract` is the only path that ends the genesis — by taking the work out
entirely and tombstoning the latest version — so the same genesis cannot be offered again.

## The sets are enumerable, unordered, and swap-popped

|            | representation                                                                                                                                                                                                                                                                                              |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| membership | `mapping(bytes32 => bool) _isAgreement / _isOffer` — one slot, the read the gate uses                                                                                                                                                                                                                       |
| list       | `bytes32[] agreementList / offerList`                                                                                                                                                                                                                                                                       |
| position   | `mapping(bytes32 => uint256) agreementPos / offerPos` — zero-based index into the list, written before the push and used as a direct index on removal, so `0` is both the first slot and the default for a genesis never added; membership is decided by `_isAgreement` / `_isOffer`, never by the position |
| removal    | swap-with-last, pop, fix the moved element's position                                                                                                                                                                                                                                                       |

The contract renamed the published set from deals to agreements; prose on this page written before
the rename (and the migration table below) still says _deal_ for the same set.

`getAgreements(offset, limit)` / `getOffers(offset, limit)` return `Entry[]` assembled on read:

```solidity
struct Entry { bytes32 genesis; address author; string cid; uint256 timestamp; }
```

**`Entry` is not stored anywhere.** There is no `entries[]`. Each entry is built from
`versions[genesis][latestIndex[genesis]]` plus `genesisAuthor[genesis]`. Two consequences: (a) an
`Entry`'s `cid` is the _latest_ version's, never a historical one; (b) pagination pages the **sets**,
not a log, and because removal swaps the last element into the hole there is **no ordering guarantee**
across pages — a render that pages while a retraction lands can double-count or miss an entry. Readers
that need a stable list should snapshot and diff (the app's tree tab does exactly this).

Historical versions are reachable per genesis: `getVersion(genesis, i)`, `getVersionCount(genesis)`,
`getLatest(genesis)`, `isGenesis(genesis)`, `authorOf(genesis)`.

## `tombstone` marks a retracted latest version

`Version { string cid; uint256 timestamp; bool tombstone; }` — `tombstone` is written `false` on every
append, and `retract` sets it `true` on the latest version of the genesis it ends. It is the difference
between a version the author walked away from and one the publication merely declined. Three consumers
in `shared/src/cid-view` and the action's ABI binding carry the field.

## Whitelists

Two lists, both `onlySafe` to modify, both capped, both enumerable:

|            | cap | constant                  | grants                                           |
| ---------- | --- | ------------------------- | ------------------------------------------------ |
| authors    | 100 | `MAX_WHITELISTED_AUTHORS` | `canPublish`, and `makeOffer` → immediate deal   |
| developers | 20  | `MAX_WHITELISTED_DEVS`    | `canPublish` only — a dev's work is an **offer** |

- `whitelistAuthor` / `removeWhitelistedAuthor`, `whitelistDev` / `removeWhitelistedDev`.
- Removal is **silent**: absent address → no revert, no event, swap-pop no-op. A caller cannot tell
  "removed" from "was not there".
- The cap is checked **before** the duplicate check, so re-adding someone who is already present while
  the list is full reverts on the cap.
- Removal does **not** revoke deals, retract offers, or affect the version log. It withdraws the
  privilege, not the history.
- `canPublish(addr)` = `addr == safe ∨ whitelisted dev ∨ whitelisted author`. It is an **address**
  check, so a Safe _owner_ EOA does not pass. The reviewer list is separate and grants no publish
  right: `setReviewer` (cap 20, `onlySafe`) is read by the module's `canRead` and `canReview`, never
  by `canPublish`.

## Corrections to the folded spec

Three claims in `SPEC-contracts-publication` did not survive this audit:

| claim                                                                                                                    | code                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `retract` is `safe ∨ genesisAuthor` "withdraws fully" for the author **and** the safe demotes                            | V2: correct in substance, but the spec listed `retract` under a row implying the Safe could also fully withdraw — it cannot, the Safe only demotes/rejects. V3: two verbs, `reject` (Safe, reversible) and `retract` (genesis author, terminal) |
| "a whitelisted author's first version is still a deal, so the offer path is only reachable through the publication Safe" | **wrong**: the first version is ungated, so any address can create a genesis, and every caller except the Safe and a whitelisted author leaves an offer (a developer is one example)                                                            |
| `NAME() == "S2S Publication Module V2"` with V1 accepted "for backwards-compatible discovery"                            | true of every site now: one predicate accepts any version, and the app binds the surface the version it found implements — see [the account child](SPEC-publication-account.md#what-is-hung-on-the-safe)                                        |

## V1 → V2 migration (kept for readers of older material)

| V1 (deprecated)                      | V2 (current)                         | note                                                                                                         |
| ------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `grantLicense(pub, content_id)`      | `makeOffer(genesis, cid)`            | single author write; entitled caller → deal, else offer                                                      |
| `acceptLicense(content_id)`          | `acceptOffer(genesis)`               | `onlySafe`                                                                                                   |
| `revokeLicense(content_id)`          | `retract(genesis)`                   | V2: asymmetric by caller. V3: the Safe's half is `reject` (reversible), the author's is `retract` (terminal) |
| `isLicensed(string)`                 | `hasAgreement(bytes32)`              | the read the gate uses                                                                                       |
| `isLicensedBulk(string[])`           | —                                    | replaced by `getAgreements(offset, limit)`                                                                   |
| `getAllContentIds()`                 | `getAgreements(offset, limit)`       | `Entry[]`, not id arrays                                                                                     |
| `getLicenseAuthor(string)`           | `authorOf(bytes32)` / `Entry.author` |                                                                                                              |
| `hasPendingLicense(string)`          | `hasOffer(bytes32)`                  |                                                                                                              |
| `getPendingLicense(string)`          | `getOffers(offset, limit)`           | `Entry[]`                                                                                                    |
| `append(genesis, objectId, cid)`     | `makeOffer(genesis, cid)`            | `objectId` dropped                                                                                           |
| `NAME() == "S2S Publication Module"` | `... V2`                             | discovery strings                                                                                            |

## Invariants

- **INV-3** — the storage layout above is the contract; `Entry` is a return type, never storage.
- **INV-10** — see the matrix below; anything not listed reverts.
- **`genesisAuthor` is written once and never changes.** The first writer owns the document forever,
  including the right to withdraw it. Transfers do not exist.
- **A deal is a bool, not a record.** `hasAgreement` is one slot read; the human-readable history is the log.
- **`onlySafe`** is `msg.sender == safe`, and `safe` is a storage address, not an immutable — an upgrade
  that never touches it leaves it fixed.

## Permissions matrix

| target                        | `onlySafe`                                          | also allowed                                                                                                                                   |
| ----------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| whitelist add/remove          | ✓                                                   | —                                                                                                                                              |
| `admit` (`acceptOffer` alias) | ✓                                                   | —                                                                                                                                              |
| `upgradeToAndCall`            | ✓ (`msg.sender` is the safe)                        | an implementation the protocol safe has set on the factory, and no other — see [the account child](SPEC-publication-account.md#upgradeability) |
| `makeOffer`                   | ✓ (lands as an agreement)                           | any address for a genesis's first version (an offer unless the caller is the Safe or a whitelisted author); `genesisAuthor` for later versions |
| `reject`                      | ✓ (demote a deal, or decline an offer — reversible) | —                                                                                                                                              |
| `retract`                     | ✗ (`NotAuthorized()`)                               | `genesisAuthor` only (withdrawal, terminal)                                                                                                    |
| records writes                | ✓                                                   | —                                                                                                                                              |

## Safe-to-change vs do-not-touch

- 🟢 add read helpers; add events (e.g. a real decline event); add a decision record keyed by genesis;
  make `tombstone` mean something; add pagination bounds.
- 🔴 change `_append`'s gate (it is the whole authoring contract); make `admit` author-callable;
  let the Safe delete log entries; reorder storage; remove the swap-pop unless every reader is fixed
  first (the tree tab depends on snapshot diffing _because_ of it).

## Test seams

- Truth table for `makeOffer`: {safe, author, dev, stranger} × {new genesis, existing genesis, existing
  deal, existing offer} — 16 cases, of which the dev/offer and edit-a-live-deal rows are the ones that
  regress.
- `retract` matrix: author on deal+offer, safe on deal (demote), safe on offer (reject), stranger.
- Caps: add 100 authors then re-add an existing one at cap → reverts.
- Silent removal: `removeWhitelistedAuthor(absent)` → no revert, no event, list unchanged.
- Pagination with a concurrent retraction — the unordered-set hazard, asserted deliberately.
