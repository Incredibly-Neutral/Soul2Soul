---
label: reader
post_type: chapter
slug: reader
position: 9
publications:
  - about
modified_date: 2026-12-08T13:46:12
genesis: "0xa7843bf3687eb56e7548c6fa75be10929d5a9f447b7ef76ba25dfeb67b20dafa"
author: "0x977F806D84667A205250688631f4791b1d2Aa05B"
creation_date: 2026-11-02T19:10:06
cid: QmVyqszQ7Am8e2vRwfgwb8y2RBTWxW9gxJyepyLmZDA2s2
encrypted: true
---
# The reader

In the white paper, a reader can check a page without trusting whoever serves it, by following a chain of authorization: from the name's record on the ledger, to the content-addressed site, to the colophon the press signs. The colophon leads on to the author the ledger records and the agreement. Because the chain starts at the name, it also shows that a page is current. [White paper, section 9: The reader](https://polyphony.eth.link/reader)

Why names live on ENS is argued in the [introduction](/introduction#names-ens).

## Name: the record on the L1

The name lives on ENS, on Ethereum mainnet, and so does its record. Every build writes a new root to the same chain. Three contracts carry this: a registry hands out subdomains of soul2soul.eth, each name points to a resolver on mainnet, and the resolver reads the records contract on the same chain. Only callers the protocol's Safe has authorised can write there, the press's key among them. Every write emits an event, so each change to the record is a public, dated entry.

## Lookup: the resolver reads the record

The resolver on mainnet reads the record on mainnet and answers in the same block. No gateway sits between the name and what it points to, so a reader that can read mainnet checks the answer itself. The CCIP-Read form and the gateway we host at `ccip.transport-union.dev` remain for the cross-chain path; on that path nothing on mainnet checks the gateway's answer, so whoever controls it can point a name at any root.

## Site: through eth.limo and eth.link

Most browsers can't open a .eth name, and whether they ever will is out of our hands. Readers reach a site through eth.limo or eth.link, gateways that resolve the name and serve the site from IPFS. A reader trusts them as they trust ours: to serve what the name points to.

## Page: the colophon

Each page carries its colophon, signed with the press's key (see [the press](/press)). A reader checks it in four steps: recover the signer and compare it with the press's address in the protocol's records; hash the page and compare it with the digest in the colophon; read the author Safe the colophon names and compare it with `authorOf(genesis)` on the publication module, which is the author the module records for the genesis; and ask the publication module whether an agreement is in force for the manuscript's genesis id.

## Roadmap

- **A browser plugin that checks the chain.** The reader's browser checks every page as it loads: that it belongs to the root the name points to, the press's signature, the page's hash, the author the module records for the genesis, and that the agreement on the ledger covers the manuscript the page carries. It also shows the history of the name's record.
