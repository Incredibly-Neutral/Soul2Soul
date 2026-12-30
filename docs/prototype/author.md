---
label: author
post_type: chapter
position: 2
slug: author
publications:
  - about
modified_date: 2026-12-16T10:48:39
creation_date: 2026-10-30T13:29:37
genesis: "0xc351563ad237ea6d86135f83e2015ddac9608f3ece0cc6e27906566bd7d92b35"
author: "0x977F806D84667A205250688631f4791b1d2Aa05B"
cid: QmczNi2dv7hgtvUW7syCm2KiUAhC4LuXUcCYzdWLJ7RE9w
encrypted: true
---
# The author

In the white paper, the author is one of three parties to publishing, beside the publication and the press. The protocol exists so that disagreeing with a publication doesn't cost an author their work. The author signs every manuscript and encrypts it to the press's key, offers it rather than handing it over, and can end any agreement alone and at once. Behind every byline is a public account whose keys can be replaced, with a list of published work that only the author curates, so the byline outlives any publication. [White paper, section 2: The author](https://polyphony.eth.link/author)

## Account: a Safe on Base

In Soul2Soul, the account behind an author's byline is a Safe: a smart account on Base. Everything an author publishes is published by the Safe, and every manuscript names it as the author's account. The publication module records the Safe as the author of the genesis, and the Safe's own append transaction is the authorisation. The keys that sign for the Safe are its owners. Where a signature is still asked for, the action auth, an owner's key signs the Safe's message, and the Safe answers that signature itself when a gate asks it. The gate checks the Safe, not the key.

The goal is an account that outlives its keys. A key is a single secret: lose it, and everything tied to it goes too; replace it, and everything has to move. A Safe separates the account from the keys that control it, and records who controls it on the same ledger that holds the agreements. Gates check authorship against the ledger they already trust, without a separate registry.

We chose Safe over writing our own account contract because an author's account shouldn't depend on code written for a prototype. Safe is a widely deployed, audited standard, and it comes with its own interface. An author adds and removes owners there, such as a second key kept offline or a co-owner who can recover the account. Neither changes the account or anything published under it.

A Safe can also send ERC-4337 user operations, so a paymaster can pay the gas. An author can start without holding any tokens. Who pays is covered in *Monetization and costs*.

What it costs: an author's account is a contract on one chain, and its owners are public.

A bio sits on the Safe as one string, in a records module the author factory deploys for it. It is free text of up to 1024 characters. The author sets and clears it with `s2s author bio`. The author's name is not written to the module: it is the store key and the registry handle. The bio is not a document on IPFS: it is a string the Safe writes itself, and only the Safe's owners can write it.

An author upgrades the modules already installed on a Safe with `s2s author upgrade`, keeping the account and its records.

An author can also claim a handle, one unique name per address, held in a registry contract on Base. Any address may claim a free name. The registry records the name against its owner, so anyone can look up which address holds a name. The handle is the identity. The name an author is filed under is that handle: `s2s author new alice` registers `alice`, and there is no second spelling. An author renames with `s2s author rename <new>`: the old name is released, the new one registered, and the store row moves with it; the old name is then cooling down for 90 days. The bio stays free text in the records module; the name is the handle, and `.s2s` is only how the command prints it.

## Writing tools: Neovim, Obsidian and VS Code

An author writes in Neovim, in Obsidian or in VS Code, each with its own front end; the VS Code extension is built on the same wrapper and has not run in an extension host yet. Neovim is open source end to end; Obsidian gives writers an interface many already know. From a note, an author can upload a manuscript to storage, preview its page, offer it to a publication, publish it and revoke it. The note's `label` is stored in the drafts module as the row label, so `s2s drafts list` names each draft instead of showing a hash; `s2s drafts label` writes one for a draft that has none. The preview command keeps its name, because that is what the author gets, and it never writes on chain: signed page proof is left out, and nothing is appended to a log or a ledger. It renders the version the publication records, not the file just uploaded, so what opens is what a reader would get. A plaintext version previews on a local runner, which holds no key and has nothing to open. An encrypted one previews on Lit instead, which holds the key, so the body comes back readable; the page carries its colophon and no signature. Lit opens it while the manuscript is under an agreement, which is public, or under an offer that admits the signer, and only when the publication's manifest is new enough to render without a signature. A preview that cannot open still renders on the runner, and the command says why: no version recorded yet for an encrypted note, a read that did not answer, or a pinned render action too old to render without a signature. One case is silent, a plaintext note the publication does not hold yet, because nothing of it is there to decrypt.

A folder with a `_collection.md` publishes as one manuscript. The manifest is the folder's own page, and every other note in the folder becomes a page of its own; one offer, one deal and one revocation cover them all. A reader who can open one member can open every member, and a member whose page type the publication does not template is left out.

The Obsidian plugin creates its own key, stored on the author's device and added as an owner of the author's Safe. The Neovim and VS Code wrappers hold no key: they spawn the command-line tool, whose key is the Safe's owner. How many keys must sign is the author's choice. A key on a laptop and one on a phone, either of which can sign, guards against loss. Requiring both guards against theft.

The Obsidian plugins share one method library, and the editor wrappers call the command-line tool. The host-agnostic core sits in the shared library, while neutralpress still carries its own note parser, tag helpers and revoke path. Adding another frontend means writing an interface, not reimplementing the protocol, and no single client stands between an author and publishing.

## The author tree

An author also keeps a tree of their notes, one content-addressed namespace on their own Safe. A note sits at a path of branch, collection and key, and the tree is a small DAG of root, branch and collection nodes whose leaves link to the content items already uploaded. After an offer lands, the command-line tool adds the offered item's leaf to the tree automatically: it reads the publication's `config` record, fetches the config JSON through the gateway, and matches the item against the filters of each collection in `mapping.templateConfig[].collections` with the press filter semantics, adding it under every matching collection slug. The branch is the publication name, the key is the note slug or the genesis when blank, and the leaf carries the offered item's genesis and CID. This runs for `s2s offer` (default or `--cid`) and `s2s publish`, not for upload or preview. It merges into the existing record without disturbing other branches, collections or leaves, pins the tree nodes, and writes the record with read-back proof. It fails open: a missing records module, missing or unreadable config, no matching collection, malformed tree, pending Safe multisig or failed write warns and never fails an offer that already landed. `s2s tree add <path...> --branch <name> --collection <name>` remains for manual branches and drafts: it uploads each note, writes its identity and CID back into the note, and rebuilds the tree under the records key `tree`; a folder expands to its `.md` files in bytewise order, skipping `_collection.md`. Adding a note with the same key in the same branch and collection replaces that leaf and leaves every other branch, collection and item alone. `s2s tree show` reads the record and prints every branch, collection and item path with its CID. Encryption is the same as an upload, encrypted to the press key by default and failing closed when the key is missing; the tree add writes no draft, makes no offer, runs no render and writes nothing to a publication. Every content item and every tree node it uploads is backed up in the background to Filebase and Pinata, and to Filecoin when that is configured; a backup failure warns on stderr and never stops the add, whose success point is the record write. The pointer record is written through the Safe's records module, sent directly by a sole owner and returned as a pending Safe call on a multisig; the automatic path treats a pending Safe as a warning. `s2s author info` and `s2s author address` show the tree root CID from that record, or `(none)` when no tree record is readable.

## Storage: several hosts in parallel

A manuscript goes to the prototype's own Kubo node for immediate retrieval, to Pinata and Filebase for redundancy, and twice to Filecoin warm storage for the long term. All of them serve the same CID (version 0, the node's default), so any copy can be checked against the CID the author published.

The command-line tool holds no DRPC, Pimlico, Kubo or Pinata credentials. An assisted-access gateway holds them and injects the upstream secret, so a live session is what authorises those writes; with no session, a Kubo or Pinata write fails and names `s2s support request`. Filebase and a user's own RPC endpoints stay user-supplied, because the gateway has no route for them.

## Roadmap

- **Portable byline.** The works list is built: `s2s works` keeps a curated record of each work's title, genesis, publication module and the page path its preview returned in a module on the author's own Safe. Only the author writes it, and anyone reads it with one call. The agreement half, with when each work was published and for how long, is still read from each publication's own log; a derived index across publications is not built.
- **The name in the byline.** The registry is live, and every author's name is registered against their Safe. The name is the CLI's store key and the handle; pages still show the Safe's address, and reading the name into a page's byline is not built. Whether the render writes the name into the signed page or the reader resolves it when it displays the address is open.

