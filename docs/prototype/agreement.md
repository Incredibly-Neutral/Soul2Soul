---
label: agreement
post_type: chapter
position: 5
slug: agreement
publications:
  - about
modified_date: 2026-12-08T13:36:15
genesis: '0x28bca6d973ac9e9087d16b158abdfa47693cbda395100bb9711968cff2ae1f8f'
author: '0x977F806D84667A205250688631f4791b1d2Aa05B'
creation_date: 2026-11-05T12:03:09
cid: QmWcUKJyehhPef2RMtLZT3MVnJx7mkdn18CgaERxMhPD41
encrypted: true
---

# The agreement

In the white paper, an agreement is between an author and a publication, over a single manuscript. It records who wrote the manuscript, that the publication may publish it, how any revenue divides, and whether a reader must pass the reader gate. Both parties enter it: the publication either for each manuscript, or in advance by trusting the author. Either can end it alone. What a publication publishes is exactly the set of agreements in force. [White paper, section 5: The agreement] (https://polyphony.eth.link/agreement)

An agreement lives in the publication module, the contract the publication's Safe enables on Base. Each publication has its own. Only the publication can change the code that decides what it publishes, and no one holds a lever over every publication's agreements at once. The owners enable a new version of the rules when they choose, and a publication that disagrees keeps the one it has. Unlike a platform, the implementation can't force a change on a publication.

The module holds agreements, pending offers and the lists, and nothing else: no manuscript, no title, no reader. As long as the prototype is in active development, the publication module is upgradeable, as adding features requires changing the smart contract.

## Shape

An agreement is a genesis id and a list of versions. The genesis id is the digest the author signed on the manuscript's first version, so the key to an agreement is a commitment the author made, not a number the contract hands out. Each version is a CID and the time it was added. A revision appends a version, and the latest version becomes the current one; nothing is replaced. The ledger records who appended each version.

## Methods

Three writes move an agreement. Any author may offer a manuscript. If the author is on the publication's author list, the offer becomes an agreement in the same transaction; otherwise it waits as a pending offer, which the publication admits or declines, and which the author can keep revising or withdraw. A revision follows the same rule. A listed author's revision becomes an agreement at once; a de-listed author's revision suspends the agreement and moves the manuscript back to the pending offers until the publication admits the new version. In the contract, two verbs move a manuscript out: the publication's `reject` ends an agreement or declines an offer, reversibly; the author's `retract` withdraws a pending offer, or ends the genesis for good when an agreement exists.

## The check

Before the press decrypts a manuscript, it asks the module one question: is there an agreement for this genesis id? Agreements form a set keyed by genesis id, so the answer is a single read, and it is the same for anyone who asks the ledger. What a publication may publish is decided there, and nowhere else.

## Ending

The author ends an agreement with `retract`, and on an agreement it is terminal: the manuscript leaves the publication's agreements, the latest version is tombstoned, and the genesis cannot be offered or admitted again. On a pending offer, `retract` is only a withdrawal: the offer leaves the set, nothing is tombstoned, and the author may offer again. The publication ends an agreement with `reject`, and that ending is reversible: the work returns to the pending offers, and the publication can admit it again later without the author signing anew. `reject` on an offer declines it. Nothing is deleted: the versions stay in the log, the author stays the author, and both writes are recorded.

## Known divergence from the paper

The paper says an untrusted author's revision waits for review and the last approved version stays on the site in the meantime. The module does not keep it live. A de-listed author's revision removes the agreement and emits `AgreementSuspended`, so the genesis leaves the rendered set until the publication admits the new version.

## Roadmap

- **One word for each act.** The contract's names follow the white paper: `offer`, `admit`, `decline`, `withdraw` and `end` replace `makeOffer`, `acceptOffer` and `retract`, and "agreement" replaces "deal": the module already exposes `hasAgreement` where earlier prose said `hasDeal`.
- **No upgradeability.** The publication module becomes immutable, one per publication, and a new version is deployed and enabled rather than upgraded in place. The code a reader can check is then the code that runs.
