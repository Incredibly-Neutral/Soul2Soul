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

There are three:

- `canPublish`: may this account write to the publication? The publication admits the account (the publication's own Safe, or the Safe of a listed author or developer), and the caller proves it: a Safe by signing as the Safe over its threshold, an EOA by its signature recovering to the address. A publish render asks it once per run, before it fetches any page. Update asks it of a page it adds, unless the run is a preview, which builds a temporary tree and writes nothing to the site; a page already at its path is refreshed without it.
- `canRead`: may this reader open this manuscript? The publication admits the account, the caller proves it, and an agreement covers the genesis id. The proof is the account's own signature: the author's Safe, the publication Safe and a listed reviewer each sign for themselves, and no key is looked up as an owner. The block a version was appended in is reported with the answer but not judged; the Safe's threshold at the moment of the question is the rule, so a key the Safe has rotated out no longer signs for it and a key added since does. A reader asks it. The press admits a preview's caller once against the content it was asked to render: a manuscript the publication holds needs `canPreview`, while one it does not hold has nothing recorded to gate and is admitted. It then opens each item through `hasAgreement`, which makes an agreed manuscript public, and asks `canPreview` only for an offer; a publish asks `hasAgreement`. The genesis id comes from the ledger, never from the ciphertext. A Safe whose drafts log cannot be resolved is refused.
- `canReset`: may this signer reset the publication's site? Only if the publication's Safe proves itself; stricter than a publish, because a reset rewrites the whole site.

The identity question is its own function, `canAuthor`. `canRead` asks it as its second half: the author's drafts log must name the account, and the signature must verify for it. The press asks it alone when an author opens one of their own drafts, because a draft was never offered to a publication and no agreement is involved.

Each reads the L2 when it runs, with no cache, so an agreement's end counts from the block that records it; if the L2 can't be read, the build fails.

## Roadmap

- **The author's own manuscript.** The press decrypts a manuscript for its recorded author, whether or not the publication admits them or an agreement is in force.
- **A reviewers' gate.** The press decrypts a manuscript offered to a publication for the reviewers on its reviewer list, until the publication declines it or the author withdraws it.
- **A reader gate.** When an agreement includes monetization, a gate releases the manuscript's text to a reader only once the agreed check, such as a payment, passes on the ledger.

