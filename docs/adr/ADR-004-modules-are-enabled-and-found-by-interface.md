# ADR-004 — author modules are enabled, and found by interface

Status: accepted · Domain: AUTHOR

## Context

A gate that holds an author Safe must find the author modules installed on it. The factory
that minted them is permissionless by design, so its per-Safe list holds proxies no Safe ever
used; a proxy is an address until the Safe adopts it. `NAME()` is a string any contract can copy,
so it names nothing. Oversight has to read adoption from a record only the Safe can write:
the enabled-module list.

## Decision

An author Safe enables its modules. A reader finds a module that implements ERC-165 by asking each
address on that Safe's enabled-module list `supportsInterface(roleId)` — `0xefb74036` for the drafts
role — and taking the one that answers true. `enableModule` is `onlySelf`, so the list is the Safe's
own statement of what it adopted, and it is the authoritative role index. The same rule covers the
records module.

It is not yet the rule for the publication module. `S2SPublicationModule` V1, V2 and V3 inherit
`Initializable` and `UUPSUpgradeable` and declare no `supportsInterface`, so the probe reverts on
every deployed publication module and a reader cannot read that revert as "no module here". A
reader that probes publication modules therefore asks for the id first and falls back to `NAME()`
when no candidate answers it. That fallback is recorded debt, not a design: it is deleted when a
publication module implementing the role id is deployed and every live publication has migrated to
it.

The interface id is a compile-time constant of the deployed contract, and it may never change
once published. A reader that has already decided on an id cannot be reached by an upgrade, so a
changed id makes every published module undiscoverable for good. `NAME()` survives as a
human-readable diagnostic and nothing discovers by it.

Enabling grants no execution power. Neither module calls `execTransactionFromModule`; each writes
its own storage and answers views. A proxy's implementation pointer is set at creation and moves
only through the Safe's own `upgradeTo`, so an enabled proxy cannot be repointed behind the
Safe's back.

## Alternatives rejected

- **Carry the module address in the content blob.** The blob is signed by the author's key while
  the module is adopted by the Safe. A pointer in the content lets a signed artifact name a
  module the Safe never installed, and makes every reader trust the writer instead of the ledger.
- **The factory index as authority.** `createDraftsModule(victimSafe)` from any account appends
  an entry, so the list contains proxies that Safe never created and never used. It is a lead for
  what to go and verify, never proof of adoption.

## Consequences

- An install is now two Safe self-calls: `enableModule(drafts)` and, once the records proxy
  exists, `enableModule(records)`.
- **The cutover is not free.** The modules deployed today, at the addresses `SPEC-author-cli`
  records, predate `supportsInterface`. A gate cannot resolve an unmigrated author Safe by role, and
  that Safe's drafts stay unreadable outside the gate until it adopts new modules. Accepted: the
  alternative is a name or a factory index, and neither proves adoption.
- The enabled list becomes security-relevant. Owners must check that the address they enable is a
  proxy over the published implementation, and they must be able to build `disableModule` with
  its linked-list predecessor — a module the Safe cannot disable is a permanent call surface.
- The id freezes the role's minimum surface forever. Adding a function to a role means publishing
  a new id, not editing the old one; the old id keeps answering from the old bytecode.
- A function outside the id cannot be discovered by role. `blocksOf` sits outside the drafts id,
  so a reader that needs it pins the implementation or tolerates its absence.
- Adoption keeps the Safe and replaces the module. A new proxy starts with empty storage; the
  drafts log is carried across by `absorb()`. Enabling the new module and disabling the old one is
  a Safe transaction either way.
