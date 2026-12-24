# The press, step by step

Each flow is followed from its input to its result: a page stored, a path removed, a root written to
the name, or a refusal. The gates sit where they run.

- [publish](../prototype/diagrams/press-publish.md) — one manuscript into one page, a slug change
  removing the old path, then the tree and root written to the name.
- [preview](../prototype/diagrams/press-preview.md) — one manuscript shown to one caller, a slug
  change removing the old path from the preview tree, nothing written.
- [gates to methods](press-gate-map.md) — every gate and the contract methods it reads, in order.

## What the runs share

Both read the manifest and the publication's module before they touch content, and both refuse
rather than degrade: a page that fails its provenance check leaves the site as it was, and a run
whose gate refuses writes nothing. Neither depends on the other having run: prep holds no key, and
update re-reads every page and every agreement before it writes.

Every gate asks an identity to prove itself. The host's `ProofVerifier` answers the Safe's
`isValidSignature` for an ERC-1271 proof and recovers the signer for an EOA proof, so a gate's first
step is always the same read: `isValidSignature(digest, signature)` on the Safe the proof names, or
a recovery over `authDigest()`.

| question | method | where the run asks it |
|---|---|---|
| may this identity publish here | `canPublish(address)` `src/shared/src/gates/index.ts:229`, `S2SPublicationModuleV0_2.sol`; publish render fallback `authorOf(genesis)` on the publication module | render `src/press/actions/src/render/main.ts:329`, `:380`; publish fallback `:389-396` (init fallback `:341-348`); update `mayPublish` `src/press/actions/src/update/main.ts:253-255`, called at `:583` |
| may this identity preview here | `canReview(genesis, who)`, `hasAgreement`, `hasOffer`, `authorOf`, `safe()` `src/shared/src/gates/index.ts:612-614`, `:632-633` | render `src/press/actions/src/render/main.ts:354-361`; item `src/press/actions/src/libs/decrypt.ts:109` |
| has this publication recorded this genesis | `isGenesis(genesis)` `S2SPublicationModuleV0_2.sol` | render preview admission `src/press/actions/src/render/main.ts:363-367`, through `hasPublicationRecord` |
| is this manuscript under an agreement | `hasAgreement(genesis)` `S2SPublicationModuleV0_2.sol` | render `src/press/actions/src/libs/decrypt.ts:70`; update `src/press/actions/src/update/verify.ts:446` |
| is this identity the drafts author | `authorOf(genesis)`, `blocksOf(genesis)` on the drafts log `src/shared/src/gates/index.ts:443`, `:456` | render `src/press/actions/src/render/main.ts:370` (preview `isCallerAuthor`) |
| which module speaks for this Safe | `getModulesPaginated(start, pageSize)`, then `supportsInterface` `src/shared/src/gates/modules.ts:62`, `:149` | `canPreview`, `isCallerAuthor` and `canAuthorVerdict`, through `authorVerdict` `src/shared/src/gates/index.ts:431` |
| did this identity sign | Safe `isValidSignature(digest, signature)`, or EOA recovery `src/shared/src/gates/index.ts:178`, `src/press/actions/src/libs/gates.ts:67-83` | every gate, through `ProofVerifier` |

The write side is the Safe's own transaction. `makeOffer(genesis, objectId, cid)` appends the
version, records its `objectId`, and strikes an agreement when the sender is the Safe or a
whitelisted author, or an offer otherwise;
`admit` turns an offer into an agreement, `reject` returns an agreement to an offer, and `retract`
ends one and is terminal. The first append sets `genesisAuthor` to the sender, and every later
append must come from that author (`S2SPublicationModuleV0_2.sol`). `retract` leaves `genesisAuthor`
in place, so the publication's recorded author still admits the author's own revoke re-render when
`canPublish` no longer does.
