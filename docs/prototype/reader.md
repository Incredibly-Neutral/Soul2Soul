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

The name lives on ENS, on Ethereum mainnet, and so does its record. Every build writes a new root to the same chain. Three contracts carry the path a reader uses: a registry hands out subdomains of soul2soul.eth, each name points to a resolver on mainnet, and the resolver reads the records contract on the same chain. Only callers the protocol's Safe has authorised can write there, the press's key among them. Every write emits an event, so each change to the record is a public, dated entry.

Records live on this chain because the name does. A record kept on another chain reaches a resolver as either a proof the resolver checks or an answer a relay supplies, and a relayed answer is a party the reader trusts. Browsers that resolve ENS names themselves, Brave and Freedom among them, do not make a CCIP read, so a record behind CCIP is one they cannot see.

## Lookup: the resolver reads the record

The name points at the direct resolver on mainnet. It reads the records contract on the same chain and answers in the same block, so a reader that can read mainnet checks the answer itself; no gateway sits between the name and what it points to.

`ENSResolverWithCCIP` states the other form. It names a records contract on Base and hands the question to a CCIP gateway, which decodes the call, forwards it to the Base RPC list it holds, and returns the result without checking anything. The Base records contract behind this resolver receives no writes, so that path answers from a record that does not change and cannot give a reader a current record. The publication's own records module is a separate store on the Safe's chain.

## Site: through eth.limo and eth.link

Most browsers can't open a .eth name, and whether they ever will is out of our hands. Readers reach a site through eth.limo or eth.link, gateways that resolve the name and serve the site from IPFS. A reader trusts them as they trust ours: to serve what the name points to.

## Page: the colophon

Each page carries its colophon, signed with the press's key (see [the press](/press)). A reader checks it in four steps: recover the signer and compare it with the press's address in the protocol's records; hash the page and compare it with the digest in the colophon; read the author Safe the colophon names and compare it with `authorOf(genesis)` on the publication module, which is the author the module records for the genesis; and ask the publication module whether an agreement is in force for the manuscript's genesis id.

## Roadmap

- **A browser plugin that checks the chain.** The reader's browser checks every page as it loads: that it belongs to the root the name points to, the press's signature, the page's hash, the author the module records for the genesis, and that the agreement on the ledger covers the manuscript the page carries. It also shows the history of the name's record.
