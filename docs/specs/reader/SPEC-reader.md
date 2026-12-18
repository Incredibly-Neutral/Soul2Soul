# READER — checking a page without trusting who serves it

Read against: `~/code/polyphony/whitepaper/reader.md` (2026-10-29).

Branch: [publication/SPEC-contracts-ens](../publication/SPEC-contracts-ens.md) — the name layer: the L1 records contract, the direct resolver, and the CCIP-Read resolver.

A reader follows a chain of authorisation from a publication's name to the page in front of them.
The name's record holds the content address of the site's root; the root addresses every page; the
page carries a colophon signed by the press that points at the manuscript, whose author is the
publication module's chain record, and at the agreement on the ledger. Each link vouches for the next, and the
first link is what makes the last one current.

The domain's four requirements are therefore not features the implementation provides but checks it
must leave open. Nothing here needs a server: all four read the ledger and the page.

Note: this chapter's name in the paper is Verification, and its subject is the reader. The domain is
READER, and the protocol text mirrors the paper under `verification.md`.

## READER-1 — see every change to the name's record

An implementation MUST let any reader see every change to the name's record, including when it
changed and to what.

Note: "every change" is a history, not a current value. A record that only reports where the name
points now does not satisfy this.

## READER-2 — check any page against the root the name points to

An implementation MUST let any reader take a page, take the root the name's record points to, and
check that the page belongs to that root — without trusting the host that served either.

Note: the requirement covers the whole path from name to root as well, not only the page-to-root
step. A root that a reader can only obtain from a host it must trust is a root it has not checked.

## READER-3 — check the colophon's signature

An implementation MUST let any reader check that the colophon on a page was signed by the press,
and that the colophon's hash matches the page it is on.

## READER-4 — trace the page to the author and to the agreement

An implementation MUST let any reader follow the colophon to the manuscript the page was built
from, to that manuscript's author as the ledger records it, and to the agreement under which it
was built — and check that all three agree.

Note: "agree" means the author the manuscript names is the author the agreement records, and the
manuscript the agreement covers is the one the page carries. Following the pointers without
comparing them proves nothing.

---

# This implementation

Read against `src/reader/`, `src/shared/src/cid-view`, `src/press/actions/src/update/verify.ts`,
`src/publication/ens-contracts`.

The name layer is four contracts in `src/publication/ens-contracts/src`: `ENSOpenSubdomainRegistry`,
which hands out subdomains of `soul2soul.eth`, `ENSL2nRecords`, the records contract
(`ENSSubdomainRecordsContract`), `ENSResolverDirect`, and `ENSResolverWithCCIP`
(`ENSResolverWthCCIP`). The name is an ENS name on Ethereum mainnet, so the record lives there too:
the registry and the records contract are deployed on mainnet, and the record is read in the same
block as the name that points at it. `ENSResolverDirect` is what the name points at. It calls
`getText` on the mainnet records contract and answers in that block, with no `OffchainLookup`, no
callback and no gateway. `ENSResolverWithCCIP` holds a separate records contract on Base.

The domain holds one package: a CCIP-read gateway that relays a call to the chain its RPC list
names. It is a relay — it decodes an `(address, bytes)` pair, calls that address with that data, and
returns the result. It makes no decision and checks no signature, and it will relay any call it is
handed, not only its own publication's. Its RPC list is Base. `ENSResolverWithCCIP` names a
`baseRecordsContract` on that chain and reverts `OffchainLookup` with that address and the `getText`
calldata; the gateway forwards it, and the callback decodes the answer without checking a
signature. The Base records contract behind C5 receives no writes, so the CCIP path answers from a
record that does not change and cannot be a reader's path to a current record. The publication's own
records module is a different store on the Safe's chain and takes `setRecord` writes.

Records live on mainnet because the name does. ENS resolves a name on the chain the name is on, and
the record is a text record held by that name. A record kept on another chain reaches a resolver in
one of two forms: a proof the resolver verifies, or an answer a relay supplies. An answer a relay
supplies is a party the reader has to trust, and it puts that party inside the first link of the
chain of authorisation. The same constraint holds for browsers: Brave and Freedom resolve ENS names
natively and do not perform a CCIP read, so a record behind CCIP is invisible to them, and inserting
a gateway to reach it breaks the trust path this chapter is about. The direct resolver keeps the
record on the chain the name is on, so the reader's own node answers the first link.

Everything else a reader needs lives outside this folder, and mostly inside the press.

## Readings

- **READER-4's "trace"** is three reads that the page's own data lines up with: the author the
  colophon names, `authorOf(genesis)` on the publication module, and `hasAgreement(genesis)` for the
  agreement. The genesis record and the append are the authorisation: `authorOf` names the author,
  and the append is the Safe's transaction. The ingredients are on the page and on the ledger; there is no fourth thing to fetch.
- **The version's digest is on the ledger in V0_2.** The publication module records the `objectId`
  of each appended version, and `getLatestObjectId(genesis)` returns only the latest version's id
  (there is no per-index getter). The press checks the latest fetched item against it. Entries
  appended before V0_2 have no recorded `objectId`.
- **Currency** is decided by the name alone. A page from an older build can carry a valid press
  signature and an author the ledger still records and still not be what the name points to — which
  is the reason READER-2 comes before READER-3 in practice.
- **The gateway is not part of the chain of authorisation.** It answers the CCIP form from a Base
  store that does not change, so it serves neither READER-1 nor READER-2; a reader's path is the
  direct resolver on mainnet.

## Additions

- **One canonicalisation.** Every published page is signed under JCS-RFC8785 and records the marker
  on the colophon; a page without it is refused. The protocol says pages carry a signature; it does
  not say signatures must survive a change of scheme.
- **Retrievability checking.** A reader-facing helper asks independent IPFS endpoints whether a CID
  can actually be retrieved and reports per-endpoint results. Useful, and not required: PRESS-9
  gives a root, and the protocol does not promise that anyone still holds it.
- **A publication view.** The shared CID-view collectors assemble a publication's config, deals,
  site tree, archive and retrievability into one object. It is the raw material READER-2 and READER-4
  would be built from, and it ships in the safe app for operators, not to readers.

## Gaps without a proposal

- **READER-2 has no verifier.** Nothing in the tree takes a page and the recorded root and checks
  membership — the code that reads the tree (`shared/src/cid-view/tree.ts`) lists what a root
  contains; it does not verify a page against it. The name-to-root step has a form that answers from
  the chain the record lives on: `ENSResolverDirect` calls `getText` on the L1 records contract in
  the same block. The CCIP form answers from `ENSResolverWithCCIP`'s `baseRecordsContract`, a Base
  records contract that receives no writes, and its `OffchainLookup` callback `abi.decode`s the HTTP
  response without checking a signature; a reader on that path trusts whichever gateway the resolver
  names and reads a record that cannot be current. No reader tool in this repo verifies either path
  end to end.
- **READER-3's check exists, but only inside the press.** Before accepting a page the update action
  verifies the page's press signature, that the page has not been tampered with, and that the
  manifest it carries is well formed — exactly what READER-3 asks a reader to be able to do, done by
  the party the reader is supposed to be checking. Nothing exposes it reader-side.
- **READER-4 has no verifier at all.** The pointers are present and the comparisons are specified in
  the note above; no code performs them. The author pointer is a chain read, not a signature check:
  a page can name a Safe that `authorOf(genesis)` does not return.
- **Old versions are unanchored; new appends are not.** `S2SPublicationModuleV0_2` records each
  appended version's `objectId` (`makeOffer(genesis, objectId, cid)`), and
  `getLatestObjectId(genesis)` returns only the latest version's id (no per-index getter). The press
  anchors the latest entry it reads and refuses a fetched item whose `objectId` does not equal the
  record for that version. The old first-version genesis anchor is gone: it wrongly refused a note created in one
  publication and later offered to another. An entry written before V0_2, or on a module that has not
  upgraded, has no recorded objectId and is read unanchored; the gap is closed for new appends only,
  and old entries remain unanchored until their next append. A reader still has no verifier for
  either case, and a press reading through a gateway it does not trust cannot tie an old body to the
  record.
- **There is no serving path.** The tree contains nothing that turns a name into the pages a
  reader reads. The protocol does not require one — any host that speaks the content addressing of
  PRESS-9 will do — but this implementation offers none, so READER-2's "any page" has no first-party
  route.

## Not yet established

- **Who the reader is, in practice.** An ENS-aware client reads the name and its record on
  mainnet, where the direct resolver answers in the same block. The CCIP form is not a fallback for
  a client that cannot read mainnet: it answers from the Base records contract behind C5, which
  receives no writes, so it cannot return a current record. Whether ordinary ENS-aware wallets and
  browsers resolve through the direct resolver, or whether reading through a bespoke tool is the
  real path, decides how much of this chapter any reader will ever exercise — and it is not a
  question the repository can answer.
