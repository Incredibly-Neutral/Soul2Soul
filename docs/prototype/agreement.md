---
label: agreement
post_type: chapter
position: 5
slug: agreement
publications:
  - about
modified_date: 2026-12-16T10:48:05
genesis: "0x28bca6d973ac9e9087d16b158abdfa47693cbda395100bb9711968cff2ae1f8f"
author: "0x977F806D84667A205250688631f4791b1d2Aa05B"
creation_date: 2026-11-05T12:03:09
cid: QmaQVJHCc3D9UiaJHkrQa3A84V1p8BTmeGcNipJTTDpMoP
encrypted: true
---
# The agreement

In the white paper, an agreement is between an author and a publication, over a single manuscript. It records who wrote the manuscript, that the publication may publish it, how any revenue divides, and whether a reader must pass the reader gate. Both parties enter it: the publication either for each manuscript, or in advance by trusting the author. Either can end it alone. What a publication publishes is exactly the set of agreements in force. [White paper, section 5: The agreement] (https://polyphony.eth.link/agreement)

An agreement lives in the publication module, the contract the publication's Safe enables on Base. Each publication has its own. The rules are upgradeable, but not by the publication alone: its Safe must start the upgrade, and the target must be one the protocol has approved for the publication kind. A publication that disagrees with a new version stays on the one it has. Unlike a platform, the protocol cannot force a change on a publication without its Safe signing.

The module holds agreements, pending offers and the lists, and nothing else: no manuscript, no title, no reader. As long as the prototype is in active development, the publication module is upgradeable, as adding features requires changing the smart contract.

## Shape

An agreement is a genesis id and a list of versions. The genesis id is the digest of the manuscript's first version, appended by the author, so the key to an agreement is a commitment the author made, not a number the contract hands out. Each version is a CID and the time it was added. A revision appends a version, and the latest version becomes the current one; nothing is replaced. The ledger records who appended each version.

## Methods

Four writes move an agreement. An author offers a manuscript. If the writer is the publication or on its author list, the offer becomes an agreement in the same transaction; otherwise it waits as a pending offer, which its author can keep revising or withdraw. The publication admits it or rejects it. A revision is another `makeOffer` under the same genesis id: the version is appended, and whether the agreement survives depends on who wrote it. A revision by the genesis author keeps the agreement when that author is the publication or on its author list, and the site shows the latest version; otherwise the revision suspends it and puts the manuscript back among the offers, where the publication admits it again. `reject` leaves the genesis open: the publication demotes an agreement to an offer or declines an offer. `retract` ends the genesis when an agreement was in force and withdraws a bare offer without setting the flag. The rules every agreement runs under fit in those four functions, so they can be checked by reading them.

## The check

Before the press decrypts a manuscript, it asks the module one question: is there an agreement for this genesis id? Agreements form a set keyed by genesis id, so the answer is a single read, and it is the same for anyone who asks the ledger. What a publication may publish is decided there, and nowhere else.

## Ending

Only the genesis author can end an agreement for good, in one transaction, and the other party can't refuse it. `retract` marks the genesis ended, tombstones the latest version and removes the agreement; a later offer or admission on that genesis reverts, so the end is final and returning means a new genesis. The publication's own verb, `reject`, removes the agreement and returns the work to the pending offers, so `hasAgreement` flips false while `_ended` stays unset; a publication can stop publishing a work, can't erase it, and can admit it again later without the author signing anew. Nothing is deleted. The versions stay in the log, the author stays the author, `hasEnded` answers whether the genesis was ended, and `hasAgreement` answers whether it is published now.

## Roadmap

- **One word for each act.** The contract's names follow the white paper: `makeOffer` becomes `offer`, `reject` becomes `decline`, and `retract` becomes `end`, with `withdraw` for the offer case; `admit` already matches.
- **No upgradeability.** The publication module becomes immutable, one per publication, and a new version is deployed and enabled rather than upgraded in place. The code a reader can check is then the code that runs.

## Gaps

- A genesis's first version is ungated. Any address may write one in its own name, and that address becomes the genesis author; whether the work becomes an agreement is the Safe's decision. Only that address may write later versions. Entitlement is therefore a question about the second step, not the first.
