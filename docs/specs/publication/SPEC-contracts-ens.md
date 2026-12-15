# SPEC-contracts-ens

> **Audited against live code:** 2026-12-14.
>
> Protocol-wide naming + resolution + site-root layer. Read **SPEC-00** first. Sibling:
> **[SPEC-publication](SPEC-publication.md)** (the publication, incl. its site tree —
> [storage](SPEC-publication-storage.md) is the caller that writes the root). Owns the read/write path for the
> published site pointer. Follows SPEC-00 §7.
>
> Invariants carried: INV-6 (contenthash codec + read path), INV-12 (PKP authorizedCaller),
> INV-4 (the NameWrapper ownership-walk discovery), and the cross-chain same-address requirement.

## Responsibility

Owns: subdomain issuance, ENS resolution, and the **site-root pointer** (`contenthash_wrapped`)
for *all* publications. Deployed **once** for the protocol (not per publication). Spans **L1**
(registry, resolver, records). High blast radius — controls naming and the root pointer for every
publication. Reusable as a standalone "neutral hosting" primitive.

## Interface to the publication layer (the coupling)

The actions read C3's address from `RECORDS_ADDRESS` in `src/press/actions/src/libs/records.ts` and
write on `RECORDS_CHAIN` (`L1`); the manifest's `ensRecords` field names the Base deployment, not the
address the write path uses. Reader-side tooling reads `getText` on the same mainnet contract
directly in the safe app (`src/publication/safe-app/src/lib/cid-view/context.ts`,
`components/s2s-app.ts`, `components/s2s-website-tree-tab.ts`); the shared `cid-view` layer is
transport-agnostic, and its own comments still describe an L2 (Base) read. The actions' PKP must be `authorizedCaller` on C3 (INV-12). Shared conventions:
`node = namehash(name)`, key `contenthash_wrapped` (INV-6).

## Cross-chain identity requirement

A publication's Safe is the ENS subnode owner on **L1** (via NameWrapper) **and** the module host
on **L2** — at the **same address**. Deterministic Safe deployment must hold across both chains, or
resolution (L1) and gating (L2) point at different Safes. Invariant of the deploy path (verify in
SPEC-protocol deploy/rocketh).

---

### C3 — `ENSSubdomainRecordsContract` (`ENSL2nRecords.sol`, mainnet)

The L1 store the published **site root** lives in: `textRecords[node]["contenthash_wrapped"]`.

| fn | who | note |
|---|---|---|
| `setText(node,key,value)` / `setAddress` / `batchSetRecords` | `onlyAuthorized` (authorizedCallers ∨ owner) | **the PKP writes the root here** |
| `authorizeCaller(addr,bool)` | owner ∨ `protocolAddress` | grants write rights; the L1 deploy script prints the call and no script in this tree makes it |
| `getText(node,key)` / `getAddress` / `getRecords` | view | C6 reads `getText` and `getAddress` in-block; the CCIP resolver path encodes `getText` only |

**INV-12:** the PKP eth address must be an `authorizedCaller` here, *in addition to* the Lit group
permission (INV-8). The grant is `authorizeCaller(pkp.ethAddress,true)`, and the L1 deploy script
prints it as a step for the Safe that owns `soul2soul.eth`
(`src/publication/ens-contracts/scripts/deploy-l1.ts`); no script in this tree makes the call.
Rotating the PKP requires repeating it.
Desync (group-permitted but not authorizedCaller) → publish `setText` reverts `"Not authorized"`.

### C4 — `ENSOpenSubdomainRegistry` (L1)

Owns wrapped `soul2soul.eth`. `registerSubdomain(label, owner)` is **free/permissionless** and makes
`owner` (the publication Safe) the subnode owner via `nameWrapper.setSubnodeOwner`. Labels: `a-z 0-9
-` (no leading/trailing `-`), ≤63 chars. Holds `parentDomainController` (controller Safe), which can
`reclaimParentDomain`. This is what `getProtocolControllerAndModules` walks: `ownerOf(soul2soul.eth)`
→ registry → `parentDomainController()` → controller Safe → its modules (INV-4 discovery).

### C5 — `ENSResolverWthCCIP` (`ENSResolverWithCCIP.sol`, L1) — the CCIP path

ENSIP-10 wildcard resolver. `resolve(name,data)` namehashes the DNS name, then reverts
`OffchainLookup(rpcUrls, encode(baseRecordsContract, getText(node, key)))` for every selector it
serves: `contenthash`, `addr`, `text` and `name`. `baseRecordsContract` is a Base deployment of the
records contract fixed at construction. The client calls the **`ccip_gateway`**, which `eth_call`s
`getText` on that Base contract and returns the value; the callback decodes it. The Base records
contract behind C5 receives no writes, so this path does not return a current record. **Wrapped
names use `_wrapped`-suffixed keys** — origin of the literal `contenthash_wrapped` (INV-6).

**Gotchas:** contract name misspelled `ENSResolverWthCCIP`. The text branch of `resolve` is
**stubbed**: it passes the hardcoded `"default"` key instead of the key in the call
(`ENSResolverWithCCIP.sol:136`). The direct `text(bytes32,string)` uses the caller's key. Contenthash,
name and addr resolve correctly.
Custom contenthash codec (no dag-pb byte) → only C5, C6 and the gateway resolve reliably; generic ENS
tooling may not.

### C6 — `ENSResolverDirect` (`ENSResolverDirect.sol`, L1) — the read path

The direct resolver the L1 deploy script deploys and prints the `setResolver` call for
(`src/publication/ens-contracts/scripts/deploy-l1.ts`).
It answers `resolve(bytes,bytes)` and the per-function selectors itself by calling `getText` on C3
in the same block: no `OffchainLookup`, no callback and no gateway. Records live on mainnet because
the name does: ENS resolves on the chain the name is on, and a record on another chain reaches a
resolver only through a proof the resolver verifies or a relay it trusts. Keys follow the same
`_wrapped` convention, so `contenthash_wrapped` resolves the same way through C6 and C5. A client
needs no EIP-3668 support.

---

## INV-6 full span (write ↔ read)

`updateEvm` `toHexString(cid)` → `evmWrite setText(node,"contenthash_wrapped")` on **C3** with the
**PKP** (needs INV-8 group **and** INV-12 authorizedCaller) → read: client → **C6** `resolve` →
`getText` on **C3** in the same block → `contenthashToIPFS` decode → IPFS fetch. The C5 + `ccip_gateway`
pair reads the same node from the Base records contract behind C5, which receives no writes, so it
returns a record that does not change and is not a current-record read path. `node = namehash(publication)`. Codec custom &
unversioned (SPEC-00 Q3 / SPEC-protocol-actions).

## Invariants this component preserves

INV-6 (C3 store + C6/C5 read path + custom codec), INV-12 (PKP authorizedCaller on C3), INV-4 (the
NameWrapper ownership walk), cross-chain same-address.

## Local gotchas / gaps

- C5 contract-name typo; C5 `resolve` text stub.
- Custom contenthash codec resolvable only by C5, C6 and `ccip_gateway` (INV-6).
- INV-12 desync (PKP rotated but not re-`authorizeCaller`’d) → publish-time `setText` revert.
- `ccip_gateway` lives at `src/reader/gateway` (Docker service).
  `src/press/scripts/ens/deploy_ccip_gateway.sh` copies a `ccip_gateway/` directory that is not in
  the tree. It is the off-chain half of the CCIP path: it decodes and forwards, checks nothing, and
  is the only off-chain trusted component in that path. C6 does not use it.

## Safe-to-change vs do-not-touch

- 🟢 fix C5 typo; add resolver record types; gateway perf/caching; add authorized callers via owner.
- 🔴 change the `contenthash_wrapped` key or `_wrapped` suffix convention (INV-6); change the codec
  without updating both `toHexString` and `contenthashToIPFS` and the gateway; loosen
  `onlyAuthorized`; alter Safe-address determinism across chains.

## Test seams

- **C3 (Foundry/Hardhat):** `onlyAuthorized` enforcement; `getText`/`setText` round-trip;
  `authorizeCaller` by owner/protocol only.
- **INV-6 cross-layer (fork):** `toHexString` write → `getText` → `contenthashToIPFS` == original
  CIDv0; resolve through C6 (and through C5 + a local gateway) returns the same bytes.
- **INV-12 (fork):** deauthorize the PKP on C3 → `updateEvm` `setText` reverts; prove it is
  *independent* of the Lit group (group-permitted yet unauthorized still fails).
- **INV-4:** deploy registry + controller Safe; assert the ownership walk resolves modules.
