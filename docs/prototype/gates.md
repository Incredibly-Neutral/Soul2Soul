---
label: gates
post_type: chapter
position: 6
slug: gates
publications:
  - about
modified_date: 2026-12-08T13:37:04
creation_date: 2026-11-02T10:14:38
genesis: "0xb7e664833b351810bc60ad8a9e00dc4f516285b891c6b362e03a3857b53a27a9"
author: "0x977F806D84667A205250688631f4791b1d2Aa05B"
cid: QmSzPFX8NKRx7HyhGUKQJMDRpUcaNfGJgoyAAqNM46T6dW
encrypted: true
---
# The gates

In the white paper, a manuscript is encrypted to the press's key, and gates decide who can decrypt it and when. A gate is a condition fixed in advance: what it reads from the ledger can change, the gate itself cannot. The author can always decrypt their own manuscript, reviewers can while it is offered, the renderer only under an agreement in force, and a reader only when the agreed check passes. [White paper, section 6: Gates](https://polyphony.eth.link/gates)

A gate in Soul2Soul is a function that asks the L2 a fixed set of questions and combines the answers. The gates sit in one small module, written to run in the press, a browser or a command line alike: it never holds a key and never writes, so the same rules answer wherever they are asked. The answers change as authors and owners act on the ledger; the gates don't. Only the implementation's governance can change them, by a transaction on the L2 that names new actions for the press's key. That rests on Lit refusing the key to any action the protocol's Safe hasn't registered.

## Identity gates

The paper opens a manuscript in four places, each with a gate: to its author, to a publication's reviewers, to the renderer, and to a reader behind monetization. Eight guarantees say what must hold around them (GATES-1 to GATES-8); a guarantee is not a gate. The functions that answer here are these:

- `canAuthor`: is this account the author of this manuscript, with a proof that verifies? `canRead` asks it as its second half: the author's drafts log must name the account, and the signature must verify for it. The press asks it alone when an author opens one of their own drafts, because a draft was never offered to a publication and no agreement is involved, and as a plain yes or no when it renders one. A Safe whose drafts log cannot be resolved is refused.
- `canReview`: is this account a reviewer for this manuscript? The publication's own `canReview` answers for a bare address, and it already requires an agreement or an open offer. The gate does not verify a proof; a preview that uses the answer verifies the reviewer's signature.
- `canRead`: may this reader open this manuscript? The publication admits the account — the publication Safe, the genesis author, or a listed reviewer — under an agreement or an open offer, and the caller proves it. The proof is the account's own signature: each signs for itself, and no key is looked up as an owner. `canAuthorVerdict` reports the block a version was appended in, but no gate judges it; the Safe's threshold at the moment of the question is the rule, so a key the Safe has rotated out no longer signs for it and a key added since does. A reader asks it. A publish decrypts through `hasAgreement`; the genesis id comes from the ledger, never from the ciphertext.
- `canPreview`: may this caller open this manuscript for a preview? The genesis must sit under an agreement or an open offer, and the caller must be a listed reviewer, the manuscript's author, or the publication, each proving the identity it names. A reviewer's yes comes from `canReview` and still needs the reviewer's proof. The press's preview start gate asks `isOffered` first: a manuscript the publication was offered is judged by this gate; one never offered is a draft, and its own author previews it through `canAuthor`, asked for a yes or a no; one whose offer has ended is refused, because there is nothing to preview.
- `canPublish`: may this account write to the publication? The publication admits the account (the publication's own Safe, or the Safe of a listed author or developer), and the caller proves it: a Safe by signing as the Safe over its threshold, an EOA by its signature recovering to the address. A publish render asks it once per run, before it fetches any page. Update asks it of a page it adds, unless the run is a preview, which builds a temporary tree and writes nothing to the site, or a reset, which canReset has already judged; a page already at its path is refreshed without it.
- `canReset`: may this signer reset the publication's site? Only if the publication's Safe proves itself; stricter than a publish, because a reset rewrites the whole site. The paper does not name this gate; it is what lets a publication clear a site it no longer stands behind.

Each gate asks the chain when its answer needs one, and the press shares identical reads only within one invocation, so an ending counts from the block that records it. A failed read never admits: it refuses the question it was asked. `canReset` asks nothing itself; the proof verifier recovers an EOA locally and reads `isValidSignature` for a Safe.

## Status gates

These ask what state a deal is in, not who the caller is. `hasAgreement` and `hasOffer` answer for a genesis on the publication. `isOffered` asks the publication's own `canRead` for the publication's Safe, so one answer covers an agreement and an open offer, and `isOutOfForce` is the same read with the other answer, true only on a literal false. A failed read answers false to both, so a transport error can neither admit nor mark a live page removable.

## Tree checks

The site is a directory of paths over one Merkle root. Three checks ask about it, and none of them admits a caller: `verifyProvenance` recovers the page's signature to the press's key, hashes the body against the hash the page records, and matches its identifier to the genesis; `verifyPathAvailable` lets a write land when the page already at the path carries no agreement or belongs to the same genesis; `verifyRevocable` removes a page only when its genesis carries no agreement, so a removal repairs the site rather than taking a live manuscript down.

## Roadmap

- **A reader gate.** When an agreement includes monetization, a gate releases the manuscript's text to a reader only once the agreed check, such as a payment, passes on the ledger.

