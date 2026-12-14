# READER — checking a page without trusting who serves it

Read against: `~/code/polyphony/whitepaper/reader.md` (2026-10-29).

Branch: [publication/SPEC-contracts-ens](../publication/SPEC-contracts-ens.md) — the name layer, the CCIP-Read resolver, the L1 records contract.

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

The domain holds one package: a CCIP-read gateway that relays a name resolution to the chain its
RPC list names. It is a relay — it decodes an `(address, bytes)` pair, calls that address with that
data, and returns the result. It makes no decision and checks no signature, and it will relay any
call it is handed, not only its own publication's. Its RPC list is Base, so it serves the older
CCIP resolver. That resolver still names its `baseRecordsContract`, while writes now go to the L1
records contract, so the CCIP path returns records that no longer change.

`src/publication/ens-contracts` also carries `ENSResolverDirect`, the resolver that reads the L1
records contract in the same block and never emits `OffchainLookup`. That is the path that sees
current writes. Everything else a reader needs lives outside this folder, and mostly inside the
press.

## Readings

- **READER-4's "trace"** is three reads that the page's own data lines up with: the author Safe the
  colophon names, `authorOf(genesis)` on the publication module, and `hasAgreement(genesis)` for the
  agreement. The genesis record and the append are the authorisation: `authorOf` names the Safe,
  and the append is the Safe's transaction. The ingredients are on the page and on the ledger; there is no fourth thing to fetch.
- **Currency** is decided by the name alone. A page from an older build can carry a valid press
  signature and an author the ledger still records and still not be what the name points to — which
  is the reason READER-2 comes before READER-3 in practice.
- **The gateway is not part of the chain of authorisation.** It serves READER-1 and READER-2 by
  making the chain readable; it is not a link in it.

## Additions

- **Canonicalisation versions.** Older pages signed a skeleton under one canonicalisation and newer
  pages sign the page under another; the colophon records which, so a page built by either can still
  be checked. The protocol says pages carry a signature; it does not say signatures must survive a
  change of scheme.
- **Retrievability checking.** A reader-facing helper asks independent IPFS endpoints whether a CID
  can actually be retrieved and reports per-endpoint results. Useful, and not required: PRESS-9
  gives a root, and the protocol does not promise that anyone still holds it.
- **A publication view.** The shared CID-view collectors assemble a publication's config, deals,
  site tree, archive and retrievability into one object. It is the raw material READER-2 and READER-4
  would be built from, and it ships in the safe app for operators, not to readers.

## Gaps without a proposal

- **READER-2 has no verifier.** Nothing in the tree takes a page and the recorded root and checks
  membership — the code that reads the tree (`shared/src/cid-view/tree.ts`) lists what a root
  contains; it does not verify a page against it. The name-to-root step has a working form and a
  legacy one. `ENSResolverDirect` reads the L1 records contract in the same block, so the answer
  comes from the chain the record lives on. The CCIP-Read form answers from the resolver's
  `baseRecordsContract` on Base, which no longer receives writes, and its `OffchainLookup` callback
  `abi.decode`s the HTTP response without checking a signature. A reader on that path trusts
  whichever gateway the resolver names and sees stale records. No reader tool in this repo verifies
  the working path end to end.
- **READER-3's check exists, but only inside the press.** Before accepting a page the update action
  verifies the page's press signature, that the page has not been tampered with, and that the
  manifest it carries is well formed — exactly what READER-3 asks a reader to be able to do, done by
  the party the reader is supposed to be checking. Nothing exposes it reader-side.
- **READER-4 has no verifier at all.** The pointers are present and the comparisons are specified in
  the note above; no code performs them. The author pointer is a chain read, not a signature check:
  a page can name a Safe that `authorOf(genesis)` does not return.
- **A version after the first is unanchored.** The press refuses a first-version item whose objectId
  is not the genesis, but the ledger stores only the genesis, so a later version has no on-chain
  digest to compare. A reader cannot tie such a body to the record, and a press reading through a
  gateway it does not trust cannot either. Closing it needs the objectId per version on chain.
- **There is no serving path.** A service that resolved a publication's name and served the site
  behind it existed in this repository and has been deleted; the tree now contains nothing that
  turns a name into the pages a reader reads. The protocol does not require one — any host that
  speaks the content addressing of PRESS-9 will do — but the implementation no longer offers one,
  so READER-2's "any page" has no first-party route.

## Not yet established

- **Who the reader is, in practice.** An ENS-aware client reads the name and its record on
  mainnet, where the direct resolver answers in the same block; the CCIP form matters where the
  client cannot read that chain. Whether ordinary ENS-aware wallets and browsers do either, or
  whether reading through a bespoke tool is the real path, decides how much of this chapter any
  reader will ever exercise — and it is not a question the repository can answer.
