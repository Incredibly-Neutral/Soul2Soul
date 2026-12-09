---
label: monetization
post_type: chapter
position: 8
slug: monetization-and-costs
publications:
  - about
modified_date: 2026-12-08T13:38:13
genesis: "0xc36c84da20f8d925a7fce0cf47614a6b158a50d1554c414e6d645b69883dc132"
author: "0x977F806D84667A205250688631f4791b1d2Aa05B"
creation_date: 2026-11-02T10:25:01
cid: QmR3Vdpc5WwsTYZ9a6Xq1eQ3X597pqapiNgVTyqcuMSUy9
encrypted: true
---
# Monetization and costs

In the white paper, the protocol lays three rails for direct payment: a wallet for every author and publication, a division of revenue recorded in the agreement and carried out on the ledger, and the reader gate. Whether a publication uses them is up to its business model. Using the protocol also costs something, and an implementation can pay those costs for its users or leave them with the users. [White paper, section 8: Monetization and costs](https://polyphony.eth.link/monetization-and-costs)

## Monetization: the wallet, not yet the rest

The first rail is already there: every author and every publication has a Safe, and a Safe on the ledger can receive a payment directly, with no party in between. The other two are not built yet: no agreement records a division, and there is no reader gate. Every page Soul2Soul publishes is free to read.

## Costs: the developer pays

The developer pays for Pinata, Filebase, Filecoin, DRPC, Pimlico and Lit, with the keys built into the code. Lit is the expensive part: one cent per second of compute, or 10 to 20 cents to publish a new page. These costs make Soul2Soul a niche product.

## Roadmap

- **A first monetized publication.** A publication on Soul2Soul runs a monetization model on the three rails.
- **Their own services.** Authors and publications bring their own keys for IPFS and RPC services.
- **Away from Lit.** The press moves off Lit, and with it goes the largest cost.
