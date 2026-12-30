---
label: press
post_type: chapter
position: 7
slug: press
publications:
  - about
modified_date: 2026-12-16T12:28:03
creation_date: 2026-11-02T10:01:22
genesis: "0x621d7b85424699f51bbbcb2516c2bd9c7ef2a0e5e8dbd0ed2aeba2ff7e0b353c"
author: "0x977F806D84667A205250688631f4791b1d2Aa05B"
cid: QmY7975gU5EiNvVfQzq5qsCPduSKqaKX7zaKo17R8gxRrc
encrypted: true
---
# The press

In the white paper, the press turns an author's manuscript into a page, and every decryption happens inside it. It runs in sealed environments, holds the keys for decryption and signing, and runs only pure functions that the implementation's governance publishes by their content address. Two things about it are trusted, the hardware and its owners; everything else it does can be checked. [White paper, section 7: The press](https://polyphony.eth.link/press)

The press in Soul2Soul is a set of Lit actions bound to one key. Why Lit, and what that choice trusts, is argued in the [introduction](introduction.md#the-press-lit-actions).

Lit runs Chipotle as one confidential VM on Phala Cloud, built on dstack and Intel TDX. Its enclave holds a root key and derives the press's key from it, never storing it, and only for an action in the key's group. The implementation's governance registers the press's key and its actions, each by its CID, to that group on Lit's smart contract on the L2. The group also has a usage key, which runs the actions and pays for the compute.

## Code: actions addressed by their content

Each action is a bundle of JavaScript, identified by its CID; there are seven: prep, render, update, maintain-cache, repoint-archive, encrypt and decrypt. A separate bundle, render-dev, serves the starter dev kit on the Bun runner; the group does not register it. To change what the press does, the implementation's governance publishes a new CID and adds it to the group. The protocol's Safe records the current CIDs in one document that names its own version, and every build reads them there, so a client can't choose the code that builds a page. Each version is kept, so the record says what the press ran at any point; the module holds no version of its own, and a read by version fails unless the document names that version.

## Keys: one key for everything

The press has one key, and it does four things. Authors encrypt manuscripts with it, through Lit. Render decrypts them and signs each page's colophon. Update signs the transaction that points the name at the new site. The records contract knows the press by that key's address, and every page is verified against it. So everything rests on one key.

Encryption has no gate. Any author can encrypt with the press's key, which lets an author offer a manuscript before any agreement exists. Decryption always has one, and the action's own code enforces it: a publish asks `hasAgreement` for the manuscript before it asks Lit to decrypt, and a preview admits its caller once against the trigger: a manuscript the publication was offered is judged by `canPreview`, which, while it is under an offer or an agreement, admits a listed reviewer, the publication itself, and its author, while one it was never offered is a draft the author previews through their own drafts log, and one whose offer has ended is refused because there is nothing to preview. It then opens each manuscript through `hasAgreement`, which admits every agreed item for everyone, or `canPreview`, which admits an offer only to a caller holding that right. Lit only keeps the key from any code but the permitted actions. The gate holds because that code runs it.

The protocol Safe's owners rotate the key by provisioning a new one: one Safe batch registers the new key's derivation, a group and a usage key. The Safe that owns the name authorises the new address on the records contract in a separate call.

## Build: three actions, each checking for itself

A build runs the three stages in order. Prep decides what to build, render builds each page, and update assembles the site and points the name at it.

Prep takes the manuscripts the author asks to publish, reads the publication's config from its records unless the request names a CID, and returns a list of jobs, one per page. A build of one manuscript also adds a job for each page the change ripples to: a home page, for example, depends on a new post. When a manuscript's slug has changed, render reads the previous version, verifies it, and returns the old path for removal with the page. Prep uses no key and writes nothing; its output is a list of requests.

Render runs once per job. It looks up the manuscript's latest version in the publication module, fetches it by CID, decrypts it if the gate for the run passes, and checks the plaintext against the hash the item commits to. It also checks the fetched latest item's `objectId` against the `objectId` the module recorded for the latest version, and reads an entry with no recorded id without that check. A manuscript that doesn't match fails its page; a collection item that doesn't match is left off the page. Render then lays out the page with the templates and config named for the run: the record's unless the request names a config CID, which render does not check against the record. It signs the colophon and stores the page by CID. If the agreement for a manuscript the author published has ended, render returns that page's path for removal instead; a preview does not treat an offer still waiting as an end.

A folder collection is one manuscript that becomes several pages. Render opens the bundle and lays out each member as its own page, and a member whose type the publication does not template is not published.

Update is where the site changes, so it checks the most. Update writes and removes, and the gate decides what may enter the site: a page it adds needs `canPublish` unless the run is a preview or a reset. A preview builds a temporary tree and writes nothing to the site, a reset needs `canReset`, and a page already at its path is refreshed without a gate. For each page of a run that writes the site, it makes three checks, and a page that fails any of them fails the update:

- `verifyProvenance`: the page's signature recovers to the press's key, the body hashes to the digest the page records, and the identifier is the genesis the job names. A collection member names the bundle's genesis.
- `verifyPathAvailable`: the page already at the path carries no agreement, or belongs to the same genesis.
- `verifyRevocable`: a path comes out only when the ledger shows no agreement for its genesis. A path a slug change replaced comes out when its replacement is in the same batch, and asks the chain nothing.

Update then builds the new tree on IPFS and writes its root to the name.

No step relies on the one before it. Prep holds no key, and render and update re-read the ledger and the bytes before anything is decrypted, signed or placed.

## Tree: a directory on IPFS

The site is a directory: `index.html` at the root, one folder per page with its own `index.html`, and the publication's assets under `/assets`. Update starts from the previous root, copies it whole and replaces only the pages that changed; a page whose CID already sits at its path is left alone. The assets come as one subtree, from the CID in the publication's config, so a file removed there disappears from the site. A reset starts from an empty directory.

The IPFS node computes the root CID over the directory, and the press pins it there. On a publish, the publishing side — the author's client or the admin app — mirrors the same root to Filebase, Pinata and Filecoin, which keeps at least two committed copies, all under the same CID.

## Colophon: the page vouches for itself

Each page carries its colophon inside it, as JSON-LD, outside the part of the page its hash covers. It names the manuscript by its genesis id and the author by their Safe's address, which the publication module's `authorOf(genesis)` records. The genesis record is the page's authorisation. It carries the page's SHA-256 and, when the item commits to them, the hash and CID of the manuscript's text. It points to the publication module, where the agreement is kept under that genesis id, and to the render action that built the page, by CID. The press signs it with its key. With the page alone, anyone can check that the press built it, from which manuscript, written by whom, and with which code.

## Name: one transaction

Update writes the new root to the publication's name in one transaction, signed by the press's key: the root on the publication's name and on each alias in its config, and an empty value on any alias it dropped. The records contract on Ethereum mainnet accepts writes only from callers the protocol's Safe has authorised, and the press's key is one of them. If the transaction fails or reverts, the build fails. A site is published when its name points to it, and not before.

## Dev and preview: same code, two runtimes

A dev render runs the same actions outside Lit, on a Bun runner that fetches each action by its CID, as Lit does, and stands in for Lit with a shim that holds no key: it can't sign and can't decrypt. So it renders only unencrypted text, its colophons carry no signature, and update never writes to the ledger. It costs nothing.

A preview render pays for a Lit call on the render stage only. Lit holds the key, so a gated text opens; the page keeps its colophon and carries no signature, because the render is told not to read the key, and update runs back on the runner so nothing is written. A preview also opens a manuscript that is only offered, to a listed reviewer, the publication Safe or its author, and only while an offer holds for it; an agreed manuscript is public, so an author sees every agreed post in a collection. A publish treats a genesis with no agreement as ended. A single-manuscript build emits a job for each destination its change ripples to, so a cascade costs one call per destination, not one for the whole run; a bulk build does not ripple.

Both build and pin a real tree, at `<cid>.preview.transport-union.dev`. The address is the root's CID: no one finds the render without it, and anyone who has it can open it.

## Cache: a shortcut the ledger checks

A page that lists other manuscripts, such as a home page, needs the latest version of each, and a Lit session allows fifty requests. So each publication keeps those versions in one archive file, pointed to by a text record. The archive is a shortcut, never a source: each build compares it with the agreements on the ledger, and every item in it is checked against the author the module records and its own plaintext hash before use. Maintain-cache brings it up to date after a publish whose render flagged drift, and on the all-render-failed path when no removal is left to apply. A successful publish mirrors the archive to Filebase, Pinata and Filecoin like the root, which keeps at least two committed copies: the record only names a copy a reader can reach. Repoint-archive replaces a lost one only when the publication's Safe proves itself. A poisoned cache costs a rebuild, never a page the gates wouldn't allow.

Bulk reads of a publication's items, at least four at once, may take their bytes from the author's tree instead of fetching each item by CID. The press reads the `tree` record on the author Safe's records module, takes the branch named for the publication, and exports that branch's CAR once per invocation. The tree is a transport layer, never the source of truth: an item is served from it only when the collection node names its exact genesis and CID, its leaf block decodes to text, and the item still passes the same author, plaintext hash and object id checks as a fetched item. A missing record, module or block falls back to the per-item fetch, as does a failed chain read, CAR export, parse or leaf decode; the archive file itself is still fetched by CID, single-item reads stay per-item, and update does not read the tree.

A bulk build's pages reach the update action in batches of four. The run itself costs twenty-three requests in the worst case: seventeen measured, plus six for a run whose assets tree and both root txt files all change. A page costs at most five: its destination read, its source cat, its path gate, the rm and the cp. A replacement skips the stat; a page whose bytes already match the source pays the stat, and its gate asks the chain nothing because the genesis is the same, so the two never both fall on one page. A withdrawal adds five. On those costs four pages are 43, three pages with one withdrawal 43, two pages with two withdrawals 43, and five pages 48, under the fifty-request limit. The sequence reserves six per page, a conservative margin, so it plans on 47, 46, 45 and 53; five pages are over the cap under that reservation. The twenty-three assumes the root listing answers; a listing that fails or is discarded spends one more per root txt name, so four pages leaves three requests under the reservation and a site with more than three root txt names would overrun that fallback. Four pages is the cap, three while one removal with no replacement is pending, two while two are, so six pages ride as four and two. On a publish, each batch writes the site's root, and the next batch starts from the tree it wrote.

## Roadmap
- **Monetized text, encrypted for readers.** When an agreement includes monetization, the press encrypts the text again under the reader gate, so a page releases it only to a reader who passes.
- **A press no single party holds.** The press's key moves out of Lit's single trusted execution environment into several, run by operators unlikely to collude, as the white paper requires.


