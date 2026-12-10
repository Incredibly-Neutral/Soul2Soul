# SPEC-author-cli — the headless authoring binary (`s2s author`)

> **Parent:** [SPEC-author](SPEC-author.md) — the authoring front door. Host siblings:
> [SPEC-author-nvim](SPEC-author-nvim.md) and [SPEC-author-vscode](SPEC-author-vscode.md) (the
> editor wrappers built against this spec's Binary API reference).
>
> **Type:** host specification — describes the `@s2s/author-cli` workspace package, the _headless
> binary_ host from [SPEC-author-hosts](SPEC-author-hosts.md) AD-1/AD-4. Implemented 2026-10-18.
>
> **Status:** IMPLEMENTED (scaffold + compile-clean + pure-part tests). Live-chain paths are
> exercised by hand only — see [Live execution notes](#live-execution-notes).
>
> **Origin:** joera direction on the SPEC-author-hosts binary ticket; command structure mandated as
> `s2s author <action>` with `--json` machine output for the Neovim plugin.
>
> **Multiple authors (2026-11-05, joera direction):** "cli should hold multiple authors — `author
new` / `author switch`, store pk + safe + pet name, switch by pet name". One install used to mean
> one identity (`S2S_PRIVATE_KEY` / config `privateKey`); the store below makes identities
> addressable and switches them with one command.
>
> **Nested config layers (2026-11-05, joera direction):** "config should be a schema of services, not
> a flat key list — a person is asked, per service, bring your own or take the default". The config
> file became one nested shape over the env, project, custom and defaults layers with
> dotted keys, `s2s setup` as the guided pass, and `privateKey` out of the registry (the author store
> owns it; a file copy still resolves, deprecated). See
> [Config file](#config-file-bring-your-own-infra).
>
> **The author contracts are installed by the CLI (2026-11-06):** the drafts module, the owner
> history module and its guard are deployed on Base, and putting them on an author Safe is this
> binary's job — `author new` installs after the key is filed, `author init` is the recovery path.
> The same install adds the author factory's records module, which holds the bio (`s2s author bio`,
> [the profile records](#the-author-profile-records-s2s-author-bio)). The author's name is the store
> key and the handle, never a record.
> See [Installing the author contracts](#installing-the-author-contracts).
>
> **The handle registry (2026-11-27):** an address can claim one unique handle in `S2SRegistry`
> on Base; `s2s author rename` is the command that changes it. The handle is the identity and the
> name is the store key; the records module holds the bio. `.s2s` is display only: no ENS, no DNS.
> See [the author rename](#the-author-rename-s2s-author-rename) and
> [SPEC-author-identity](SPEC-author-identity.md#the-handle-registry).
>
> **Module upgrades (2026-12-02):** an installed Safe can move its drafts, owner-history and
> records proxies to the factory's current implementations without changing address, via
> `s2s author upgrade`. The call is `upgradeTo(target)` per proxy, sent in the order drafts, owner
> history, records; each is proved by re-reading the EIP-1967 slot. `upgradeTo` is the empty upgrade:
> OZ 4.9.6's `upgradeToAndCall(impl, 0x)` forces the delegatecall and these implementations have no
> fallback. Records is skipped when its own factory has not approved the target. See
> [Upgrading the author modules](#upgrading-the-author-modules-s2s-author-upgrade).
>
> **Gateway-only provider credentials (2026-12-07):** the CLI holds no DRPC, Pimlico, Pinata or
> Kubo credential; the assisted-access gateway injects them. `bundler.url` and `paymaster.url`
> stay explicit, and a live session supplies `<gateway>/pimlico/rpc/<chainId>` for both roles.
> See [Config file](#config-file-bring-your-own-infra) and
> [Routing](#s2s-support-the-assisted-access-session).
>
> **Blank-slate rule (SPEC-author-hosts):** this package reuses **only** what already lives in
> `@s2s/soul2soul-shared`. It never imports `neutralpress`/`0xobsidian` internals; every runtime
> adapter is written fresh for node.

---

## The one-paragraph model

`s2s author <action>` is a node CLI that drives the same author flows neutralpress drives in the
Obsidian plugin — **upload, preview, publish, revoke** — plus **new** (fresh full publication
creation, which the other two hosts cannot express, SPEC-author-hosts AD-4). All pure orchestration lives
in `@s2s/soul2soul-shared` (the `authoring` module: note parsing, signed-content building, tag →
publication resolution, revoke path derivation, publication-safe deployment sequencing); the CLI
writes only the thin node adapters: a viem EOA signer, a permissionless Safe runner (Pimlico,
all-HTTP), a Kubo client, a LitService, a Filecoin storage client, and the env config. It is built
for the **Neovim plugin**: `--json` puts a single machine-readable JSON document on stdout; human
progress goes to stderr.

## Command surface

Top-level bin `s2s`; four groups: `author` (content actions on an existing
publication), `publication` (publication lifecycle; `pub` is an exact alias for this group on every
path), `config` (CLI settings), and `setup` (the
guided first-run pass over those settings — see [Config file](#config-file-bring-your-own-infra)).
The `signer` group is the fifth: a key that joins a Safe it did not create —
[SPEC-author-signers](SPEC-author-signers.md). The `drafts` group is the sixth: the active author
Safe's draft log — `s2s drafts list` reads it, `s2s drafts append` records a version, and
`s2s drafts fetch` / `s2s drafts pull` turn a row back into a note —
[SPEC-author-drafts](SPEC-author-drafts.md). The `works` group is the seventh: the curated list of
published works on that same Safe — `s2s works list` reads it (bare `s2s works` is the same read),
`works append` records a rendered note, and `works remove` drops a work by genesis or by note
([below](#the-authored-works-list-s2s-works)). The `support` group is the eighth: the
assisted-access session — `request` signs up with the gateway, `status` reports it, and `logout`
forgets it ([below](#s2s-support-the-assisted-access-session)).

```
s2s author new       <name> [--key <0x…> | --mnemonic <words>] [-s|--supported] [--json]                         # add an author identity whose name is its handle (activates it; installs the author contracts)
s2s author switch    <pet-name> [--json]                                                          # make a stored author the active one
s2s author list      [--json]                                                                     # stored authors, active one marked, pending swaps flagged
s2s author rm        <pet-name> [--force] [--json]                                                  # forget a stored author
s2s author info      [--json]                                                                     # author identity: pet name, then the Safe (predicted, no deployment)
s2s author address   [--json]                                                                     # alias of `author info`, action 'author.address'; vscode + nvim call it
s2s author init      [--json]                                                                     # deploy the Safe, install the author contracts, register the name (idempotent)
s2s author migrate   [--json]                                                                     # move an installed Safe onto the modules the current factory predicts
s2s author upgrade   [--dry-run] [--module <drafts|owner-history|records>] [--json]                 # upgrade the Safe's enabled modules to the factory's current implementations
s2s author bio       [<text>] [--clear] [--json]                                                  # read the bio; write it, or clear it with --clear
s2s works list       [--json]                                                                     # the active author Safe's curated list of published works
s2s works append     <note> [--publication <ens>] [--allow-plaintext] [--json]                  # render a note and record it (no offer, no draft)
s2s works remove     <genesis|note> [--publication <address>] [--json]                            # drop a work (by genesis or note), or one publication pair, from the list
s2s author rename    <new> [--check] [--registry <addr>] [--records <addr>] [--json]            # rename the author and its .s2s handle; the store entry moves
s2s author upload    <note> [--publication <ens>] [--allow-plaintext] [--json]                    # ipfs + pins + drafts append (no offer)
s2s author offer     <note> [--cid <cid>] [--publication <ens>] [--allow-plaintext] [--json]      # drafts append + on-chain offer only
s2s author preview   <note> [--publication <ens>] [--allow-plaintext] [--json]                    # ipfs + render of the publication's current version (Lit for a ciphertext version whose pinned action runs unsigned, else dev; no offer, no append, no gate)
s2s author publish   <note> [--publication <ens>] [--allow-plaintext] [--json]                    # all-in-one: upload + append + offer + render + pins; refuses an author whose append would be an offer
s2s author revoke    <note> [--publication <ens>] [--json]                                        # on-chain retract + remove re-render
s2s upload           <note> [--publication <ens>] [--allow-plaintext] [--json]                    # ipfs + pins + drafts append (no offer)
s2s offer            <note> [--cid <cid>] [--publication <ens>] [--allow-plaintext] [--json]      # drafts append + on-chain offer only
s2s preview          <note> [--publication <ens>] [--allow-plaintext] [--json]                    # ipfs + render of the publication's current version (Lit for a ciphertext version whose pinned action runs unsigned, else dev; no offer, no append, no gate)
s2s publish          <note> [--publication <ens>] [--allow-plaintext] [--json]                    # all-in-one: upload + append + offer + render + pins; refuses an author whose append would be an offer
s2s revoke           <note> [--publication <ens>] [--json]                                        # on-chain retract + remove re-render
s2s signer add       <safe> [--name <pet-name>] [--key <0x…> | --mnemonic <words>] [--emit <path>] [--emit-batch <path>] [--json]   # file a key and propose it as one owner of a deployed Safe
s2s signer propose   --file <call.json> [--json]                                                  # post a call written by `signer add --emit`, signing as an owner
s2s signer rotate    [--name <pet-name>] [--key <0x…> | --mnemonic <words>] [--json]             # swap this machine's key on its Safe, threshold untouched
s2s signer queue     [--json]                                                                    # unexecuted proposals, oldest nonce first, and what this key owes
s2s signer confirm   <safeTxHash> [--no-execute] [--self-paid] [--json]                          # sign a queued proposal, then execute it at the threshold
s2s publication list [--name <ens>] [--json]                                                     # recorded publications and where they live
s2s publication new  <name> [--repo <owner/repo>] [--branch <b>] [--author <addr>...] [--owner <addr>...] [--supported] [--json]
s2s publication manifest get [--name <ens>] [--json]                                              # the pin this publication renders, and whether the manifest module carries it
s2s publication manifest set <version> [--force] [--name <ens>] [--json]                          # move the pin (one userOp from the publication Safe)
s2s publication update [--name <ens>] [--repo <owner/repo>] [--branch <b>] [--json]               # rebuild the content config and repin its `config` record (one userOp from the publication Safe)
s2s publication owners [add <address>] [--threshold <n>] [--name <ens>] [--json]                      # the owner lists on Base and mainnet; add one on Base (one userOp from the publication Safe)
s2s publication pending [--name <ens>] [--json]                                                   # the publication module's pending offers, first 1000
s2s publication accept  <offer> [--name <ens>] [--json]                                            # admit the Nth pending offer, or the named genesis (one userOp from the publication Safe)
s2s publication agreed [--name <ens>] [--json]                                                     # the agreements in force, first 1000
s2s publication publish <n> [--name <ens>] [--json]                                                # republish the manuscript of row n and the listing pages its ripples touch
s2s setup            [--accept-defaults] [--json]                                               # guided first-run config: keep the defaults or paste your own
s2s config set       <key> <value> [--local] [--json]                                             # write a config value
s2s config get       <key> [--json]                                                               # effective value for a key
s2s config unset     <key> [--local] [--json]                                                     # remove a key from the file
s2s config list      [--json]                                                                     # all effective values (secrets masked)
s2s config path      [--local] [--json]                                                           # print every config file location
s2s support request  [--url <origin>] [--json]                                                    # sign an EIP-712 signup, store the session token, mark the author supported
s2s support status   [--json]                                                                     # gateway url, Safe, chain, expiry and support marker (never the token)
s2s support logout   [--json]                                                                     # remove the stored token, expiry and support marker
s2s drafts list      [--json]                                                                     # the active author Safe's drafts, read from the module it adopted
s2s drafts append    <genesis> <cid> [--json]                                                     # record a version on that log (a Safe transaction)
s2s drafts label     <genesis> <label> [--json]                                                   # name a draft after the fact (a Safe transaction)
s2s drafts fetch     <order|genesis> [--out <path>] [--stdout] [--force] [--json]                 # one draft, decrypted, as a note
s2s drafts pull      <folder> [--force] [--json]                                                  # every draft in the log as a note in <folder>
```

The five bare forms are the same commands as their `s2s author <verb>` counterparts: same
positional, same flags, same run. The `s2s author <verb>` form stays canonical — the author
group help lists it and the editor plugins call it.

The **upload ↔ offer split**: `upload` signs, uploads to Kubo, fires the pinning
legs, writes `genesis`/`author` back, and appends the CID to the author Safe's
drafts log — but **never makes an offer**. `author`
in that frontmatter is the **author Safe** as a bare `0x…` address, not the signing EOA — the same
value the signed item carries in `public.author`, so note and item cannot drift;
`author` sits inside the EIP-712 signing view, so it is part of `genesis`. The on-chain
`makeOffer` is the separate **`offer`** step, which takes the `cid` that `upload`
reported (`--cid`) and the note's stable on-chain identity (frontmatter `genesis`, else
`content_id`, mirroring neutralpress' revoke genesis resolution). `upload` also writes the
CID it just produced into the frontmatter as `cid`, so `offer` works with no flags
after an upload; `--cid` overrides. `publish` remains the
one-shot convenience that does upload + offer + prod render + pins together.

**`upload` does not resolve the publication on-chain.** The publication contributes only its
name (the `subdomain` label of the ENS name, derived locally), so an upload succeeds for a
publication that has not been created yet or whose ENS name has no address record. Only
`offer` / `publish` / `revoke` (and the Filecoin durability leg) resolve the Safe and its
modules. The drafts append resolves nothing about the publication either: it takes the drafts
module off the author Safe's enabled list, which is this machine's own identity. The Filecoin leg
is the one deferred lookup: it runs after the pins, and a
publication it cannot resolve degrades to a warning rather than failing the upload.

Flags parse anywhere in the argv, and each action declares its own (see
`src/commands/*.ts`; shared ones in `src/commands/flags.ts`). Only these four are global:

| Flag                                 | Meaning                                                                                                                                                                                                                                                                                                         |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--json`                             | Emit the final result as JSON on stdout (Neovim contract). Always boolean — never consumes a value token. `--json=false` / `--no-json` mean human output.                                                                                                                                                       |
| `-h`, `--help`                       | Help for the current level (`s2s`, `s2s author`, `s2s author <action>`). The action level is rendered from that action's flag declaration.                                                                                                                                                                      |
| `--version`                          | Print `s2s v<version>` and exit 0.                                                                                                                                                                                                                                                                              |
| `-v`, `--manifest-version <version>` | Force the manifest document this run uses, e.g. `d.0.20`: every action CID and capability comes from that snapshot. It wins over **both** the protocol's current document and the publication's `manifest_version` pin. A publication pinning a different version is still reported on stderr, then overridden. |

The manifest a run uses is otherwise the publication's: a publication pins a version on its records
module, and a release reaches it only when that pin moves, so the current document may name a
different version's action CIDs. `--manifest-version` steps outside that: the forced document is
what `manifestFor` answers for every command, and the encrypt/decrypt leaves are read from it too
(the config/env leaves still win over the document).

An action that needs the context may declare `validate(args)`: it runs only on the context
dispatch path, not for store or signer commands, after strict parsing and before `prepareGateway`
and `buildContext`. A throw exits 2 before any deployment.

Everything else is per-action, and an undeclared flag is a **usage error (exit 2)**, not a
silent no-op:

| Flag                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Declared by                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| `--publication <ens>`  | Target publication ENS (`name.soul2soul.eth`). Defaults to the first `--s2s` publication tag in the note's frontmatter, else the first usable `publications` frontmatter entry.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | upload, offer, preview, publish, revoke       |
| `--cid <cid>`          | Explicit content CID. Defaults to the `cid` the last `upload` wrote to the note's frontmatter; a usage error if neither is present.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | offer                                         |
| `--allow-plaintext`    | Accept a plaintext write the encryption downgrade guard refuses: the note says `encrypted: false` while the previous revision of the same identity (`genesis`, else `content_id`) was encrypted, could not be read to check, or cannot even be located because the frontmatter records no `cid`. It skips only that guard — offer's "note says `encrypted: true`, anchored item is plaintext" refusal and its refusal of a stored body that is not JSON ciphertext still apply.                                                                                                                                                                                                                              | upload, offer, preview, publish, works append |
| `--repo <owner/repo>`  | Dev repository of the publication. Given as a flag or as an answer it is validated and normalized to `https://github.com/<owner>/<repo>`; a `/tree/<branch>` in either route only seeds the branch default and is not stored. Absent on a TTY it is asked for (`dev repository [https://github.com/Joera/website-starter]:`), with that starter as the suggested answer and enter taking it. The input accepts a bare `owner/repo`, a `git@github.com:<owner>/<repo>` scp remote, or a `github.com/<owner>/<repo>[/tree/<branch>]` URL in any host case (trailing slash allowed); a trailing `.git` is stripped, and a bare owner containing `@` or `:` is rejected. Without a TTY, absent is a usage error. | publication new                               |
| `--branch <b>`         | Default render branch. Absent on a TTY it is asked for (`render branch [<default>]:`), with the branch the repo URL names (else `main`, or `demo` for the starter) as the shown default; enter keeps it. Without a TTY the same default is used, not an empty string.                                                                                                                                                                                                                                                                                                                                                                                                                                        | publication new                               |
| `--author <addr>,...`  | Initial author whitelist; defaults to the **author Safe** (`s2s author info`) — never the EOA. Repeatable (or comma-separated).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | publication new                               |
| `--owner <addr>,...`   | Publication Safe owner; repeatable (or comma-separated). Defaults to the author Safe, so the default shape is EOA → author Safe → publication Safe.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | publication new                               |
| `--supported`          | Ask the gateway for a paymaster session for the **new publication Safe**, one per chain, and create through it. `gateway.url` is required; the routed endpoints win over explicit `bundler.url` / `paymaster.url`; a refused signup is fatal before the first userOp. The session is transient: minted, used through the runners, discarded — the **publication** session is never stored (never written to `gateway.*`); the only gateway write a run can still make is the pre-existing background refresh of a supported stored author, which stores an author session.                                                                                                                                   | publication new                               |
| `--local`              | Target the project config file (`.s2sconfig.json`) instead of the custom one (`~/.config/s2s/custom.json`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | config set, unset, path                       |
| `--url <origin>`       | Gateway origin to use for this signup instead of `gateway.url`. An http(s) origin; any path is dropped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | support request                               |
| `--accept-defaults`    | `setup`: ask nothing, write nothing, keep every provided default (the no-TTY path).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | setup                                         |
| `--owner <addr>,...`   | (new) Initial Safe owners; defaults to empty (single initial signer).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `--threshold <n>`      | (publication owners add) Threshold after the add. Defaults to the current threshold, and must be within `1..owners+1`; anything else is a usage error naming the range.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `--key <0x…>`          | (author new) Private key to store. Without it the key is read from stdin when stdin is not a TTY (`echo 0x… \| s2s author new zomi`); with neither, a fresh phrase is generated (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--mnemonic <words>`   | (author new) BIP39 phrase to restore from — the key is derived at `m/44'/60'/0'/0/0`. A piped line that is not a single `0x…` word is read as a phrase too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `-s`, `--supported`    | (author new) Ask the gateway for paymaster support for the new author's predicted Safe before the contracts install: the signup stores the session and marks the row supported, and the deploy then runs routed through the gateway. A failed request warns, reports `requested: false`, and the install continues without a session: it is skipped unless an explicit `bundler.url` supplies one.                                                                                                                                                                                                                                                                                                           |
| `--clear`              | (author bio) Delete the `bio` record instead of writing it; a `<text>` positional alongside it is a usage error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--check`              | (author rename) Report whether `<new>` is available and why not; sends nothing. Any spelling may be checked.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `--registry <address>` | (author rename) Registry address to use instead of `contracts.registry`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `--records <address>`  | (author rename) Records module to name at registration. It must have code; the registry writes it as given.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

### Config file (bring-your-own infra)

The `config` group writes a JSON config file that supplies any setting the env surface can — the
"bring your own infra" answer: point the CLI at your own Kubo, your own pinning, your own RPC.
No private key or RPC endpoint is required to run it: it is dispatched by `cli.ts` **before**
`buildContext`, so you can configure the CLI from a completely unprovisioned machine.

**The same nested shape in every layer**, differing only in precedence. A layer carries only what
it sets; nothing is ever copied down into a file:

| Layer    | Location                                                                                  | Written by                              |
| -------- | ----------------------------------------------------------------------------------------- | --------------------------------------- |
| env      | process env + `~/.config/s2s/.env`, `./.env` (`lib/env.ts`, mode `0600` for the user one) | by hand                                 |
| project  | `./.s2sconfig.json` (cwd)                                                                 | `s2s config set --local`                |
| custom   | `~/.config/s2s/custom.json` (`XDG_CONFIG_HOME` honored, mode `0600`)                      | `s2s setup`, `s2s config set` (default) |
| defaults | `defaults.json`, shipped next to the binary; `S2S_DEFAULTS_FILE` overrides the path       | the package                             |
| builtin  | `BUILTIN_FILE_CONFIG` in `core/configschema.ts`                                           | the source                              |

The order is **env > project > custom > defaults > builtin**, and `core/config.ts` is the
only merger — every command reads its settings through one `loadConfig()`. The builtin floor is
what makes "no configuration at all" a working state (public IPFS gateway, public Filecoin RPC,
`prod`). A missing or unreadable defaults file is not an error: the floor alone still yields a
usable config.

The nested shape, one section per service:

```json
{
  "environment": "prod",
  "pinning": {
    "pinata": { "provider": "pinata", "url": "gateway.example" },
    "filebase": { "provider": "filebase", "key": "…" }
  },
  "ipfs": { "kubo": { "provider": "kubo", "url": "gw.example" } },
  "rpc": {
    "alchemy": { "key": "…" },
    "infura": { "key": "…" },
    "custom": { "l1": ["…"], "l2": ["…"] }
  },
  "bundler": { "url": "…" },
  "paymaster": { "url": "…" },
  "filecoin": { "chain": "mainnet", "rpcUrl": "…", "sessionKeyFile": "…" },
  "safeTx": { "url": "https://safe-transaction-base.safe.global", "key": "…" },
  "lit": {
    "accountKey": "…",
    "usageKey": "…",
    "encryptActionCid": "Qm…",
    "decryptActionCid": "Qm…"
  },
  "ens": { "registry": "0x…" },
  "github": { "token": "…" }
}
```

- **Sections are services**, not flat keys, because a machine owner is asked one question per
  service: bring your own, or accept the provided default. `pinning` and `ipfs` are **label maps**
  — an operator may pin to several providers and read through several gateways at once — while
  `paymaster`, `bundler`, `filecoin`, `lit`, `ens`, `github` are singletons (`rpc` is a singleton
  holding the named key providers).
- **The gateway holds four credentials; the file does not.** `rpc.drpc.key`, `paymaster.key`,
  `pinning.pinata.key` and `ipfs.kubo.key` are not leaves of this surface: the assisted-access
  gateway injects the upstream secrets, so `S2S_DRPC_KEY`, `S2S_PIMLICO_KEY`, `S2S_PINATA_JWT` and
  `S2S_KUBO_TOKEN` set nothing. The rest stay user-supplied for one of two reasons:
  `pinning.filebase.key`, `rpc.alchemy.key`, `rpc.infura.key`, `rpc.custom.*`, `safeTx.key`,
  `filecoin.*`, `lit.*`, `github.token` and `gateway.token` have no gateway route, while
  `ipfs.kubo.url` and `pinning.pinata.url` are public read hosts, not credentials.
- **Merge rules differ by kind.** A label entry merges **field by field** while the provider stays
  the same: a custom `pinning.filebase.key` keeps the lower layer's `provider`, and a lone
  `ipfs.kubo.url` keeps every other field the layer below supplies — an absent field is
  **omitted**, never blanked, so `config set pinning.pinata.url …` changes only that URL.
  Naming a **different** provider replaces the entry whole (a Filebase token means nothing to a
  pinning service); provider identity is the _only_ isolation rule, and a credential is inherited
  within a provider, never across one. A singleton merges field by field (a custom `safeTx.key`
  keeps the default `safeTx.url`); a list is **replaced**, never concatenated. Entries are copied,
  never aliased, so one `loadConfig` call's env can never leak into the next.
- **Two ERC-4337 endpoints, two leaves, and a session that can stand in for both.**
  `bundler.url` is the bundler and `paymaster.url` the paymaster. Each URL is its own escape hatch,
  resolved independently: `bundlerUrl = bundler.url ?? pimlico`, `paymasterUrl = paymaster.url ??
pimlico`. There is no local Pimlico key to derive them from. When a role has no explicit URL, a
  live gateway session supplies `pimlico` as `<gateway>/pimlico/rpc/<chainId>`, because the gateway
  injects the upstream secret; an expired session, or one bound to another
  Safe, supplies neither. An explicit bundler with no session and no `paymaster.url` therefore means
  **no sponsorship** (`paymasterUrl` undefined, the userOp runs unsponsored) — never "call the
  bundler as if it were a paymaster" — and an explicit paymaster URL never moves the bundler.
  Only the nested dotted shape is read; no file accepts the old flat keys.
- **Keys are dotted paths** into that shape, one-for-one with the registry in `core/configschema.ts`
  — `s2s config set pinning.filebase.key <token>`, `s2s config set rpc.custom.l1 https://a,https://b`,
  `s2s config unset bundler.url --local`. A map key is `*` in a registry path and concrete on the
  command line (`ipfs.kubo.url`). `s2s config list` shows the resolved set, `s2s config get <path>`
  one leaf; `s2s config path` prints the three file locations (custom, project, defaults)
  plus the two env-file paths, so a caller can see where each layer lives on this machine.
- **Secrets are masked** in `get`/`list` output (`maskSecret`), and a URL that carries a
  credential is masked per value — `https://bundler.example/rpc?apikey=********`, the endpoint
  stays readable. That applies to the label-map URLs too (`pinning.<label>.url`,
  `ipfs.<label>.url`), so a gateway carrying `?token=` is masked in `get`, in `list` and in the
  `setup` wizard's `[source: value]` preview. An empty leaf is **not** masked (there is nothing to
  hide, and `********` for it would invent a credential). `set --local` warns when either kind
  lands in the project file — commit risk; keep secrets in the custom file or gitignore
  `.s2sconfig.json`. List keys (`rpc.custom.l1`, `rpc.custom.l2`) accept comma-separated values and
  are stored as JSON arrays; enum keys (`environment`, `filecoin.chain`) are validated on write.
- **`entryPoint` has no file home.** It is `S2S_ENTRY_POINT` + the builtin `0.7` and nothing else:
  a value in a file would be written and never read, so `config set entryPoint` / `unset` is a usage
  error naming the env var, while `config get entryPoint` still resolves (the merge is the same one,
  `ENV_ONLY_FIELDS` in `core/configschema.ts`).
- **`config unset` writes a tombstone when a delete would not take.** Removing a leaf from the
  target file only changes the answer if that file held it; when the value would come straight back
  from a layer the user cannot edit (`defaults.json`, the compiled-in floor) the
  write is an explicit `null` instead, which the merge reads as "unset" and applies above every file
  layer and below the env (a file cannot silence an env var). The result says so:
  `tombstone: true`. A marker is per leaf and per layer: a real value in a _higher_ file beats a
  marker below it, and a marker on a label does not wipe a sibling the higher layer sets.
- **A tombstone only suppresses layers BELOW it, so `unset` refuses to write one when a HIGHER
  layer wins.** If the winning source is the env, or the project file while the target is the
  custom one, a `null` in the target would change nothing while the result claimed the value was
  gone — for a secret that is a false "I removed it". The command warns naming that layer and the
  edit that would work (`unset S2S_GITHUB_TOKEN` here, or `s2s config unset <path> --local` in the
  project file), writes no marker, and reports `suppliedBy: 'env' | 'project'`. A duplicate the
  target itself holds is still deleted (that delete cannot touch a higher layer). Same rule as
  `unset privateKey`, and it never creates a file just to say "nothing to do".
- **No path segment may be `__proto__`, `prototype` or `constructor`.** They are rejected as a
  label (so `config set ipfs.__proto__.url …` is a usage error, not a write to
  `Object.prototype`), and the path walkers only follow own properties.
- **`privateKey` is not a key of this surface.** A signing key has one on-disk home (`authors.json`, the
  author store), one override surface (`S2S_PRIVATE_KEY`), and is created by `s2s author new` /
  picked by `s2s author switch`. `s2s config set privateKey …` is a usage error naming those two
  commands — a key in a committed `.s2sconfig.json` is a leak waiting for a `git add`, and written to
  the custom file it would silently lose to the active stored author anyway.
- **A file-layer `privateKey` still resolves — deprecated, below the store.** Installs that predate
  the store kept the key in a config file; they must keep signing. So
  `core/config.ts` honours it as the last resort: `S2S_PRIVATE_KEY` > project file > active stored
  author > custom file. `CliConfig.author.source` still reports `'env'` / `'project'` /
  `'store'` / `'user'` exactly as before — the custom file reports `'user'` — and when
  the winning key came from a file, one stderr warning names that file and the removal:
  `s2s config unset privateKey [--local]` for the writable layers.
  It is printed **once per file per process**; env and store keys are silent.
- **`config unset privateKey` works, and must.** It is the reverse of the fallback: it removes the
  key from the target file (custom, or the project file with `--local`), and writes nothing when the
  key is not there (an unset never creates an empty file). Result shape: `{ action: 'config.unset',
key: 'privateKey', file, local }`.
- **Read-only derived keys** are accepted by `get`/`list` but never stored: `eoa` (the signing
  account, derived from the key locally — no RPC), `author` (the active stored author's pet name,
  `null` when the key came from env or a file) and `safe` (that author's recorded Safe, `null` when
  it has not been predicted yet). The **author id is not the EOA**: it is the author Safe
  (`s2s author info`), counterfactual and therefore needing an L2 read.

### `s2s setup` (the first-run wizard)

`config set` is the durable, scriptable way to set one value; `setup` is the guided pass for
someone who does not know which keys exist yet. It walks the services in a fixed order — **pinning,
ipfs, rpc, filecoin** — and for each asks one question showing the value that is in
effect _and where it comes from_ (`custom: pi…abcd`, `defaults: …`, `builtin: …`,
`unset`). Enter keeps it; pasting replaces it.

- **It asks about pinning, ipfs, rpc and filecoin only.** Never `lit` or `ens` (fixed protocol
  values that ship in `defaults.json`), never `github` (resolved at publish time), never
  `privateKey` (the author store's job). The credentials the gateway injects
  (`pinning.pinata.key`, `ipfs.kubo.key`, `rpc.drpc.key`, `paymaster.key`) are not part of the
  surface, so the wizard cannot ask for them: it asks the Pinata gateway host, the Filebase token,
  the Kubo gateway URL, the Alchemy and Infura keys, and the Filecoin session-key file, chain and
  RPC URL. It does not ask for `paymaster.url` or the `rpc.custom.*` lists; those are set with
  `config set`.
- **It writes one file: the custom layer.** Pasted values go to `~/.config/s2s/custom.json`; the
  project file is never a wizard output (a project file is a deliberate override, not something
  dropped in the current directory), and defaults are never copied — accepting a default writes
  nothing. When a value lives under a map label, the implied `provider` is written alongside it so
  the custom entry reads on its own (the merge would fill it from the label either way). The
  `[source: value]` marker comes from the same resolution the rest of the CLI uses
  (`configValueSource`), so it names the layer the winning value actually comes from.
- **`--accept-defaults` asks nothing and writes nothing.** It is the answer for "I only wanted to
  see it": every provided default is kept, nothing is asked, outcome is silent — and it needs no
  TTY. A run on a non-interactive stdin (a pipe, CI, the editor plugin) without that flag does not
  block either: it warns that there is no terminal and keeps every default.
- **No key, no RPC, no bundler needed** — dispatched before `buildContext`, like the `config`
  group. Result: `{ action: 'setup'; written: string[]; kept: string[] }` (registry paths, so a
  script can see exactly what landed and what was left), with the human summary on stdout and
  progress on stderr.

### `s2s support` (the assisted-access session)

The gateway is the pimlico-proxy host the assisted-access path uses. This group is the session
half: it obtains a token for the active author Safe and keeps it in the config. It is dispatched
before `buildContext`, like `config` and `setup`, so it needs no Lit keys, publication, bundler or
RPC read. With a live session the rest of the CLI routes provider calls through it (below).

- **`request` signs up with the active author-store key.** It reads the active author's key and
  recorded Safe from `authors.json`; a missing author or Safe is a usage error naming `s2s author
new` / `s2s author address`. The chain is Base, `8453`. A successful signup marks that author row
  `supported: true`.
- **The signature is EIP-712 `Signup` in domain `{ name: 's2s-assisted-access', version: '1',
chainId }`** — no `verifyingContract`, because the gateway authenticates a Safe owner, not a call
  to one contract. The message is `{ safe: address, issuedAt: uint256, nonce: bytes32 }`;
  `issuedAt` is the current Unix time in seconds and `nonce` is 32 random bytes.
- **The request is `POST <url>/auth/signup`** with JSON `{ safe, chainId, signer, issuedAt, nonce,
signature }`. `--url <origin>` overrides the configured `gateway.url` for this run; both accept
  only an http(s) origin. The default is `https://pimlico.transport-union.dev`, supplied by the
  builtin layer so request works with no configuration.
- **A 200 stores the session in the custom config file**, mode `0600`: `gateway.url`,
  `gateway.token`, `gateway.expiresAt`, `gateway.safe`, `gateway.chainId`. It prints the Safe and
  expiry and never the token. Result:
  `{ action: 'support.request', url, safe, chainId, expiresAt, supported: true }`.
- **A non-200 prints the gateway's `error` and exits non-zero.** Nothing is stored and the author
  row is not marked. A 403 adds the hint that the signer is not an owner of the Safe and names
  `s2s author list` / `s2s signer add`. An unreachable gateway is its own error
  (`gateway_unreachable`). A 200 without `token` or `expiresAt` is treated as a signup failure, not
  a stored session.
- **`status` makes no network call.** It reports the stored url, Safe, chain, expiry, whether the
  expiry has passed, and whether the active author is marked supported:
  `{ action: 'support.status', url, safe, chainId, expiresAt, expired, supported }`.
  `url`/`safe`/`chainId`/`expiresAt` may be `null`; `expired` is `null` when no expiry is stored,
  and `supported` is `false` when the row is not marked. The token is never included.
- **`logout` removes `gateway.token` and `gateway.expiresAt`** from the custom file, clears the
  active author's `supported` marker, and keeps the url, Safe and chain. Result:
  `{ action: 'support.logout', file }`.
- **A provider command refreshes the session in the background.** When the active stored author is
  marked supported, holds a Safe and a usable key, and the config source is the store, any command
  that builds a context (and the `signer` group before it runs) first checks the stored session. A
  missing, expired or wrong-Safe session is replaced by a fresh signup (same EIP-712 request, 8 s
  timeout) before the command proceeds. An existing valid session makes no request. A failed
  refresh warns `paymaster support session not refreshed … run 's2s support request'` and the
  command continues unsponsored; it never fails the command. That check is why a supported author
  does not have to re-run `request` when the token lapses. Author-store commands `author switch`,
  `list` and `rm` stay offline; `author bio` and `author rename` prepare because they read and
  write on chain.
- **`author new -s` asks before it installs.** The run predicts the Safe, signs up for that Safe,
  stores the session and marks the new row supported, then runs the contracts install routed
  through the gateway, so the first userOp it sends is the Safe's own deployment. That is why the
  gateway accepts a Safe with no code. A refused or unreachable signup warns, reports
  `support.requested: false`, and the install continues without a session, so it is skipped
  unless an explicit `bundler.url` supplies one; the author is created either way.
  A Safe that is already deployed is still owner-checked on every userOp, so `-s` grants no
  ownership. The install reloads the config after the session is stored and installs as the new
  identity, so the deploy carries the new author's token and never one recorded for another Safe.

The leaves are ordinary registry entries, so `config set gateway.url …`, `config get
gateway.expiresAt` and the merge precedence apply. The env names are `S2S_GATEWAY_URL`,
`S2S_GATEWAY_TOKEN`, `S2S_GATEWAY_EXPIRES_AT`, `S2S_GATEWAY_SAFE` and `S2S_GATEWAY_CHAIN_ID`.
`gateway.token` is a secret and is masked wherever config values are rendered. `gateway.safe` is
**hidden**: `config get` returns no value and `config list` omits it, because the Safe is session
state, not a preference; `support status` is the command that reports it.

**Routing.** When `gateway.url` and a non-expired `gateway.token` are both present, the calls the
CLI builds for Pinata, Kubo and Glif Filecoin move under that origin, and every routed request
carries `Authorization: Bearer <gateway.token>` — except a gateway `/auth/signup` POST, whose
authentication is the signed body alone (stamping a stored session there could mint the new
session for the wrong Safe), and except an explicit `Authorization` on a
`<gateway>/pimlico/rpc/<chainId>` request, which is a per-run session for another Safe (or another
chain) and is kept as sent. On every other gateway-origin route an explicit header is replaced by
the session bearer. There is no provider credential to carry:
`rpc.drpc.key`, `paymaster.key`, `pinning.pinata.key` and `ipfs.kubo.key` are not settings of this
CLI, because the gateway injects the upstream secret. An explicit URL always stays direct, Pimlico
or not, and wins over the session; the session supplies the Pimlico endpoint only for an
ERC-4337 role with no explicit URL. The one exception is `publication new --supported`, which
routes **both** ERC-4337 roles for the publication Safe to `<gateway>/pimlico/rpc/<chainId>` and
wins over explicit `bundler.url` / `paymaster.url`, because the create's userOps come from that
Safe and must carry its session — the flag's own paragraph says why. Without a live session a
Pinata or Kubo write has no
credential and fails, and the error names `s2s support request`. A session whose `gateway.safe`
names a different Safe than the active stored author is not used, even when the refresh could not
run — a token minted for one identity must not sign another's traffic. When either Safe is unknown
the session is used, which is what every pre-marker install did.

| from                                                        | to                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `pinning.pinata` (upload and pin-by-hash)                   | `<gateway>/pinata/pinning/…`                                                    |
| `ipfs.kubo` writes                                          | `<gateway>/kubo/api/v0/…`                                                       |
| `filecoin.rpcUrl`, when it is a Glif endpoint               | `<gateway>/filecoin/rpc/<chainId>`                                              |
| an explicit `bundler.url` / `paymaster.url`, Pimlico or not | stays direct; wins over the session, except under `publication new --supported` |

Only those endpoints move. Apart from `publication new --supported`, every explicit URL stays
direct, Pimlico or not: an RPC URL from `rpc.custom.*`, `bundler.url`, `paymaster.url`, a non-Glif
Filecoin RPC, Filebase and `safeTx.url` are used as given, and the session does not override them. The Safe Transaction Service is read
with GETs, and the gateway accepts POST only, so reads cannot go through it. The Filecoin chain id
is 314 for mainnet and 314159 for calibration, taken from the Glif URL when it names one and from
`filecoin.chain` otherwise. The Filecoin direct-signer path (`init(chain)`) takes no RPC URL and
stays direct.

Pinata's pin-by-hash request goes to the gateway, but its `sourceIpfs.apiUrl` is the configured
public Kubo gateway (`<ipfs.kubo.url>/api/v0`), not the assisted-access gateway: Pinata fetches
that URL server-side without the session bearer. When no Kubo URL is configured, `sourceIpfs` is
omitted.

The Kubo host itself does not move. `ipfs.kubo.url` stays the read host, and it is what a
publication records as `dataGateway`; the session host is only the write route.

A 401 from the gateway is `gateway_unauthorized`, naming `s2s support request`: the session expired
or was revoked, and retrying cannot fix it. The exception is a Pimlico route request that carried
its own explicit authorization: that 401 is the gateway's answer about that session, so its words
are surfaced instead of advice that renews the stored author session. No error or log line prints
the token.

### The author store (several identities)

One install holds many authors. `~/.config/s2s/authors.json` (`XDG_CONFIG_HOME` honored; a blank
value falls back to `~/.config`) is written mode `0600`, atomically (tmp + rename, the same write
`core/configfile.ts` uses):

```json
{ "active": "zomi",
  "authors": { "zomi": { "privateKey": "0x…", "safe": "0x…", "supported": true,
                        "contracts": { … } },
               "work": { "privateKey": "0x…", "safe": null } } }
```

- **Pet name** is the key of an insertion-ordered map. Shape
  `/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`, max 64 chars. Names are unique **case-insensitively** (`Zomi`
  is refused when `zomi` exists), and one private key belongs to exactly one pet name — the same
  identity under two names would be two rows that can never diverge.
- **`active`** names the author whose key the CLI signs with. `null` — or a name that is no longer
  in the file — means no stored author is active.
- **`author new` activates** the author it creates: adding an identity is a switch. A duplicate
  name or a key already filed under another name is a usage error.
- **No key given → generate a phrase.** `s2s author new zomi` with no `--key`, no `--mnemonic` and
  nothing piped on stdin generates a 12-word BIP39 phrase (128 bits) and derives the key at
  `m/44'/60'/0'/0/0`: the common intent is "give me an identity", not "I have a key to file", and a
  phrase is what a person writes down and any wallet imports. **The store keeps the derived key,
  not the phrase** — the env layer, the project config and every signing path speak keys, so a
  phrase there would be a second secret protecting the same thing. The phrase is echoed once (a
  `mnemonic :` line in the human result; `mnemonic` plus the derived `privateKey` in `--json`,
  because a script may want either to back up) and is otherwise only in the store, which is 0600.
  Restoring from an existing phrase is the mirror case: `--mnemonic "word …"`, or pipe the words
  and they are told from a hex key by shape. A key or phrase the caller supplied is never echoed
  back — it is already theirs.
- **`author rm`** of the active author moves `active` to the first remaining author (file order), or
  to `null` when the store empties. Removing a non-active author leaves `active` alone. An unknown
  name is a usage error listing the known ones. A row a pending `signer rotate` depends on — the row
  such a replacement names, and the pending row itself — is refused with `rotation_pending` and a
  message naming `signer rotate`, because either row may be the only stored copy of a key that owns
  the Safe (the old one) or that the queued swap adds (the new one); `--force` removes it anyway,
  for a swap that can no longer execute, and warns that the chain is then the only record of who
  owns what. See [SPEC-author-signers](SPEC-author-signers.md).
- **Precedence for the signing key:** `S2S_PRIVATE_KEY` env > project config `privateKey` > active
  author's key > `privateKey` in a config file > undefined. The store therefore sits _above_ the
  custom file (a deliberate `author switch` must beat a leftover default) and _below_ the env and
  project layers. The two file layers still resolve but are **deprecated** — see
  [Config file](#config-file-bring-your-own-infra) for the one-time warning and removal.
  `CliConfig.author` reports which layer won, with the pet name and the stored Safe only for the
  store layer. `signer confirm` signs with this order. `signer rotate` retires a row: the row for
  that Safe whose key is an owner (active row first), else the effective key above filed as a row
  for that Safe; a row whose key is not an owner is a stale row and a refusal. The effective key
  signs the swap whenever it is an owner, which is a separate question from which key is retired.
  See [SPEC-author-signers](SPEC-author-signers.md).
- **The env shadows the store, loudly.** When `S2S_PRIVATE_KEY` is set and the active stored author
  holds a different key, `buildContext` warns on stderr — `S2S_PRIVATE_KEY overrides active author
'zomi'` — because a shell export silently overriding `author switch` is invisible in every
  result otherwise. stderr only: stdout still carries exactly one document.
- **Safe derivation and write-back.** `author new` writes the record first, with `safe: null`, then
  predicts the author Safe for the key it was given (same `s2s_${eoa}` salt as `author info`) and
  writes that back. The order is deliberate: prediction is a network read, and an interrupted or
  slow one must not cost the key the user just pasted. The endpoint comes from
  `buildRpcEndpoints(config).L2[0]` — the same public → Alchemy → Infura fallback chain every other
  author path uses, _not_ the explicit `rpc.custom.l2` list, which is usually empty. A failed read (or the
  genuinely empty list) leaves `safe: null` and warns instead of failing: the key is the
  irreplaceable part, the Safe is re-derivable. `author info` and `author init` write the Safe back when the
  signing key came from the store and the stored value is missing or different, so `author list`
  and `author switch` can report the identity offline (no RPC, no bundler).
- **`supported`** — optional, per author: `true` once the user asked for paymaster support
  (`s2s support request`, or `s2s author new --supported`). Absent means never asked, and the
  background refresh does nothing without it. `s2s support logout` clears it, so the refresh
  cannot immediately re-mint a token the user asked to drop.
- **`contracts`** — optional, per author: the addresses the install produced (drafts proxy,
  owner-history proxy, guard). Absent on an author filed before the contracts existed;
  `s2s author init` fills it. It records what was installed, it does not prove adoption — adoption
  is the Safe's enabled-module list and guard slot, see
  [Installing the author contracts](#installing-the-author-contracts).
- **No context needed.** The four store actions are dispatched by `cli.ts` _before_ `buildContext`
  (the `config` group's contract): no private key, no RPC, no bundler, no Lit keys. Every other
  `author` action still builds a context.

### The publications store

`~/.config/s2s/publications.json` (`XDG_CONFIG_HOME` honored; a blank value falls back to
`~/.config`) holds what `s2s publication new` created. It is written mode `0600`, atomically
(unique tmp + rename), under the same store lock the author store uses:

```json
{
  "v": 1,
  "publications": {
    "blog.soul2soul.eth": {
      "name": "blog.soul2soul.eth",
      "safe": "0x…",
      "recordsModule": "0x…",
      "publicationModule": "0x…",
      "authors": ["0x…"],
      "owners": { "l1": ["0x…"], "l2": ["0x…"] },
      "repo": "owner/repo",
      "branch": "main",
      "configCid": "bafy…",
      "feed": "0x…",
      "createdAt": "2026-…"
    }
  }
}
```

- **Keyed by the full ENS name.** Two publications under one author are told apart by the name the
  chain knows. `publication list --name` accepts the spelling the user typed — exact, any case,
  with or without the `.soul2soul.eth` suffix.
- **Reads are tolerant.** A missing, unparsable or malformed file is an empty store, and a row this
  build cannot read is skipped rather than guessed at, so `publication list` still lists the rest.
- **A write replaces the row whose name matches case-insensitively**, keeping the stored key's spelling,
  so `Blog.soul2soul.eth` and `blog.soul2soul.eth` cannot become two rows. The insertion order of the
  other rows is kept.
- **A future version is refused.** `upsertPublication` reads `v` first: a file whose version is not
  `1` fails with `store_version` rather than being rewritten as v1, because the rows this build
  cannot read would be dropped.
- **No context needed.** `publication list` is a store command, dispatched before `buildContext`:
  no private key, no RPC, no bundler. `--name` that is not recorded is a usage error, not an empty
  answer.

### Creating a publication (`s2s publication new`)

`new` runs one kind-factory flow (`core/publication-create.ts`). The twin Safes are derived from one
salt and checked equal on L1 and L2; the subdomain is registered on L1. Both modules are then
created on L2 through the one V0_1 factory: `createModule` for records, then for publication, the
author whitelist travelling as that call's params. The L2 runner stays on the fresh account until
both creates are sent, because the first userOp carries the initCode that deploys the salted Safe.

`moduleOf` is the authority afterwards: both kinds are polled until the factory answers, and a
recorded address that contradicts `moduleAddress` is an error before anything is enabled. Both
modules are then enabled on the Safe in one batch. The records module takes name, config, repo,
branch and feed. The author Safe is then added on L2 with threshold 1 while the EOA still owns the
Safe, and the EOA is removed with `removeOwner(predecessorOf(owners, eoa), eoa, 1)`. Handover is the
last write, because the EOA can no longer sign for the Safe once it is off the owner list; the final
L2 owner list is exactly `[authorSafe]`, and `owners.l1` stays `[eoa]`.

No `--owner` means the author Safe is the default owner, so the default shape is EOA → author Safe →
publication Safe. `--owner` names that one author Safe; more than one is a usage error, because the
handover leaves one contract owner and any other would have to be an EOA that could still sign. The
created row is written to the publications store; a row already filed under that name in any case is
replaced, with a warning on stderr.

`--supported` changes where the userOps are paid for, not what the flow writes. The session a
machine holds belongs to its **author** Safe; the create sends from the **publication** Safe, so
reusing it is refused as `sender mismatch` at the first L1 userOp. The flag therefore mints one
session for the predicted publication Safe per chain: a resolved `gateway.url` must exist — the
builtin default counts, and only an explicitly empty one is a usage error naming `gateway.url` —
both chains route their bundler and paymaster to `<origin>/pimlico/rpc/<chainId>`, and explicit
`bundler.url` / `paymaster.url` are overridden. Both twins are predicted first and must be equal
before any signup. The signups run for chain 1, then 8453, and each token is attached to that
chain's runner; a refused signup is fatal before the first userOp, naming the chain and the
gateway's words. The **publication** session is transient: minted, used through the runners,
discarded — it is never written to `gateway.*` and never replaces the stored author session. The
one gateway write a `new` run can still make is the pre-existing background refresh of a supported
stored author, which mints and stores an author session for the author Safe and leaves the
publication session alone.

`--repo` is required off a terminal: absent there, the command is a usage error before anything is
built. A `--repo` flag is parsed before the context is built and normalized to
`https://github.com/<owner>/<repo>`; a bad one is its own usage error naming the value and the
accepted forms. A trailing `.git` is stripped and a `git@github.com:<owner>/<repo>` scp remote is
accepted; a bare owner containing `@` or `:` is rejected. On a TTY the dev repository is asked
first (`dev repository [https://github.com/Joera/website-starter]:`); enter takes that starter, a
bare `owner/repo` is normalized to `https://github.com/<owner>/<repo>`, and an answer that does
not parse re-asks with `not a GitHub repository` in the question, with three bad answers raising
its own usage error.
Ctrl-c or a closed stream aborts: it is not taken as enter. A `/tree/<branch>` in either route only
seeds the render-branch default; the stored repo never carries the suffix, so the branch is stored
once. The render branch is asked next (`render branch [<default>]:`), with that seed as the shown
default, else `main` — the starter shows `demo`; enter keeps it. Off a TTY the same default is used,
so a script and a human render the same branch. A given `--branch` skips its question.

### The publication's manifest pin (`s2s publication manifest`)

A release reaches a publication only when that publication's own `manifest_version` record moves.
Every render reads the record from the publication's records module, and a publication that pins
nothing runs the protocol's live document; so 0.1.4, or a dev build like `d.0.24`, is invisible to a
publication until its pin names it. The records module is `onlySafe`, so the sender must be the
publication Safe: the author Safe cannot move the pin of a Safe it does not own, and no other CLI
path writes this key. The Safe app pins it once at creation (`buildManifestVersionBatch`), and
`s2s release` only prints the calldata for a publication's owners to execute.

`get` resolves the publication on chain (`resolvePublicationSafe` on L1 with `ensRegistry`, then
`resolvePublicationModules` on L2), reads `getRecord('manifest_version')`, and asks the manifest
module whether it carries that version. Its own code runs no runner and writes nothing, but `get` is
a context command: the process builds the context and an EOA runner, so it needs `S2S_PRIVATE_KEY`
and both RPCs like any other. `document` is what the publication runs, not what this run was forced
to: with `--manifest-version` and no pin, it is the live version read from the manifest module with
no version argument, because the forced snapshot is not the live document. The pin is not read
from or written to the publications store — the chain is the truth, and a local copy would go stale
the moment another owner moved it. `set` opens one base runner for the publication Safe and sends
`setRecord('manifest_version', <version>)`; it reads the record back and fails with
`manifest_version_not_written` when the value is not the requested one, rather than reporting a
write that did not land. The human block prints `manifest    : <version> (was <version|none>)` and
the tx hash when `genericTx` answered one, and `manifest    : <version> (unchanged)` when it sent
nothing.

Each ERC-4337 role resolves on its own: it is the explicit `bundler.url` / `paymaster.url` when
one is set, otherwise the configured gateway's Pimlico route `<gateway origin>/pimlico/rpc/8453`.
Nothing routes when no gateway is configured, so a role with no explicit URL and no gateway stays
missing and a missing bundler is `bundler_missing`. When either resolved role is the gateway route
— by URL, not by which flags were set — `set` mints its own session for the publication Safe on
Base and passes it to the runner. The stored author session is bound to the author Safe, so a
userOp from the publication Safe through it is refused as a sender mismatch. The session is
transient, like `new --supported`'s: passed to the runner, used, and discarded, never written to
`gateway.*`.

The signup is normally made by the EOA that owns the publication Safe. Once the handover is done
that Safe's owner list is exactly the author Safe, so there is no EOA owner left to name: the
signup is made as the author Safe, `signer` is its address, and the EOA that owns the author Safe
signs the author Safe's SafeMessage of the Signup hash. A counterfactual publication Safe has no
code and no owner list yet, so it is signed up as the EOA. A deployed Safe whose owner list cannot
be read is `owner_read_failed`, naming the Safe and the RPC, and is never folded into
`gateway_signup_failed`; a refused signup is fatal with `gateway_signup_failed`, naming the Safe
and the chain, before any userOp is built, and there is no fallback to the EOA path, which the
paymaster would refuse.

The signer is chosen from the owner list, not its length, by one rule shared by the runner and the
signup (`signingContractOwner`). If the signing EOA is itself an owner, the EOA path is kept byte for
byte: this is the window `publication new` signs in between adding the author Safe and removing the
EOA. Otherwise the owners that have code decide: none keeps the EOA path, for a counterfactual
Safe or one owned only by EOAs; one means the userOp and the signup are made as that Safe. With
several contract owners, the contracts that list the signing EOA as an owner are the candidates;
exactly one candidate is the Safe, because the outer contract signature is valid only under a
contract that lists the signer. Two or more candidates, or none, are `owner_ambiguous`, naming the
publication Safe and the candidate Safes, because one EOA signature cannot name which contract
approves. The EOA signs the author Safe's `SafeMessage` over the EIP-712 pre-image of the SafeOp,
not its hash: Safe accepts a contract signature only when the bytes handed to `isValidSignature`
hash to the outer hash (`GS027`).

Name resolution is `--name <ens>` first; otherwise the store's single row is used. Zero or several
recorded rows is a usage error naming them and asking for `--name`, because a command that moves a
pin must not guess which publication it moved.

`set` validates the version with `getManifest` before sending. A version the manifest module does not
carry is refused with `manifest_version_unknown`, naming the version, the read's failure reason, and
`--force`. Pinning it anyway is allowed: a publication whose pin names an unreadable version warns
and falls back to the live document at use time, so the write is not fatal — it is just a release
that every run will say it cannot read. `--force` skips only that check; the write, the read-back and
the result shape are unchanged.

### The publication's content config (`s2s publication update`)

The config record names the publication's templates, assets and mapping. `update` rebuilds it from
the GitHub repo and writes the new CID into `config` on the records module — a config-only refresh,
not a manifest pin and not a note publish. Resolution is `manifest`'s: `--name <ens>` first,
otherwise the store's single row, with zero or several rows a usage error naming them and asking for
`--name`.

The source is `--repo <owner/repo>` and `--branch <branch>` when given, else the stored row's repo and
branch, else `getRecord('repo')` and `getRecord('branch')` on the records module. A missing repo is a
usage error naming what to pass; an empty branch is legal and means the repo default, recorded that
way at creation, so it resolves exactly as `publication new` does.

The current config is read first with `getRecord('config')`. An unreadable record is
`config_unreadable`, naming the records module. An empty record is legal: the publication has no
config yet, a fresh one is built, and the run warns which case it is. `AssetsBuilder.buildAssets`
receives that existing config CID, then `ConfigBuilder.buildConfig` receives the asset CID and the
commit SHA. Both builders merge onto the existing config, so a template or mapping edited by hand
survives the refresh.

When the rebuilt CID equals the record's, the run sends nothing and reports `changed: false` with
`config    : <cid> (unchanged)`. Otherwise it sends one `setRecord('config', <cid>)` userOp from the
publication Safe through the runner `manifest set` uses, reads the record back, and fails with
`config_not_written` rather than reporting a write that did not land. The human block prints
`config    : <new> (was <old>)`, or `(was none)` when there was no record, plus the tx hash when the
runner answered one.

After a successful chain write the row's `configCid` moves to the new CID so the store does not
drift. A store write failure is a warning, not a failed command: the chain is the truth and the row
is a cache of it.

### The publication's owners (`s2s publication owners`)

The publication Safe lives on Base, but the same address may carry code on mainnet too: the L1 Safe
is a separate deployment, and its owner list can differ from the L2 list. `owners` reads the
`getOwners()` and `getThreshold()` of the same Safe address on both chains. A chain where the Safe
has no code is `deployed: false` and prints `undeployed`, not an error: the L1 Safe may not exist.
Resolution is `manifest`'s: `--name <ens>` first, otherwise the store's single row, with zero or
several rows a usage error naming them and asking for `--name`.

The publications store caches the owners it saw when the row was written. When a row exists, its
`owners.l1` and `owners.l2` are compared with the chains and drift is reported, never repaired: the
chain is the truth, and a stale local copy is what drift means. The human block prints
`publication`, `safe`, an `l2` line and an `l1` line naming threshold and owners (or `undeployed`),
and a `recorded` line only when drift is true, naming what the store still says. The command is a
read through the context, dispatched like the other publication reads, and writes nothing.

`add <address>` reads the current Base owners and threshold and writes
`addOwnerWithThreshold(owner, threshold)` as one userOp from the publication Safe through
`openPublicationRunner`, the runner `accept` and `manifest set` use. `--threshold` defaults to the
Safe's current threshold. A value that is not an address, the zero address, or the Safe itself is a
usage error before any transaction. An address already in the owner list is a no-op: `changed:
false`, nothing sent, and one warning saying it is already an owner. A `--threshold` outside
`1..owners+1` is a usage error naming the range. After the send the Safe is read back: an absent
owner is `owner_not_added`, naming the Safe and the owner, and a threshold that differs from the one
asked for is `owner_threshold_not_written`. On success the stored row's `owners.l2` is updated with
the full record; a store failure is a warning, never a failed command. The human block prints
`publication`, `safe`, `owners` (the new list), `threshold`, and `tx` when present.

Owner verbs write on Base only: the same address on mainnet is a separate Safe deployment and is
not changed by this command.

### The publication's pending offers (`s2s publication pending`)

`s2s publication pending` is a read of the offers the publication module holds. It resolves the name
like `publication manifest`: `--name <ens>` first, otherwise the store's single row. Zero recorded
rows names the command that creates one; several name them and ask for `--name`, because a
read of one publication must not guess which.

The command resolves the publication Safe on L1 and its modules on L2, and reads the publication
module, not the records module. A Safe with no publication module is `publication_module_missing`,
naming the Safe and the publication: the publication is not created or its modules are not enabled.
The command is read-only and writes nothing, but it is a context command like `manifest get`: the
process builds the context and an EOA runner, so it needs `S2S_PRIVATE_KEY` and both RPCs.

It reads `getOfferCount()`, then `getOffers(offset, limit)` in pages of 100 until the count is
reached. Each page is clamped to the remaining allowance, so a module that returns more than asked
cannot exceed the cap, and a genesis already seen is kept once. The walk advances by the rows each
page returns and stops on an empty page; it stops at 1000 offers. A publication with more prints the
first 1000 and one line saying how many are not shown, computed from the rows printed; the JSON
carries the on-chain `count` and adds `shown` only when the cap cut the walk. The walk is a live read
of a mutable list, so a removal during it can still hide a row, and the header count is the count at
the first read. If the walk ends short, one `read again` line replaces the remainder and the JSON has
no `shown`. A failed read is `offers_read_failed` with the RPC's own text.

The human form is the manifest block (`publication`, `safe`, `module`, then `pending offers : <count>`,
or `none`) followed by one line per offer: `<N>  <label-or-genesis>  <author-name-or-address>  <ISO UTC>`.
`N` is the 1-based position in the printed list, the same order `getOffers` returns, and two spaces
separate the columns. The timestamp is unix seconds on chain and prints as ISO UTC, including
milliseconds. The JSON offer keeps `number` and the timestamp as unix seconds, and carries no cid.

A row names what a reader knows. The label is the genesis's label from the **author** Safe's drafts
log when one exists, else the genesis itself. The author is the offer's second field, a Safe address;
for each distinct author the command resolves that Safe's drafts module
(`resolveDraftsModule` with the configured factory) and reads its log, then maps the genesis to its
label. These are public reads and need no key for the author. An author Safe with no code on chain
(`getCode` answers `0x`) is skipped silently: a Safe that is not deployed has no module and no log.
A failed read for one author costs that author its labels and prints one warning naming the Safe; it
never fails the listing. The author name is the pet name from `authors.json` (`readAuthors`, keyed by
`safe.toLowerCase()`), else the address; a row whose `safe` is null maps nothing. That read is local
and reaches no network.

The chain walk and both lookups live in `core/publication-offers.ts`, with seams for the contract
read, the Safe and module resolvers, the per-Safe label read and the author-name map. `publication
accept` reads the same list through the same function, so a number printed here is the row accept
sends.

### The publication's agreements in force (`s2s publication agreed`)

`s2s publication agreed` is a read of the agreements the publication module holds. It resolves the
name like `pending`: `--name <ens>` first, otherwise the store's single row. Zero recorded rows
names the command that creates one; several name them and ask for `--name`. It reads the
publication module on L2, so a Safe with no module is `publication_module_missing`. The command is
read-only and writes nothing on either chain, but it is a context command: the process builds the
context and an EOA runner, so it needs `S2S_PRIVATE_KEY` and both RPCs.

It reads `getAgreementCount()`, then `getAgreements(offset, limit)` in pages of 100 until the
count is reached, clamped to the remaining allowance and capped at 1000. The set is unordered and
removal swap-pops the last entry into the removed slot, so the pages are a live read with no
ordering guarantee; a genesis already seen is kept once, the walk advances by the rows each page
returns, and it stops on an empty page. A publication with more than 1000 prints the first 1000;
the JSON carries the on-chain `count` and adds `shown` only when the cap cut the list. A walk that
ends short prints one warning saying the list changed while reading and the JSON sets `short: true`
with no `shown`. A failed count or page read is `agreements_read_failed` with the RPC's own text.

The human form is the manifest block (`publication`, `safe`, `module`, then
`agreements : <count>`, or `none`) followed by one line per agreement:
`<N>  <genesis>  <author>  <cid>  <unix seconds>`. `N` is the 1-based position in the printed list;
the genesis and the addresses are shortened in the human line, and the timestamp is unix seconds
on chain with no label. The JSON row keeps `position`, the full `genesis`, `author`, `cid`, and
`since` as unix seconds. The walk lives in `core/publication-agreements.ts`, with seams for the
contract read and the Safe and module resolvers; `publication publish` reads the same list through
the same function.

### Admitting an offer (`s2s publication accept`)

`accept` matches one pending offer. Its argument is one of two forms: a positive integer, meaning
the Nth row of the list `publication pending` prints, or a 0x 32-byte genesis. The number is a
position, not an identifier: the list is read at call time through `core/publication-offers.ts`,
the same function and order `pending` uses, so a number the user saw is the row this run reads
now, not a row remembered from an earlier run. The publication is resolved like `pending` and
`manifest`: `--name <ens>` first, otherwise the store's single row.

The refusals happen before anything is sent. A number below 1 or above the count is
`offer_not_found`, naming the count the module answered. A number inside the count but past the
rows this run read (the 1000-row cap, or a walk that came up short) is the same code, naming the
count and the rows read, because that row was not printed. Zero is that case, not a usage error.
When the walk comes up short and a number resolves against it, one warning says the list changed
while reading and the row is a position in the module's current order. A genesis that the module
does not hold is `no_such_offer`, decided by reading `hasOffer` first. An argument that is neither
form is a usage error.

The write is `admit(genesis)` as one userOp from the publication Safe on Base, encoded from the
module ABI. It uses the runner `manifest set` uses (`core/publication-runner.ts`): each ERC-4337
role resolves to its explicit URL, else the gateway's Pimlico route; when a resolved role is that
route, a transient session is minted for the **publication** Safe, never the author Safe, and never
stored. The shared runner raises the same `bundler_missing`, `rpc_missing`, `private_key_missing`
and `gateway_signup_failed` refusals `manifest set` raises.

After the send, the module is read back: `hasOffer(genesis)` must be false and
`hasAgreement(genesis)` true. Any other pair is `offer_not_admitted`, naming what the chain says.
The transaction hash is reported only when `genericTx` answered one. The human block is the
manifest shape: `publication`, `safe`, `offer` (`#N <label-or-genesis>`), `author` (pet name or
address), and `tx` when present. The JSON is `action: 'publication.accept'`, `name`, `safe`,
`publicationModule`, `genesis`, `author`, `number` only when the argument was a number, and
`txHash` only when one was answered.

### Republishing from an agreement (`s2s publication publish`)

`s2s publication publish` republishes one agreement's manuscript from chain state, naming that
agreement. Its argument is the 1-based row of the list `publication agreed` prints, read at call
time through `core/publication-agreements.ts`. The number is a position, not an identifier: the set
is unordered and removal swap-pops, so a row can change between the read that printed it and this
run. The publication resolves like `agreed`. A missing argument is a usage error.

The refusals happen before anything is sent. An argument that is not a positive integer, zero, or a
number above the count is `agreement_not_found`, naming the count the module answered. A number
inside the count but past the rows this run read (the 1000-row cap, or a walk that came up short)
is the same code, naming the count and the rows read. A short walk also prints its one `read again`
warning. The resolved genesis is checked with `hasAgreement`; false is `agreement_not_in_force`,
naming the genesis and the publication.

The write is one incremental render through the press action, not a userOp from the publication
Safe. It calls `republishManuscript` in `core/author.ts`: `renderwithLitActions` in `publish` mode
with the agreement's genesis as the only content id, no reset, the publication Safe as
`authorSafeAddress`, the Lit signature and usage key, the protocol manifest, the gateway's kubo URL
and bearer when one is configured, and both RPCs. Prep resolves the body from chain and IPFS, so no
local note is needed, and derives the page job from the publication config plus the ripple jobs
(index and listing pages) that the same config names. The action renders those and writes the new
root CID to the name on both chains; the rest of the tree is left as it stands.

The page ADD is gated by `canPublish(publication Safe)` — the module's `canPublish` plus
`isOwnerAt(publication Safe, the EOA recovered from the Lit signature)`. The publication Safe is a
`canPublish` address, and a publication owner's EOA signs. The page is added under the publication
Safe, while the page's content author stays the agreement's author because the template reads the
body. A page already at its destination is a refresh and asks nothing. A signer that does not own
the publication Safe fails as `publish_failed` with the action's words.

A render that throws or reports failure is `publish_failed` with the action's own words. A root-CID
write the trace does not report, or reports as failed, is one warning and never fails the command.
The human block is `publication`, `safe`, `agreement` (`#N <short genesis>`), `manuscript` (short
cid), `root`, and `tx` when present. The JSON is `action: 'publication.publish'`, `name`, `safe`,
`genesis`, `agreement: { position, author, cid }`, `rootCid`, and `txHash` only
when the trace carried one.

### Joining a Safe from a machine with no owner key

A machine joining an existing Safe holds no key that is on its owner list, and the Safe
Transaction Service accepts a proposal only from an owner: it stores the proposer's signature as
that sender's confirmation. So the joining machine cannot post its own admission. It writes the
call instead.

`s2s signer add <safe> --emit call.json` files the key locally, computes the safeTxHash, and
writes `call.json`: `schemaVersion`, `action: 'signer.add'`, `safe`, `chainId`, `newOwner`,
`threshold`, `to`, `value`, `data`, `operation`, `nonce`, `safeTxHash`, `createdAt`. No secret is
in it — the key stays where it was generated, and the file is the same information the chain
would show after execution.

`s2s signer propose --file call.json` is the owner-machine half. It recomputes the hash from the
file's own call and refuses a mismatch (`proposal_mismatch`), a file written for another chain
(`wrong_chain`), a nonce the Safe has passed (`stale_proposal`), and a machine whose key is not
on the owner list (`not_owner_key`) — all before signing. It then posts with its owner key, which
counts as that owner's confirmation; the threshold is unchanged by the add, so a 1-of-1 Safe
executes with `s2s signer confirm <safeTxHash>`.

`--emit-batch <path>` writes the same transaction as a Safe Transaction Builder batch
(`version`, `chainId`, `meta.createdFromSafeAddress`, one `transactions` entry). An owner who does
not run this CLI loads it in the Safe web app and signs there; the batch carries no hash and no
key, only the call.

Both files are written before the service is touched, so a failed POST never loses the call.

The joining machine also posts, with the key being added, and reports whatever the service answers
(`sender`, `senderIsOwner`). An accepted entry queues the add with zero owner confirmations, which
is the flow the command exists for: the new machine queues, the owners confirm, the threshold
executes. Execution still needs owner signatures — `addOwnerWithThreshold` is `onlySelf` — so an
accepted proposal shortens the path, it does not replace the confirming owners.

### The author identity: a counterfactual Safe

`upload` signs with the EOA, but the manuscript's owner — the author id written
into the signed item — is the **Safe** that the EOA owns, exactly as in
0xobsidian/neutralpress (`user.safe`). Its address is counterfactual, so it can
be quoted before anything is deployed:

```
salt      = "s2s_" + eoa
saltNonce = keccak256(salt)                 # unmasked, no chain id in the salt
Safe      = SafeL2 v1.4.1, owners [eoa], threshold 1, EntryPoint v0.7
            singleton 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762
            factory   0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67
```

Because the salt excludes the chain, the same author has one address on L1 and
L2. The Safe is deployed on Base on first use (`s2s author init`) and left
undeployed on mainnet until a publication needs it — the plugin's asymmetry,
reproduced deliberately. `author init` is idempotent, deploys the Safe when it is not live, and
installs the author contracts on it
([below](#installing-the-author-contracts)); `author new` does the same inline, after the key is
filed. Both steps need an L2 RPC; `init` also needs an ERC-4337 endpoint, and there is no local
Pimlico key for one. A live support session is the endpoint: it supplies
`<gateway>/pimlico/rpc/<chainId>` for both roles, which is how a fresh `author new -s` deploys with
nothing stored locally. `S2S_BUNDLER_URL` / `S2S_PAYMASTER_URL` (or `config set bundler.url` /
`paymaster.url`) remain as escape hatches for a different bundler and a different paymaster,
independently: an explicit bundler with no session and no `paymaster.url` means the userOp runs
**unsponsored**, not that the bundler is also the paymaster.

The env files exist because **the CLI ships to people who do not have this
repo**: `~/.config/s2s/.env` is the primary configuration surface for an
installed CLI, and `./.env` is an optional per-project refinement (a project may
pin its own publication or key without touching the global file). Both are
loaded once at startup by `loadEnvFiles()` (`src/lib/env.ts`).

**Precedence** (git-style, env is the 12-factor escape hatch; most specific wins):

```
real env vars > ./.env > ~/.config/s2s/.env
              > project (.s2sconfig.json) > custom (custom.json)
              > defaults.json > builtin floor
```

Within the env layer, a key is only filled from a file when it is unset (or
blank) at every higher level, so nothing below can shadow a shell export. Values
that a file supplies therefore behave exactly like exported ones for
`loadConfig()`, which reads `process.env` only. `XDG_CONFIG_HOME` is honored for
both the env file and the config files, and a blank `XDG_CONFIG_HOME` falls back
to `~/.config`. The layers and their merge rules are in
[Config file](#config-file-bring-your-own-infra).

Examples:

```sh
s2s setup                                              # guided: keep the defaults or paste your own
s2s config set ipfs.kubo.url http://127.0.0.1:5001      # bring your own Kubo
s2s config set rpc.custom.l1 http://my-l1.example,http://fallback  # comma lists allowed
s2s config set lit.usageKey … --json                    # stored 0600, masked on read
s2s config set lit.encryptActionCid bafy…               # the encrypt action bundle's CID
s2s config set lit.decryptActionCid bafy…               # the decrypt action bundle's CID
s2s config set environment dev
s2s config get ipfs.kubo.url      # prints the *effective* value (env may win)
s2s config list --json            # full effective surface, secrets masked
```

Keys marked `secret` in the registry (`pinning.*.key`, `rpc.*.key`,
`safeTx.key`, `lit.*Key`, `github.token`) are **masked** in
`get`/`list` output, and `set --local` warns when a secret lands in the project
file (commit risk — keep secrets in the custom file or gitignore
`.s2sconfig.json`). Leaves marked `url` (`rpc.custom.*`, `bundler.url`,
`paymaster.url`, `filecoin.rpcUrl`, `pinning.*.url`, `ipfs.*.url`) are masked
per **value** instead: a query-string credential becomes `********` and the
endpoint stays readable — and the `--local` warning covers them too. The signing
key is not among them: it belongs to the author store (`s2s author new`), and
`config set privateKey` is refused.

`lit.encryptActionCid` is the CID of the built encrypt action, the one
`pnpm actions:swap encrypt` registered on the Lit group. `encrypt` has no inline
code to fall back to: the CLI fetches that bundle from the gateway it already
reads content through (`ipfs.<primary>.url`, given an `https://` scheme) and
hashes it against this CID before Lit executes it, so a missing CID or a gateway
that serves different code is a closed failure, not a plaintext upload. The
bundle is built in `src/press/actions` by the release step; this CLI only names
it. `LIT_ENCRYPT_ACTION_CID` sets the same leaf.

**The CID also lives on the chain, in the manifest document.** With no
`lit.encryptActionCid` in the env or in a config file, the CLI takes
`litActions.encrypt` from the document — the field
`press/scripts/lit/update-protocol.ts` writes beside `litActions.decrypt`, read by
`shared/src/protocol/index.ts :: getManifest` with the rest of it. There is no
flat key behind it and no second place it can come from. A run started with
`-v, --manifest-version <version>` reads that snapshot instead, so the forced
version also supplies `litActions.encrypt` and `litActions.decrypt`. The config surface wins
over the document: `LIT_ENCRYPT_ACTION_CID`, else a config-file
`lit.encryptActionCid`, else `manifest.litActions.encrypt`. With all three absent
the encrypt path fails closed and names both remedies:
`s2s config set lit.encryptActionCid <cid>`, or writing the manifest with
`press/scripts/lit/update-protocol.ts`.

`lit.decryptActionCid` is the same leaf for the other direction, and the read path
resolves it the same way: `LIT_DECRYPT_ACTION_CID`, else a config-file
`lit.decryptActionCid`, else `manifest.litActions.decrypt`. The two are separate
leaves because they are separate bundles, swapped one at a time. With none of the
three, `drafts fetch` and `drafts pull` fail closed before they ask Lit anything,
naming `s2s config set lit.decryptActionCid <cid>` and
`press/scripts/lit/update-protocol.ts` — the same two remedies, because either one
is a fix. A machine that only writes drafts never needs it, and one that only reads
them never needs the encrypt CID: neither absence blocks the other path.

### Installing the author contracts

The author contracts are deployed once on Base — `src/author/contracts`, from
`scripts/deploy-author-contracts.ts` — and the **per-Safe install is this binary's job**. `author
new` runs it after the key is filed (always after, so no network failure can lose the key);
`author init` is the recovery and idempotent path for an author that already exists, e.g. a key
filed before the contracts were deployed. The same run installs the records module from the author
factory; the module holds the bio, which is `s2s author bio`
([below](#the-author-profile-records-s2s-author-bio)). The author's name is not written to it.

| contract                                | address (Base, `prod`)                       |
| --------------------------------------- | -------------------------------------------- |
| `DraftsModuleV1` (implementation)       | `0x4Af56578974F04AF041CDE6CFB2676f9Ce96905C` |
| `OwnerHistoryModuleV1` (implementation) | `0x72AEa9722fe3d615F36c2b28dd77117459078Bd0` |
| `AuthorFactory`                         | `0xeE0edDB23909f38eA39bb441aA95ed06e63e147c` |

That table is a record of the deploy, not the authority: the factory is selected by the
`contracts.authorFactory` config key (`S2S_AUTHOR_CONTRACTS_FACTORY`), so an environment can point
at its own copy, and every implementation is whatever that factory reports.

**The shipped default `0xeE0edDB23909f38eA39bb441aA95ed06e63e147c` is the live factory, and it
carries the records role.** `pnpm deploy:authorcontracts` in `src/author/contracts` (needs
`PROTOCOL_PRIVATE_KEY` and `PROTOCOL_SAFE_ADDRESS`) deploys `DraftsModuleV1`,
`OwnerHistoryModuleV1`, `AuthorFactory`, then the records implementation from
`@s2s/publication-contracts`, and calls `setRecordsImplementation`. The factory address is part of
the CREATE2 preimage, so every author's records module lands at a new address too. Nothing
migrates: a Safe's existing records module and its `bio` stay where they are. To use another
factory, point `contracts.authorFactory` (or `S2S_AUTHOR_CONTRACTS_FACTORY`) at it and run
`s2s author init`, which installs a fresh records module; `bio` starts empty. The previous factory
`0xC70eEA1E873DDa4D260f080e3b1698fBC8BD9f2E` had no records role, and is not shipped.

Both commands run the same sequence, in order:

1. **Predict the Safe, deploy it if it is not deployed.** `author init` on a live Safe sends
   nothing for this step.
2. **Read what the Safe has adopted.** Modules are found by role, not by the factory: each
   address on the Safe's enabled-module list is asked `supportsInterface` for `0xefb74036`
   (drafts) and `0xee855023` (owner history). `s2s drafts list` reads the drafts role by the same
   probe, and falls back to the factory index when no enabled module answers it. The profile records
   module is the exception: it is found at the address the author factory records or predicts for the
   Safe, not by a role probe (see below). `enableModule` is
   `onlySelf`, so an entry on that list is the Safe's own statement that it adopted the module; the
   factory index is a lead. The guard is read from its slot — `getStorageAt(safe, 0x4a204f…34c8)` →
   `G`, then `G.module()` → `M`, `G.safe() == safe`, `M.safe() == safe` — because a guard is not an
   enabled module and only the Safe can write the slot. All three guard facts are immutables, so that
   proof needs no factory to agree and survives `contracts.authorFactory` pointing somewhere else. A
   Safe that passes this read carries the install; the run reports `already` for the
   drafts/owner-history install and sends nothing for it, whatever the permissionless index has
   accumulated since. If one module is missing while the guard is proven, only that module's create
   and `enableModule` are sent.
3. **Whatever the list lacks:** `createDraftsModule(safe)` and
   `createOwnerHistoryModule(safe)` on the factory for the missing role. Both are permissionless
   (`createDraftsModule` / `createOwnerHistoryModule` in
   [SPEC-author-drafts](SPEC-author-drafts.md) and
   [SPEC-author-owner-history](SPEC-author-owner-history.md)) — anyone can add an entry for any
   Safe — so the index is read as "what still needs creating", never as evidence of an install.
4. **One userOp per call, and only for what is missing:** the permissionless creates
   `createDraftsModule(safe)` and `createOwnerHistoryModule(safe)` go first, when the role is
   missing. Then the self-calls: `enableModule(drafts)`, `enableModule(history)`, `setGuard(guard)`
   with the guard `createOwnerHistoryModule` returned, then the records calls
   `createRecordsModule(safe)` and `enableModule(records)`.
   There is no batch: each call is its own userOp, sent in that order and read back before the next
   is sent. `enableModule` is **not** idempotent — Safe 1.4.1 reverts `GS102`
   (`modules[module].next != 0`) when the module is already enabled — so the calls are built from
   the addresses step 2 did not find, and a re-sent `enableModule` reverts. On a Safe this key does
   not solely own, the two creates are still sent, because anyone may make them; only the
   self-calls — the enables, `setGuard` and `createRecordsModule` — are returned in `safeTxs`,
   and none of those is sent.

**The profile records module comes from the author factory.** The profile is held in a records
module of kind `keccak256("s2s.module.records")` (`0x32af023b…48bf`), the kind `AuthorFactory`
creates modules for and approves for upgrade. The CLI resolves one address, `contracts.authorFactory`
(`S2S_AUTHOR_CONTRACTS_FACTORY`, else the shipped `DEFAULT_AUTHOR_CONTRACTS_FACTORY`), and nothing
else: it no longer reads the publication manifest or the protocol module factory. A factory with no
code is reported as not deployed, and the drafts and owner-history install is unchanged.

The factory carries the records role beside drafts and owner history. `recordsImplementation()`
holds the implementation its deployer set with `setRecordsImplementation`, which is `onlyDeployer`
and reads `factory()`, `moduleKind()` and `proxiableUUID()` from the candidate before accepting it.
`RECORDS_KIND` is `keccak256("s2s.module.records")`, and `latestImplementation(bytes32)` and
`isApproved(bytes32, address)` answer for the records kind: zero and false for any other.
`createRecordsModule(safe)` is permissionless and idempotent: it records one module per Safe in
`recordsModule` and returns that module on every later call. `recordsModule(safe)` answers only the
recorded module, so zero means no create has run for this Safe. `recordsModuleAddress(safe)` answers
the recorded module, else the CREATE2 prediction, else zero. Zero `recordsImplementation()` means
nothing can be created: `createRecordsModule` would revert `NoImplementation()`, and the run skips
the step with `recordsNote` saying so and `records` null.

`createRecordsModule` deploys an `ERC1967Proxy` with an empty initializer, then calls
`initialize(safe, "")` itself, because `S2SRecordsModuleV0_1` requires the factory as `msg.sender`.
The create is permissionless on the contract, but the CLI still sends it as a Safe self-call, so the
Safe is the sender. The fix for a zero implementation is upstream, not this command's:
`pnpm deploy:authorcontracts` deploys a new factory with a records implementation, and `s2s author
init` against that factory installs a fresh module there
([above](#installing-the-author-contracts)).

**The install does not write the name.** The author's name is the store key and the handle; it is
not a record. The install creates and enables the records module and stops, leaving the module to
hold the bio alone. `s2s author bio` is the only command that writes it.

**The records step is additive, except on a multisig.** A records failure never turns a successful
sole-owner install into `skipped`, and never moves a settled sole-owner run off `already`: the
verdict is about the drafts module, the owner-history module and the guard. On a Safe this key does
not solely own, records calls the owners still have to propose join `safeTxs`, so a settled Safe
with them outstanding reports `pending-safe`, because the owners must propose the calls. `records`
is the factory's recorded module or, before a create, its prediction. It is not proof: it is
non-null for a multisig whose owners have not proposed the create, and for a create that reverted.
Code at the address plus the Safe's enabled list are the proof, and `recordsNote` says when either
is missing. The step is done when the address has code and the enabled list carries it.

**A sent userOp is not an install.** `genericTx` resolves with a transaction hash that may have
reverted (`setGuard` reverts `GS300` on a guard that does not answer ERC-165, and a re-sent
`enableModule` reverts `GS102`), so every send is
followed by a re-read of the state it was supposed to change, and only a changed read counts.
`installed` and `already` therefore both mean _the drafts and owner-history modules are enabled
and the guard is in the slot_, read back; `pending-safe` means the Safe has not executed the calls
yet.

Every call is its own userOp. The drafts and owner-history creates are permissionless; the enables,
`setGuard` and `createRecordsModule` are self-calls, so the Safe is the sender.

**`enableModule` is part of the install, and the reason it is safe is that the modules have no
powers to use.** An enabled module may call `execTransactionFromModule`, i.e. execute anything as
the Safe, so the question is whether either module ever would. Neither does: each writes its own
storage and answers views, and neither calls `execTransactionFromModule`. Enabling grants no
execution power, and it makes the Safe's own enabled-module list the authoritative role index —
the one record of adoption a gate can read without trusting a factory, a name or an event. A
proxy's implementation pointer is fixed at creation and moves only through the Safe's own
`upgradeTo`, so an enabled proxy cannot be repointed behind the Safe's back.

**The guard stays in the slot, because a guard is what sees writes.** Safe 1.4.1 calls the guard
inside every `execTransaction`, and an owner rotation is an ordinary `execTransaction` with a
self-call in it. The enabled list answers "which module is adopted"; the slot answers "what watches
the Safe". Neither replaces the other.

**Idempotency, and what a second or a blocked run says.** A second run of either command reports
`already` for the drafts/owner-history install and sends nothing for it; a records step that is
still missing is the one thing it may still write, or propose where the key does not solely own the
Safe. On a **multisig** author Safe one CLI
key cannot complete the install — the enables, the guard and the records calls are Safe self-calls —
so the permissionless `createDraftsModule` / `createOwnerHistoryModule` calls still run, the rest is
returned in `safeTxs` and nothing is sent, and the command stops at `pending-safe`, printing the
`to` and `data` for the owners to propose.

Three other cases are also `pending-safe`, and each says which one it is in `note`: a guard this
package did not install is in the slot (never replaced, and no `safeTx` is printed for it — there
is no call here that is safe to make; replacing a guard is allowed only for this package's own
one, proven by `guard.module()` and `guard.safe()`); a submitted userOp has not shown up in the
reads yet; or a send is done but its re-read is unchanged, i.e. it may have reverted. A guard read
that fails on the network is not a foreign guard: the read is retried/propagated and the run says
it could not look, because naming a healthy author's guard foreign would tell its owner to remove
it. A Safe with no code yet after the deploy attempt is `skipped`, and nothing is sent to it.

**Nothing here can cost the key.** Any install failure degrades to a warning naming
`s2s author init`: the key and the Safe stay in the store, and the commands are re-runnable. The
addresses are recorded in the author row's `contracts` field when — and only when — the run ends
`installed` or `already`, i.e. when the drafts and owner-history modules are enabled and the guard
is really in the slot. The records module is not part of this field: `s2s author bio` resolves it
from the chain on every run, because an address in the store would name a module the Safe may have
removed. The chain stays the truth and the row is only what saves a read.

### Upgrading the author modules (`s2s author upgrade`)

The factory names the implementation each role deploys next: `draftsImplementation()`,
`ownerHistoryImplementation()` and `recordsImplementation()`. A Safe keeps the proxies it enabled,
so adopting a newer implementation is a Safe self-call on each proxy, not a new install.
`s2s author upgrade` makes that move in place and leaves the Safe address, its enabled list and the
records on it unchanged. `s2s author migrate` is the other path: a new generation of modules created
for the Safe.

The command reads what the Safe carries the way the install does: the enabled-module list,
classified by ERC-165 role for drafts and owner history, and `recordsModule(safe)` from the author
factory, admitted only when the enabled list carries that address. Each proxy's current
implementation is read from the EIP-1967 slot
(`getStorageAt(proxy, 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc)`). A
module whose slot already names the factory's target is `current` and nothing is sent for it.

For each module that differs, in the order drafts, owner history, records, the Safe sends
`upgradeTo(target)` to that proxy. It is the empty upgrade rather than `upgradeToAndCall(target, 0x)`:
OZ 4.9.6 forces the delegatecall on that path, and these implementations have no fallback, so the
empty-calldata variant reverts. `--module <kind>` restricts the run to one role; a role
the Safe has not enabled is refused rather than upgraded, and a target with no code on the factory is
refused. `--dry-run` prints the same plan and sends nothing.

The records module is the one role with a second gate. Its own `FACTORY()` and
`moduleKind()` are read from the proxy, and that factory's `isApproved(moduleKind, target)` must
answer true before the call is sent, because `_authorizeUpgrade` reverts for an unapproved target.
When it answers false the module is `skipped` with a note and nothing is sent; the rest of the run
is unaffected.

**A sent userOp is not an upgrade.** Every send is followed by a re-read of the proxy's
implementation slot, and only a slot that names the target counts. A slot that still names something
else throws a `CliError` naming the module; the transaction hash is not proof.

On a Safe this key does not solely own, every call is a Safe self-call and cannot be sent by one
signer. The modules that differ are reported `pending-safe`, the calls are returned in `safeTxs` in
the same order, and nothing is sent. A run with no difference, or a Safe carrying none of the three
modules, prints one line and exits 0.

The `--json` result is `author.upgrade` with `safe` and `modules: [{ kind, address, from, to, state }]`,
where `state` is one of `current`, `skipped`, `upgraded`, `pending-safe` or `dry-run`, plus `txs` and,
when the Safe needs signatures, `safeTxs`.

### The author profile records (`s2s author bio`)

The profile is one plain string in the author Safe's records module, under the key `bio`. There is
no IPFS object and no JSON document behind it: `getRecord(key)` answers the string, `setRecord`
writes it, `deleteRecord` removes it, and both writes are `onlySafe`, so the Safe sends them. The
author's name is not a record: it is the store key and the handle, and the human block prints it
from the store.

| key   | value                              |
| ----- | ---------------------------------- |
| `bio` | free text, at most 1024 characters |

`s2s author bio` reads the bio. A `<text>` positional writes it, `--clear` deletes it, passing
both is a usage error, and so is more than one positional. The value is trimmed first, an empty
value is a usage error, and the 1024-character cap is measured on the trimmed string, so `--clear`
is the only way to remove a bio. A set writes with `setRecord` and reads back; `--clear` sends
`deleteRecord` and reads back. Clearing a bio that is absent still reports `author.bio.clear` with
`bio` null, and the result carries no transaction hash. A key that is absent reads as `null`, so an
empty string and no record are never the same answer.

The command resolves the records module the way the install does, on every run: the configured
`AuthorFactory` answers `recordsImplementation()`, `recordsModuleAddress(authorSafe)` names the
recorded module or predicts it, and the Safe's enabled list is the proof it is installed. Nothing is
read from the author row's `contracts` field. A factory with no code or no records implementation,
or an address the enabled list does not carry, fails with exit `1` and a message naming
`s2s author init`. The name in the human block comes from the store, not from the module.

### The authored works list (`s2s works`)

The works list is one JSON record in the author Safe's records module, under the key `works`. It is
references, titles and paths, never a manuscript: the genesis identifies the content, the
publication names where it was published, the path says where its page lives, and the title is the
byline the reader shows.

```
key   works
value {"v":1,"works":[{"genesis":"0x<64 hex>","publication":"0x<module>","path":"/slug/","title":"The Book"}]}
```

| field         | meaning                                                                                                                                                                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`           | `1`. Any other value is refused, not rewritten.                                                                                                                                                                                                             |
| `genesis`     | The content id as `0x` plus 64 hex digits, lowercased. It is validated, never hashed: any other form is refused.                                                                                                                                            |
| `publication` | The publication **module** address, never the publication Safe.                                                                                                                                                                                             |
| `path`        | Root-absolute page path the preview returned, at most 256 bytes. Every entry this build writes carries one; an entry read from an older record without a path is shown without one and left as it is.                                                       |
| `title`       | The note's own title, the same string the publisher renders. Trimmed, non-empty and at most 256 bytes on every entry this build writes. An entry read from an older record without a title is serialised back without the field, never given a made-up one. |

Entries are unique by `(genesis, publication)`. An append that repeats a pair replaces its `path`
and `title` in place and keeps its position; a new pair goes last. The order is the author's; the
CLI never sorts.
A serialised value over 16384 bytes is refused with a usage error naming the cap, and nothing is
written. A stored value that does not parse, has another version, repeats a pair or fails any field
check is refused with a message naming what was found; the command never overwrites it to repair it.

**`s2s works list`** reads the record and prints it. Bare `s2s works` runs the same read. It makes
one `getRecord('works')` call, reports
`works: []` and "no works yet" for an absent record, and exits `0` in both cases. The human row is
`title  publication  path`, two spaces between fields; an entry without a title prints its genesis
in the title's place. The JSON keeps every field, genesis included, because `works remove` takes a
genesis or resolves one from a note. Like `author bio` it resolves the records module on every run,
and a module the Safe does not carry fails with the same `s2s author init` guidance. A factory whose
`recordsImplementation()` reverts or answers nothing is reported as having no records
implementation, naming the factory address.

**`s2s works append <note>`** always runs the same render as `s2s author preview` — `authorWrite`
with `render: true`, `publish: false`, `offer: false`, plus `--allow-plaintext` when given — and
records the result: the note's parsed title (`authorWrite` returns it as `title`, from the same
parse the render used), the rendered `objectId` normalised as the genesis, the resolved publication
module, and the page path the render returned. The title and path are part of the entry, not
options: there is no `--title` and no `--path`. A title that is blank after trimming or over 256
bytes is a usage error, raised after the render because the title comes from it, and nothing is
written to the records module. When the render returns no descriptor, no path, or a path that does
not start with `/`, the command refuses with an `ActionError` naming the render result and writes
nothing to the records module. A path over 256 bytes is a usage error, raised after the render
because the path only exists then. The write is `setRecord('works', <whole value>)`, so two
devices appending at once do not merge: the last write wins and the read-back is what the command reports. The result
names the entry that was read back, and the count is the read-back list's length.

**`s2s works remove <genesis|note>`** drops every entry for that genesis. `--publication <address>`
narrows it to one pair. Removing a pair that is not listed reports `removed: 0` and writes nothing.

A note is a path to a markdown file, or a directory holding `_collection.md`, resolved the way
`works append` resolves it. The command reads that file's frontmatter `genesis` and removes the
entry for it; it does not render or re-hash the note. A note with no frontmatter `genesis` is a
usage error, and nothing is read from chain or written.

An argument that is neither a genesis (`0x` and 64 hex digits) nor an existing note path is a usage
error naming both forms and pointing at `s2s works list --json`; an existing directory with no
`_collection.md` is refused by its own message naming that file. A non-hex string is never keccaked
into an id.

**The write is a Safe self-call, and a multisig gets a proposal.** A key that solely owns the Safe
sends one userOp. On a Safe this key does not solely own, the CLI sends nothing: it returns the
`setRecord` call in `safeTxs` and reports `state: "pending-safe"`, and the owners propose it. Every
sent write is followed by a read of the record; a transaction hash is not the proof.

### The author rename (`s2s author rename`)

A handle is a unique public name; the contract and its rules are in
[SPEC-author-identity](SPEC-author-identity.md#the-handle-registry). The author's name is the
handle, so `s2s author rename <new>` is the one command that changes it: the registry entry and the
store key move together. The command is dispatched before `buildContext`, like the rest of the
author store: it needs no Lit keys and no publication, but it does need the L2 RPC, the active
author's Safe and, for a write, the Safe's key.

```sh
s2s author rename bob                # release 'alice' if held, register 'bob', move the store row
s2s author rename bob --check        # availability and reason; sends nothing
```

**Validation, then reads, then writes.** On the writing path `<new>` is validated against the
handle byte rules before the store is read or anything is sent: 3..32 bytes, `a-z`, `0-9` and `-`
only, no leading, trailing or doubled hyphen. Uppercase is refused, never folded. An invalid name
is a usage error and nothing is created, sent or renamed. `--check` is the exception: it asks the
registry about any spelling, including one the byte rules refuse, so `AB --check` prints the
registry's reason instead of a usage error.

**The registry already holding `<new>`.** When the store row already carries `<new>` too, there is
nothing to do: the command sends nothing, writes nothing and exits `0`. When the registry holds
`<new>` but the store row still says another name, the store catches up: the command moves the row
to `<new>`, reports `changed: true` and sends nothing.

**A rotation in flight refuses the rename.** A pending replacement row for the author's Safe means
two rows share one Safe and only one of them holds a key that owns it; moving either would orphan
the other. The command refuses before it reads the Safe's name or sends anything, naming the
pending row and how to settle it (`s2s signer confirm`, or `s2s signer rotate` when the swap never
queued). `--check` still answers, because it sends nothing.

**Nothing is sent that a read did not clear.** The command reads `nameOf(safe)` and asks
`check(<new>)`. A taken, cooling or reserved name is refused with the registry's sentence and sends
nothing, so an unavailable new name never costs the old one. Only then does it resolve the records
module the way the install and `author bio` do; a missing factory, implementation, module or
enabled entry fails before the release, with a message naming `s2s author init`. `--records`
overrides the resolution, but only with an address that carries code; the registry writes it as
given.

**Release, then register.** A Safe that already holds a name releases it first, then registers the
new one; a Safe holding no name registers only. Both writes are Safe self-calls through the same
runner `author bio` uses, and the release starts the 90-day cooldown on the old name for everyone,
this author included; the report says so. The read-back is the proof: after `register`, the command
re-reads `nameOf(safe)` (it must be the new name), `resolve(<new>)` (it must be the Safe) and
`entry(<new>)` (the version and records location); after `release` it requires the empty name. A
read-back that disagrees fails the command and says the transaction may have reverted.

**A multisig is one proposal.** A write from one key lands only on a Safe that key solely owns
(threshold 1, one owner). On any other Safe nothing is sent: the result carries
`state: 'pending-safe'`, a `note` naming the owners' threshold, and `safeTxs` with `release()` then
`register(<new>, records)`, in that order. The store row keeps the old name while the writes are
pending, and the report says the rename follows the Safe.

**The store row moves.** The stored name is the key in the author store: a completed rename moves
the row to the new name, keeping its position, the active slot, the Safe, keys and contracts
record, and leaves no duplicate. `s2s author list` and `author info` show the new name.

**Registry resolution.** `--registry` wins; then `contracts.registry`, which `S2S_REGISTRY_ADDRESS`
sets; then the shipped default, the deployed `S2SRegistry` proxy on Base. An address
with no code is reported as not deployed yet, not as an RPC failure. Every read and write
refuses before reading state when the registry is not deployed.

**The name is the handle.** `s2s author new <name>` validates `<name>` against the handle byte rules before it writes anything: 3..32 bytes, `a-z`, `0-9` and `-` only, no leading, trailing or doubled hyphen. Uppercase is refused, never folded. An invalid name is a usage error naming the rule, and nothing is created. There is no second spelling and no `--handle`.

**Registration after the install.** `author new` registers the name on the registry after the install, with the records module the install reports. `author init` does the same for the active author's name, resolved from the author store rather than from whichever layer supplied the key: a key from `S2S_PRIVATE_KEY` or a project file carries no name of its own, and the stored active author still supplies it. When the store has no active author, or the active row has no name, nothing is registered and `handleNote` says which. The step is additive: any failure is returned as `handleNote` on the install block (and a pending registration as `handleSafeTxs`), never as a failed command, so a refused name cannot turn a successful install into `skipped`. A Safe that already holds a different handle sends nothing and says so in `handleNote`; a Safe already holding the name reports it. An invalid stored name is also a `handleNote`. The note reads `the name '<name>' was not registered: …`; the JSON field stays `handle`.

### Migrating an installed Safe onto current modules

`author migrate` moves a Safe that already carries an install onto the modules the current
factory predicts, and keeps the Safe. It is how a module generation is replaced: modules are
never upgraded in place, and the old ones stay on chain. The records module is not part of a
migration: its address is recorded by the author factory on the first create and does not move with
the drafts or owner-history implementations.

The order is fixed, and the first write only happens once the slot guard is proved:

1. **Read and prove the slot guard.** A guard in the slot that is not this package's own for this
   Safe stops the run before anything is sent. This is also where the old owner-history module's
   address comes from.
2. **Create whichever predicted module has no code.** A create is permissionless and CREATE2, so
   the address is known before the transaction and unchanged by it; the read-back is the code
   itself. `guardFor(newHistory)` is read after this step, because `createOwnerHistoryModule` is
   what writes it.
3. **Absorb the old drafts log, one page per Safe call.** `absorb` is `onlySafe` and
   `ABSORB_PAGE_SIZE` versions per page, so a long log is several Safe transactions. The source is
   the previous-generation drafts module on the Safe's enabled list, and only on the run that
   moves the guard, so a repeat cannot copy the log twice. A module the Safe never enabled is not
   a source: the enabled list is what names it. Versions carried in this way hold block `0`, which
   is no height to judge ownership at, so the draft gate answers with the Safe's live owner set and
   reports that it did: an absorbed version is judged against who owns the Safe now, and opens for a
   current owner — see [SPEC-author-drafts](SPEC-author-drafts.md).
4. **Move the guard, enable both modules, disable the old ones, in that order.** A Safe that is
   not solely owned by this key stops at `pending-safe` with the whole sequence in `safeTxs`: the
   absorb pages, `setGuard`, the enables, the disables. Absorb runs before `setGuard`, so the old
   drafts module is still a source while it is being read.

The old modules are left on chain and abandoned. An old module that was on the enabled list is
disabled, because two enabled modules of one role make the role ambiguous for every gate; one the
Safe never enabled has nothing to disable.

The result carries `pages`, `oldDrafts` and `oldOwnerHistory`, so a run says what it copied and
what it left behind. `pages` is `0` when there was no source: a Safe whose drafts module was never
enabled has no log for `migrate` to find, and the run does not guess one.

### Exit codes

| Code | Meaning                                                                                                        |
| ---- | -------------------------------------------------------------------------------------------------------------- |
| `0`  | Success.                                                                                                       |
| `1`  | Runtime failure (missing env, RPC/render failure, …).                                                          |
| `2`  | Usage error (unknown group/action, unknown flag, missing argument, missing required flag, missing flag value). |

## Neovim JSON contract (the stdout/stderr split)

- **stdout** carries exactly one document: the final result. In `--json` mode it is a JSON object;
  in human mode it is a short summary (still one blob, for terminal users).
- **stderr** carries progress logs, warnings, and (in human mode) errors. It is never parsed.
- On failure, stdout in `--json` mode carries a single error envelope, and nothing else:

```json
{ "schemaVersion": 1, "ok": false, "code": "usage", "error": "unknown author action 'bogus'" }
```

Success results are flat, typed objects per action — enumerated exactly in
[Binary API reference](#binary-api-reference-machine-contract) below — wrapped in the same
envelope (`schemaVersion`, `ok: true`, then the action's own fields).

Help/version in `--json` mode are also JSON documents in that envelope
(`{ "schemaVersion": 1, "ok": true, "help": "…" }` / `{ … "name": "s2s", "version": "…" }`).

### Result envelope

Every `--json` document is an envelope, added in one place (`lib/out.ts` for successes,
`cli.ts` for failures) — no command sets these keys itself:

| Key             | Type      | Meaning                                                                                                                                   |
| --------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion` | `1`       | Bumped when the shape of a document changes. Hosts refuse a version they do not know.                                                     |
| `ok`            | `boolean` | `true` for a result, `false` for a failure. The one field a host can branch on without guessing from `action`.                            |
| `code`          | `string`  | Failures only: `usage` (exit 2), `action_failed` (a Lit action ran and failed), `error` (other CLI failure), `internal` (uncaught throw). |

A host must not depend on `error` prose — it is human-readable and changes freely. Branch on
`ok`, `code`, and the action's typed fields.

## Binary API reference (machine contract)

The stable, machine-facing interface of the binary. Hosts (the Neovim plugin, scripts)
build against **this section only**. All shapes below are the single JSON document on
stdout when `--json` is passed; field types are TS-style. This is the load-bearing
contract — change it only by deliberate API change, and update this section in the same
commit.

### Invocation & framing

```
s2s <group> <action> [positionals…] [flags…]
```

- Flags parse **anywhere** in the argv; `--flag value` and `--flag=value` both work;
  `-h` is an alias of `--help`; `--` stops flag parsing (the rest are positionals).
- Each action declares its own flags (`src/commands/*.ts`), and parsing is **strict**: an
  unknown flag is a usage error (exit 2) naming the nearest declared one, and a string flag
  with no value is a usage error too. Flags are **not** interchangeable between actions.
- `--json` is **always boolean** — it never consumes the next token; `--json=false` and
  `--no-json` mean human output. Booleans in general accept `--no-<flag>`.
- A `repeatable` flag (`--author`, `--owner` on `publication new`) accumulates; repeating it is
  the same as passing a comma-separated list.
- `--help` for an action is **derived from that flag declaration**, so it cannot disagree with
  what the parser accepts; there is no hand-written usage string to fall out of date. An action
  may add one `detail` paragraph under its summary — the _why_ of its shape, which the flag list
  cannot carry (e.g. why `signer rotate` takes no `<safe>` and `signer add` is the command that
  names one). A detail that restates a flag is a bug.
- **stdout** carries exactly one document (the JSON result in `--json` mode). **stderr**
  carries human progress (logs, warnings, human-mode errors) — never parsed by hosts.
- Failure in `--json` mode puts a single envelope on stdout and nothing else:

  ```json
  { "schemaVersion": 1, "ok": false, "code": "usage", "error": "unknown author action 'bogus'" }
  ```

- **Exit codes:** `0` success · `1` runtime failure (missing env, RPC/render failure) ·
  `2` usage error (unknown group/action, missing argument, bad flag value).

### Global documents

| Invocation                    | stdout (`--json`)                                                         | exit   |
| ----------------------------- | ------------------------------------------------------------------------- | ------ |
| `s2s --version`               | `{ "schemaVersion": 1, "ok": true, "name": "s2s", "version": "0.1.0" }`   | 0      |
| `s2s` / `s2s --help`          | `{ "schemaVersion": 1, "ok": true, "help": "<top help>" }`                | 0      |
| `s2s <group> --help`          | `{ "schemaVersion": 1, "ok": true, "help": "<group help>" }`              | 0      |
| `s2s <group> <action> --help` | `{ …, "ok": true, "help": "<usage + summary + detail? + flags>" }`        | 0      |
| any failure (`--json`)        | `{ "schemaVersion": 1, "ok": false, "code": "<code>", "error": "<msg>" }` | 1 or 2 |

### `author` group — result types

```ts
// The install block on every result that runs it. Always present, so a script
// never has to tell "absent" from "skipped".
Contracts = { factory: string | null; drafts: string | null; ownerHistory: string | null;
  guard: string | null; state: 'installed' | 'already' | 'pending-safe' | 'skipped';
  txs: string[];                      // transaction hashes, in send order (empty when nothing was sent)
  note?: string;                      // why not installed / what the owners must do
  safeTx?: { to: string; data: string };     // `pending-safe`: the last self-call the owners must propose
  safeTxs?: { to: string; data: string }[];  // `pending-safe`: every self-call, in send order
  records: string | null;             // the recorded or predicted records module: not proof it exists or is enabled
  recordsNote?: string;               // why records is null, or what is still missing on the Safe
  handle: string | null;              // the handle the Safe holds after the run, or null when it holds none
  handleNote?: string;                // why handle is null or was not registered
  handleSafeTxs?: { to: string; data: string }[] }  // a pending-safe handle proposal for the owners

// `factory` is the author factory. `records` is that factory's recorded module or, before a create,
// its prediction, and is never stored in the author row's `contracts` field; code at the address and
// the Safe's enabled list are the proof, and `recordsNote` says when either is missing. A records
// failure never changes `state`.

// The drafts append a write action ran. Never on `preview`: a preview is not a version.
Draft = { module: string;          // the drafts module the Safe sent append to
  genesis: string;                 // the document's identity
  cid: string;                     // the version's bytes, as appended
  versionCount?: number;           // versions in the log, read after the send; absent when that read failed
  txHash: string }

// s2s author new <name> [--key <0x…>] [--json] — file an identity, activate it, install the contracts
{ action: 'author.new'; name: string; eoa: string; safe: string | null;
  active: true; file: string; contracts: Contracts }   // no salt: it is `s2s_` + eoa, nothing to record

// s2s author switch <pet-name> [--json] — make a stored author active
{ action: 'author.switch'; name: string; eoa: string; safe: string | null; file: string }

// s2s author list [--json] — stored authors, active one marked
{ action: 'author.list'; active: string | null;
  authors: { name: string; eoa: string | null; safe: string | null; active: boolean;
             ownership: 'owner' | 'pending' | 'unconfirmed';
                                               // 'pending' = filed by `signer rotate`;
                                               // 'unconfirmed' = filed by `signer add` for a key
                                               // the chain has not accepted yet
             replaces?: string;                // the row it intends to replace
             unconfirmed?: true }[] }          // filed, not an owner yet

// s2s author rm <pet-name> [--json] — forget an author
{ action: 'author.rm'; name: string; file: string; active: string | null }

// s2s author info [--json]         — the author identity: pet name, then the Safe, predicted; no tx
{ action: 'author.info'; address: string; eoa: string; salt: string;
  chain: 'base'; deployed: boolean;
  author: string | null }         // pet name of the active stored author; null when the key
                                  // came from env or a file
                                  // human: `author : <pet name>` on the first line, else
                                  // `author : (none — key not in the author store)`

// s2s author address [--json]      — alias of `author info`: same fields, action 'author.address'
{ action: 'author.address'; address: string; eoa: string; salt: string;
  chain: 'base'; deployed: boolean;
  author: string | null }         // the vscode extension and the nvim plugin still call this one

// s2s author init [--json]         — deploy the Safe, install the author contracts, register the name
{ action: 'author.init'; address: string; eoa: string; salt: string;
  chain: 'base'; deployed: boolean; txHash: string | null;
  contracts: Contracts;            // see above
  author: string | null }

// s2s author bio [<text>] [--clear] [--json] — read the profile, write the bio, or clear it
{ action: 'author.bio' | 'author.bio.set' | 'author.bio.clear';
                                  // author.bio = read; .set = wrote; .clear = cleared
  safe: string;                    // the author Safe the records belong to
  records: string;                 // the records module address
  bio: string | null }             // null when the key is absent

// s2s author rename <new> [--check] [--json] — rename the author and its handle
{ action: 'author.rename' | 'author.rename.check';
  safe: string;                    // the active author Safe
  name: string;                    // the name asked for
  previous: string;                // the store row the rename started from
  handle: string | null;           // what the Safe holds after the run; the old name while a proposal is pending
  version: number | null;          // the skeleton's last version, shared by every spelling
  records: string | null;          // the entry's recordsLocation; null when zero or absent
  available: boolean | null;       // --check: whether the name can be registered
  reason: number | null;           // --check: the registry's reason code, 0..7
  changed: boolean;                // true only when the store row moved
  state?: 'pending-safe';          // the write is a proposal the Safe's owners must sign
  note?: string;                   // why pending-safe, or what the owners must do
  safeTxs?: { to: string; data: string }[] }  // pending-safe: release(), then register(new, records)

// s2s author upload <note> [--publication <ens>] [--json]     — ipfs + pins + drafts append (no offer)
{ action: 'upload'; note: string; publication: string; subdomain: string;
  objectId: string; cid: string;
  ipfsUrl: string;        // 'ipfs://<cid>'
  gatewayUrl: string;     // 'https://ipfs.io/ipfs/<cid>'
  frontmatterWritten: boolean;
  draft: Draft }          // the append; no top-level txHash, because it makes no offer

// s2s author offer <note> [--cid <cid>] [--publication <ens>] [--json] — drafts append, then on-chain offer
{ action: 'offer'; note: string; publication: string; subdomain: string;
  objectId: string; cid: string; txHash: string;
  draft: Draft }

// s2s author preview <note> [--publication <ens>] [--json]    — ipfs + render of the publication's current version (no offer, no append)
{ action: 'preview'; note: string; publication: string; subdomain: string;
  objectId: string; cid: string;
  render?: { cid: string; path: string; previewUrl: string } }

// s2s author publish <note> [--publication <ens>] [--json]    — all-in-one: upload + append + offer + render + pins
{ action: 'publish'; note: string; publication: string; subdomain: string;
  objectId: string; cid: string; txHash: string;
  draft: Draft;
  render?: { cid: string; path: string; previewUrl: string; prodUrl: string } }

// s2s author revoke <note> [--publication <ens>] [--json]     — on-chain retract + remove re-render
{ action: 'revoke'; note: string; publication: string; subdomain: string;
  objectId: string; txHash: string;
  render?: { cid: string; path: string; previewUrl: string } }
```

For a folder collection the result row is the bundle: `cid` and `genesis` are the manifest's, and
the members exist only inside the body. No member has a result row, an objectId or a signature of
its own.

Shared field meanings:

| Field                | Meaning                                                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `note`               | Path to the note (frontmatter + body).                                                                                                                      |
| `publication`        | Resolved publication ENS (flag, else first `--s2s` frontmatter tag, else first usable `publications` frontmatter entry).                                    |
| `subdomain`          | Publication subdomain (bytes32 → string via shared `subdomainOf`).                                                                                          |
| `objectId`           | Stable on-chain content identity (frontmatter `genesis`, else signed item id).                                                                              |
| `cid`                | Content-addressed CID from Kubo (2-space `JSON.stringify` parity).                                                                                          |
| `ipfsUrl`            | (upload only) `ipfs://<cid>` — gateway-agnostic URI, from `ipfsUri` in `lib/ipfs-link.ts`.                                                                  |
| `gatewayUrl`         | (upload only) `https://ipfs.io/ipfs/<cid>` — browser-openable, from `ipfsGatewayUrl`; also the human-mode `link` line under `cid`.                          |
| `txHash`             | L2 transaction hash of the on-chain action.                                                                                                                 |
| `render`             | Render descriptor: `cid` (render CID), `path`, `previewUrl`, `prodUrl`.                                                                                     |
| `frontmatterWritten` | True when upload changed the note's frontmatter (`genesis`/`author`/`creation_date` on first publish, `cid`, `modified_date` and `encrypted` always).       |
| `draft`              | The drafts append: `module`, `genesis`, `cid`, `versionCount`, `txHash`. On `upload`, `offer` and `publish`; absent on `preview`, which records no version. |

`ipfsUrl`/`gatewayUrl` are **additive scalars** on `upload` alone — existing keys are unchanged, so
hosts that read the result as an open shape need no change: the Neovim plugin formats known fields,
passes unknown scalars through and never rejects extras (SPEC-nvim-s2s decision 6, with a
future-shaped fixture in its test seams). Both links come from `lib/ipfs-link.ts`, where the gateway
is one constant (`IPFS_GATEWAY_BASE`) — serving them from the configured `ipfs.kubo.url` instead of
`ipfs.io` is a one-line change there, not a change at any call site.

### `works` group — result types

```ts
// s2s works list [--json] — the curated list; one getRecord call (bare `s2s works` is the same)
{ action: 'works';
  safe: string;                    // the author Safe the records belong to
  records: string;                 // the records module address
  works: { genesis: string; publication: string; path: string; title?: string }[] }
                                  // path is '' only for an entry from an older record;
                                  // title is absent only for one written before it was recorded

// s2s works append <note> [--allow-plaintext] [--json]
{ action: 'works.append';
  genesis: string;                 // 0x and 64 hex digits
  title: string;                   // the note's own title, trimmed
  publication: string;             // the publication module address
  path: string;                    // the page path the render returned
  count: number;                   // entries in the list after the write
  entry: { genesis: string; publication: string; path: string; title?: string };
                                  // the read-back entry; the intended one on a multisig
  state?: 'pending-safe';          // nothing was sent; the owners must propose safeTxs
  safeTxs?: { to: string; data: string }[] }

// s2s works remove <genesis|note> [--publication <address>] [--json]
{ action: 'works.remove';
  genesis: string;                // 0x and 64 hex digits; the note's frontmatter genesis for a note
  publication?: string;            // present only when --publication narrowed it
  removed: number;
  count: number;                   // entries left; absent when removed is 0 or the write is pending-safe
  state?: 'pending-safe';
  safeTxs?: { to: string; data: string }[] }
```

A `works.append` on a multisig has no read-back: `entry` is the entry the call would write and
`count` is what the list would be. The human line says so, and the printed `to`/`data` are the
whole result.

### `drafts` group — result types

`s2s drafts list` reads the active author Safe's draft log, `s2s drafts append` writes one version
to it, `s2s drafts label` names one, and `s2s drafts fetch` / `s2s drafts pull` read those versions
back as notes ([SPEC-author-drafts](SPEC-author-drafts.md)). None takes an action flag — the five
take their own arguments and `--json`/`--help` as the global ones. `list` and the two reads send no
transaction; `append` takes one Safe transaction to the drafts module,
`append(bytes32 genesis, string cid)`, and `label` takes `setLabel(bytes32 genesis, string label)`.
Both writes are `onlySafe` — the key running the command therefore has to meet the Safe's
threshold, and a Safe above it refuses `append` before sending, naming `s2s signer queue`; `label`
returns the encoded self-call as a `pending-safe` proposal instead. All are dispatched after
`buildContext`, because they need the active author and an L2 RPC.

```ts
// s2s drafts list [--json] — the active author Safe's drafts
{ action: 'drafts.list';
  author: string | null;          // pet name of the active author; null when the key came from a file
  safe: string;                   // the author Safe that holds the log
  module: string;                 // the drafts module that answered
  source: 'enabled' | 'factory';  // the Safe's enabled list, or the factory index
  count: number;                  // count() on that module
  drafts: { genesis: string;      // the row identifier; `s2s drafts append` takes this
            cid: string;          // the latest version's CID
            author: string;       // the Safe that bound the genesis, from the module's Entry
            timestamp: number;    // the latest version's block time
            versionCount: number;
            label?: string }[] }  // V2's display name; absent on a V1 module or an empty label

// s2s drafts append <genesis> <cid> [--json] — record a version on the active author Safe's log
{ action: 'drafts.append';
  author: string | null;          // pet name of the active author; null when the key came from a file
  module: string;                 // the drafts module the Safe sent append to
  genesis: string;                // the document's identity, as passed
  cid: string;                    // the version's bytes, as passed
  versionCount?: number;          // versionCount(genesis) read after the send; absent when that read failed
  txHash: string }                // the Safe transaction, sent and awaited — never a queued proposal

// s2s drafts label <genesis> <label> [--json] — name a draft, or propose the write
{ action: 'drafts.label';
  author: string | null;          // pet name of the active author; null when the key came from a file
  safe: string;                   // the author Safe the label was written as
  module: string;                 // the drafts module the label was addressed to
  genesis: string;                // as passed
  label: string;                  // trimmed, at most 128 bytes
  state: 'written' | 'pending-safe' | 'skipped';
  txHash?: string;                // when the Safe sent it
  safeTx?: { to: string; data: string };  // when the Safe needs more than one key
  note?: 'v1' }                   // `skipped`: the module has no setLabel until it is upgraded

// s2s drafts fetch <order|genesis> [--out <path>] [--stdout] [--force] [--json] — one draft as a note
{ action: 'drafts.fetch';
  genesis: string;                // the row this read came from, bytes32 as the log holds it
  cid: string;                    // the version the item was read at (the latest append)
  author: string;                 // the Safe the row bound the genesis to
  path: string | null;            // where the note was written; null with --stdout
  bytes: number }                 // bytes written, or printed under --stdout

// s2s drafts pull <folder> [--force] [--json] — every draft in the log as a note
{ action: 'drafts.pull';
  folder: string;                 // as passed, not resolved to an absolute path
  drafts: { genesis: string;
            cid: string;          // the log's latest version for this row
            status: 'written' | 'present' | 'behind' | 'failed';
            path: string }[] }    // the note's path; empty only for a `failed` row that never chose one
```

**The module is resolved by role, in one order.** Every address on the Safe's enabled-module list
is asked `supportsInterface(0xefb74036)`, and the **last** one that answers wins — two enabled
modules of one role make the role ambiguous, so the command takes the final answer instead of
refusing (`source: 'enabled'`). With nothing on the list answering, the factory index
`getDraftsModulesForSafe(safe)` is read and its last entry taken (`source: 'factory'`). That index
is permissionless and forgeable — anyone can create a proxy for any Safe — so an entry implies no
install, and the result says which of the two it used. With neither, the command fails and names
`s2s author init`, which is the command that installs the module. `s2s drafts append` resolves its
target the same way, then sends `append` to the module that resolution names.

**Every read is paged.** `count()` first, then `fetchAllPaged` in pages of 100 until the count is
covered. `fetchAll` is never called: it builds the whole log in one `eth_call` and fails on a log
big enough to matter.

**Human mode prints the rows and nothing else.** No module line, no count line, no header row — one
row per draft, in the log's own order, two spaces between columns:

```
1  A field guide  1  2026-11-13 16:59
2  0x9b24c1f0d7a3e5b8c2d4f6a8e0b1c3d5f7a9b1c3d5e7f9a1b3c5d7e9f1a3b5c7  3  2026-11-13 17:04
```

The first column is the 1-based position in the log's own sequence — the first-append order
`genesisList` and the paged read already yield, identical across runs, never sorted by timestamp and
never recomputed per call. It is right-aligned to the digit count of the highest row, so a log of
one draft has no padding. That number is what `s2s drafts fetch <order>` takes. The label follows:
the manuscript's public title, or the genesis in full when the entry has none. The genesis is never
elided in the JSON, where it remains the identifier `s2s drafts append <genesis> <cid>` takes.
Then the version count, then the latest version's block time as `YYYY-MM-DD HH:mm` in UTC — no
seconds, no `Z`. The order column is human output only;
`--json` gains no index field, because the array order is the order.

**An empty log prints nothing.** The list is the output; a zero-entry log has no row to make, and
no summary line replaces one. `--json` still emits its envelope with `count: 0, drafts: []`.

**One stderr line, and only where provenance matters.** When the module came from the factory index
rather than the Safe's enabled list, the command warns once that the index is permissionless and
unwritten by this Safe, so the rows are what the index names rather than what the Safe enabled. A
module the Safe enabled prints nothing extra — including a factory-index module that is also on the
enabled list, since being enabled is the fact the warning would deny.

**The label comes from the module, not the envelope.** `list` reads `Entry.label` with the V2 ABI,
so naming a row costs no gateway read. A module still on V1 answers a five-field `Entry`; the page
read is retried with the V1 ABI, every label is absent, and the row prints its genesis. `fetch` and
`pull` still read the item's own label when they write a note, falling back to the genesis when it
carries none (see [SPEC-author-drafts](SPEC-author-drafts.md#reads)).

**`label` refuses an unknown genesis with the module's error.** The command simulates
`setLabel` as the Safe first; a row the module does not hold reverts `UnknownGenesis(genesis)` and
nothing is sent. `label` trims the string and refuses over 128 bytes or an empty value before any
read. A V1 module skips the write with one stderr line naming the upgrade. A Safe above one owner
gets the encoded call back as `safeTx`, the same shape `works.append` uses.

### `drafts fetch` — one row, decrypted, as a note

The ref is the **1-based order `list` printed** or a **genesis** (a bytes32, or any id shared's
`toBytes32Id` normalises to the key the log holds). Two misses are errors, never a zeroed row: an
order past the end, and a genesis the log does not know — the module answers that one with
`versionCount == 0` and no revert, which is exactly the shape a caller mistakes for a draft. Both
messages name `s2s drafts list`, which prints the refs that do work.

The read is the row, the item at its latest `cid`, and — when the item says `encryption: true` — the
GATES-1 decrypt action. The signature is a **personal message**, `signMessage('lit actions auth')`,
not a raw digest: the action recovers it with EIP-191, so a typed-data or digest signature would
recover a different address. The parameters are the protocol PKP (`ctx.protocolInfo.pkp`), the row's
`author` Safe, its genesis and the L2 endpoints. Nothing here is a new primitive: the action owns the
gating (the genesis is in that Safe's log, the signer was an owner when the version landed) and the
CLI only carries the request and the refusal. A plaintext item is copied as it stands and Lit is not
asked: its bytes are public, and an action that refuses what was never closed answers a reason that
is not a problem.

The note is rebuilt from the plaintext and the item's public metadata, and it carries what the write
path signs, so uploading it again is a new version of this draft and not a new draft:
`upsertFrontmatter` writes the row (`genesis`, `cid`, `author`), the dates the item was signed with
(`creation_date`, `modified_date`), `encrypted`, and the public block's `post_type`, `language`
(from `locale`), `tags`, `parent`, `position` and `label` — each in the key the parser reads it back
from, each omitted when the item left it out. The body document's `custom` bag is written key for key,
so a template's `summary` survives, and a `slug` the document names is kept so the re-upload's `base`
is the same. The body is `# <title>` followed by the document's `content`.

What is not reproduced is what an upload derives: `proof`, `objectId` and `plaintextHash` are
computed at signing time, `modifiedDate` becomes the new upload's own timestamp, and `attributes` are
never signed by this CLI at all. Everything else round-trips — the test that holds this down rebuilds
a note, parses it with the CLI's own parser, runs the uploader's own metadata mapping over it, and
compares the signed public block and body document against the item it was fetched from.

The title is the item's `label`, else the body document's own `title`, else the genesis. Because the
heading is where the parser reads a title, a re-parse finds it, and because the genesis is in the
frontmatter, the next upload appends to this row instead of minting a draft. A note the item names
nowhere gets no heading: a `# 0x…` line would be the file inventing a name the log never had, and the
genesis is already in the frontmatter where the row lives.

Three outputs, one at a time: the default writes `<title-slug>.md` in the working directory and
prints the path; `--out` writes that path instead; `--stdout` prints the body alone and writes
nothing. `--out` with `--stdout` is a usage error, not a silent choice, and so is `--json` with
`--stdout`: stdout is one stream, and neither the envelope nor the body can ride beside the other.
`--stdout` is the way to read a body without a file; a machine that wants both fields and bytes asks
for them one run at a time.

Writing over a note is a decision, and `fetch` makes the same one `pull` does, through the same
comparison. A path holding another genesis, or this genesis at another recorded CID, is refused with
the path named and `--force` offered; a path holding this draft at this version is rewritten without
asking, because the bytes it would write are the ones the file already names. `bytes` is the length of
what was written, or of what was printed under `--stdout`.

The file stem is the shared slugifier, capped at 96 characters so a long label cannot outrun the
filesystem's name limit; the collision fallback appends `-<genesis8>` after the cap. Only the file
name is cut — the heading keeps the whole title.

### `drafts pull` — the log, as a folder

Pull only: nothing is signed, uploaded or appended. Every draft in the log becomes a note, created if
missing, named by the same title rule as `fetch`. A note already carrying that genesis is compared by
the **CID it records**: equal is `present` and untouched; different is `behind` and left untouched
unless `--force` — a pull does not decide that the log is right about work someone edited locally.
Files carrying another genesis, and files carrying none, are not touched at all; a title collision
falls back to `<slug>-<genesis8>.md` rather than overwriting the other note, and a folder that does
not exist is created.

A note whose recorded CID is current is `present` even when its text has moved on: the frontmatter is
the note's own claim about which version it came from, and a pull that re-derived the version by
hashing the body would need the plaintext it is trying not to fetch. The comparison is the claim.

The recorded CID is `cid`, or the legacy `kubo_cid` a note written before the rename still carries —
both are the version the note came from, and comparing only the new key would call an old note
behind forever. Two files carrying one genesis is a fact about the folder, and the pull says so on
stderr naming both paths: the comparison and any rewrite run against the first in name order, and the
other is left exactly as it is, because picking one quietly is how an author ends up editing the file
the tool is not comparing.

The summary is one row per draft on stderr, `order  status  path`, in log order, with
`written` / `present` / `behind` / `failed`. One unreadable draft does not stop the run, so the rows
are printed after the whole log has been walked, and **any `failed` row makes the exit code 1** —
that, not the text, is how a script sees a partial pull. `--json` puts every row in the envelope and
prints no stderr rows; the failure reasons still go to stderr, one line per failed draft, because an
envelope carries the status and not the action's words.

### `publication` group — result types

```ts
// s2s publication list [--name <ens>] [--json]   — store command, no context
{ action: 'publication.list'; publications: PublicationRecord[] }

// s2s publication new <name> [--repo <owner/repo>] [--branch <b>] [--author <a>,…] [--owner <o>,…] [--supported] [--json]
{ action: 'new'; name: string; safeAddress: string;
  configCid: string | null; owners: string[]; authors: string[];
  devRepository: string; branch: string; feed: string; supported: boolean }

// s2s publication manifest get [--name <ens>] [--json]   — read only; still needs a key and both RPCs
{ action: 'publication.manifest'; name: string; safe: string; recordsModule: string;
  version: string | null; document: string; readable: boolean }

// s2s publication manifest set <version> [--force] [--name <ens>] [--json]
// version is the requested pin after the write; document is the version the pin now names.
{ action: 'publication.manifest'; name: string; safe: string; recordsModule: string;
  version: string; document: string; readable: boolean;
  changed: boolean; txHash?: string }

// s2s publication update [--name <ens>] [--repo <owner/repo>] [--branch <b>] [--json]
// previousConfigCid is null when the record was empty; txHash is present only after a write.
{ action: 'publication.update'; name: string; safe: string; recordsModule: string;
  repo: string; branch: string; configCid: string; previousConfigCid: string | null;
  changed: boolean; txHash?: string }

// s2s publication owners [--name <ens>] [--json]   — read only; still needs a key and both RPCs
{ action: 'publication.owners'; name: string; safe: string;
  l2: { owners: string[]; threshold: number; deployed: boolean };
  l1: { owners: string[]; threshold: number; deployed: boolean };
  recorded: { l1: string[]; l2: string[] } | null; drift: boolean }

// s2s publication owners add <address> [--threshold <n>] [--name <ens>] [--json]
// changed is false with no txHash when the owner was already present; txHash only after a write.
{ action: 'publication.owners'; name: string; safe: string; owner: string;
  threshold: number; changed: boolean; owners: string[]; txHash?: string }

// s2s publication pending [--name <ens>] [--json]   — read only; still needs a key and both RPCs
{ action: 'publication.pending'; name: string; safe: string; publicationModule: string;
  count: number; offers: { number: number; genesis: string; author: string; timestamp: number;
    label?: string; authorName?: string }[];
  shown?: number }

// s2s publication agreed [--name <ens>] [--json]   — read only; still needs a key and both RPCs
// count is the module's count at the first read; shown appears only when the 1000-row cap cut the walk;
// short is true and shown is absent when the walk ended before the count.
{ action: 'publication.agreed'; name: string; safe: string; publicationModule: string;
  count: number; agreements: { position: number; genesis: string; author: string; cid: string;
    since: number }[];
  shown?: number; short?: true }

// s2s publication accept <offer> [--name <ens>] [--json]   — one admit userOp from the publication Safe
{ action: 'publication.accept'; name: string; safe: string; publicationModule: string;
  genesis: string; author: string; number?: number; txHash?: string }

// s2s publication publish <n> [--name <ens>] [--json]   — one manuscript render through the press action
// position is the row read in this run; txHash is present only when the trace carried a root write.
{ action: 'publication.publish'; name: string; safe: string; genesis: string;
  agreement: { position: number; author: string; cid: string }; rootCid: string;
  txHash?: string }
```

`feed` is the zero address when Lens feed wiring is not present (current stub). `new` writes the row
to the publications store and prints its path as `store        : <path>`. `supported` is true only
when `--supported` minted the per-chain sessions; the human block then carries one
`  support      : session for <safe> on chains 1, 8453` line.

`manifest get` reports `version: null` and `document` as the protocol's live version when the
publication pins nothing (`readable: true`: there is nothing to carry); under `--manifest-version`
that read takes no version argument, so `document` stays the live document rather than the forced
snapshot. A pin the manifest module does
not carry is `readable: false` with `document` set to the pin. `manifest set` reports `changed: false`
and omits `txHash` when the pin already named the version; `readable: false` there means `--force`
pinned a version the manifest module does not carry.

### `config` group — result types (no private key / RPC required)

```ts
// s2s setup [--accept-defaults] [--json]  — guided first-run config
{ action: 'setup'; written: string[]; kept: string[] }   // dotted registry paths

// s2s config set <path> <value> [--local] [--json]
{ action: 'config.set'; key: string; file: string; local: boolean }

// s2s config get <key> [--json]        — value is the *effective* value (env may win); null when unset
{ key: string; value: string | null }   // secrets masked; `eoa` is derived, not stored

// s2s config unset <key> [--local] [--json]   — the only removal path for a stranded `privateKey`
{ action: 'config.unset'; key: string; file: string; local: boolean; tombstone?: true;
  suppliedBy?: 'env' | 'project' }   // set instead of `tombstone` when a higher layer wins

// s2s config list [--json]             — all effective values; secrets masked
{ config: Record<string, unknown> }      // plus the derived `eoa`/`author`/`safe` when they resolve
                                        // (unresolved derived keys are omitted, not null)

// s2s config path [--local] [--json]
{ path: string; local: boolean;
  files: { custom: string; project: string; defaults: string };
  env: { user: string; userExists: boolean; project: string | null } }
```

`path` is the file `set`/`unset` would write (`--local` → the project file); `files` reports every
layer's location, and `env` the two env-file locations, so a caller can see where credentials are
expected. `config set privateKey …` is a usage error (exit 2) pointing at `s2s author new` /
`s2s author switch`; `config unset privateKey` is the supported removal for a key left in a file.

Config keys are dotted paths into the nested shape (see above); precedence is
env > project file > custom file > defaults > builtin, and `--local` targets
`./.s2sconfig.json`.

## Environment surface

`.env` files are loaded by the entrypoint (`loadEnvFiles()`, `src/lib/env.ts`) before config
resolution, in the order `./.env` then `~/.config/s2s/.env`, each filling only keys that are
still unset. Real environment variables always win. The user-level file is the primary surface
for an installed CLI — a user has no repo `.env` — and `$XDG_CONFIG_HOME` is honored. All
settings flow through `loadConfig()` into a single `CliConfig` (`src/core/config.ts`), which
merges the env layer over the file layers (see **Config file** above). The table
lists the env names; every one is also settable in a config file as a dotted path
(`s2s config set <path>`), listed by `s2s config list`.

| Env var                             | Required                                          | Default                                      | Purpose                                                                                                                                                                                                                                           |
| ----------------------------------- | ------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `S2S_PRIVATE_KEY`                   | authoring                                         | —                                            | EOA signer key. Signs (EIP-712 content items, `lit actions auth`) and **owns the author Safe** — it is never the on-chain author identity (that is the Safe, INV-10).                                                                             |
| `LIT_ACCOUNT_KEY`                   | authoring                                         | —                                            | Lit master/network key (LitService account).                                                                                                                                                                                                      |
| `LIT_USAGE_KEY`                     | render paths; `encryption: true` notes            | —                                            | Lit usage key passed to the action runs, and the key the encrypt seam (`core/encrypt.ts`) passes to `LitService.encrypt`.                                                                                                                         |
| `GITHUB_TOKEN` / `S2S_GITHUB_TOKEN` | `new`                                             | —                                            | GitHub token for the assets/config build (`ConfigBuilder`).                                                                                                                                                                                       |
| `S2S_KUBO_GATEWAY`                  | uploads                                           | `ipfs.transport-union.dev`                   | Kubo RPC gateway.                                                                                                                                                                                                                                 |
| `S2S_PINATA_GATEWAY`                | backups                                           | —                                            | Public Pinata gateway (`pinning.pinata.url`); the write credential is injected by the assisted-access gateway.                                                                                                                                    |
| `S2S_FILEBASE_TOKEN`                | backups                                           | —                                            | Filebase pinning leg.                                                                                                                                                                                                                             |
| `S2S_RUNNER_URL`                    | preview in `dev` mode                             | `https://run.transport-union.dev/run`        | Lit-action runner. A preview renders through it when the publication's latest entry is plaintext or unreadable, when no entry exists (silently for a plaintext note), or when the pinned render action cannot run unsigned.                       |
| `S2S_RPC_L1` / `S2S_RPC_L2`         | —                                                 | fallback chain                               | Explicit comma-separated L1/L2 RPC lists. Set **both** ⇒ they replace the derived chains; one alone heads its own chain and keeps the failover behind it.                                                                                         |
| `MAINNET_RPC_URL` / `BASE_RPC_URL`  | —                                                 | fallback chain                               | Not aliases of the two above: each takes the head of its own chain, ahead of the public, Alchemy and Infura fallbacks, so an explicit endpoint never costs those                                                                                  |
| `S2S_ENS_REGISTRY`                  | —                                                 | protocolInfo                                 | Override the ENS OpenSubdomainRegistry address.                                                                                                                                                                                                   |
| `S2S_REGISTRY_ADDRESS`              | `author rename`                                   | `0x6850A2DDD3C67865E69876e0CCc23c85F2533c85` | The handle registry (`contracts.registry`). A codeless address is reported as not deployed yet.                                                                                                                                                   |
| `S2S_FILECOIN_CHAIN`                | filecoin                                          | `mainnet`                                    | `mainnet` or `calibration`.                                                                                                                                                                                                                       |
| `S2S_FILECOIN_RPC`                  | filecoin                                          | `https://api.node.glif.io/rpc/v1`            | Filecoin JSON-RPC.                                                                                                                                                                                                                                |
| `S2S_FILECOIN_SESSION_KEY`          | filecoin (protocol-payer)                         | —                                            | Path to a `session-key.json`. Mutually exclusive with private key.                                                                                                                                                                                |
| `S2S_FILECOIN_PRIVATE_KEY`          | filecoin (direct)                                 | —                                            | Direct Filecoin signer key. Mutually exclusive with session key.                                                                                                                                                                                  |
| `S2S_BUNDLER_URL`                   | `new`, `author init` (optional)                   | —                                            | Escape hatch (`bundler.url`): explicit bundler RPC, overriding the session's Pimlico route. On its own — no session, no `paymaster.url` — it means **no sponsorship** (`paymasterUrl` undefined), never "reuse the bundler URL as the paymaster". |
| `S2S_PAYMASTER_URL`                 | (optional)                                        | —                                            | Escape hatch (`paymaster.url`): explicit paymaster RPC, overriding the one a live session supplies. Never moves the bundler.                                                                                                                      |
| `S2S_ENTRY_POINT`                   | `new` (override)                                  | `0.7`                                        | EntryPoint version the bundler serves (`0.6`/`0.7`). Not free: it selects the Safe4337Module in each Safe's initializer, so it is part of the Safe's address. Keep `0.7` to match the plugin; `new` warns when overridden.                        |
| `S2S_SAFE_TX_URL`                   | `signer add`/`propose`/`rotate`/`queue`/`confirm` | `https://safe-transaction-base.safe.global`  | Safe Transaction Service base URL (`safeTx.url`). Unset on a `dev` deployment means those commands refuse with a usage error rather than fetching a relative URL.                                                                                 |
| `S2S_SAFE_TX_API_KEY`               | — (optional)                                      | —                                            | Service API key (`safeTx.key`, secret, masked on read), sent as `Authorization: Bearer`. The public host answers unauthenticated and rate-limits instead.                                                                                         |
| `S2S_ENV`                           | —                                                 | `prod`                                       | `dev` → dev protocol gateways/factories + dev Lit.                                                                                                                                                                                                |

The provider credentials the gateway injects are not env names of this CLI: `S2S_DRPC_KEY` /
`VITE_DRPC_API_KEY`, `S2S_PIMLICO_KEY` / `PIMLICO_KEY` / `PIMLICO_API_KEY`, `S2S_PINATA_JWT` and
`S2S_KUBO_TOKEN` are gone from the surface, and no config leaf sits behind them.
`S2S_FILEBASE_TOKEN` stays local because the gateway has no Filebase route.

## Architecture (blank-slate host)

```
src/
  cli.ts            top-level dispatch (s2s <group> <action>), json/help/version, error envelope
  lib/              args parser, command spec, errors, output contract, frontmatter write-back
  core/             configschema (the nested shape + field registry), config (the merger), configfile (config-file IO), defaults (the shipped layer — S2S_DEFAULTS_FILE seam), authors (the multi-identity store), publications (the publication store), publication-create (the kind-factory creation flow), context (clients), service, author write/revoke, encrypt seam, preview-mode (the render mode decision, pure)
  adapters/         signer (viem EOA), tx-runner (EOA + permissionless Safe), safe-tx (Safe Transaction Service + the signed struct), ipfs, lit, rpc, filecoin
  commands/         upload / offer / preview / publish / revoke (author), new / switch / list / rm (author store), list / new (publication), config set/get/unset/list/path, setup
```

Reused from shared (only): `parseMarkdownNote`, `extractFrontmatter`, `buildSignedContentItem`,
`noOpEncrypt`, `renderwithLitActions`, `revokedPathFor`, `runFilecoinLeg`,
`toPreviewLabel`, `resolvePublicationSafe`, `resolvePublicationModules`, `subdomainOf`,
`TxRunner`, `buildFallbackRpcs`,
and the protocol generated ABIs, `toBytes32Id`.

Written fresh (nothing imported from neutralpress/0xobsidian):

- **EOA signer** (`adapters/signer.ts`) — viem `privateKeyToAccount`, EIP-712 typed signing for
  `buildSignedContentItem` (`proof.signer` = the EOA, `public.author` = the author Safe's bare
  address).
- **TxRunner ×3** (`adapters/tx-runner.ts`, `core/author-safe.ts`) — a plain EOA runner used for
  **reads** only (genericTx encodes calldata from the protocol ABIs; the EOA runner never sends an
  author write), `createAuthorWriteRunner` (permissionless `toSafeSmartAccount` + Pimlico, pinned
  SafeL2 v1.4.1) for `makeOffer`/`retract` so the author Safe is `msg.sender`, and
  `createSafeRunner` for `new`. `saltNonceFor`
  derives a deterministic, top-bit-cleared Safe salt-nonce from a human salt — identical on L1 and
  L2 so the twin Safes land on the same address.
- **Kubo client** (`adapters/ipfs.ts`) — `addToKubo` with **2-space JSON.stringify** (load-bearing
  for CID parity with the Filecoin CAR rootCid).
- **LitService** (`adapters/lit.ts`) + **rpc** (`adapters/rpc.ts`) — render-gate wiring.
- **Filecoin storage** (`adapters/filecoin.ts`) — node `FilecoinStorage` (session-key or direct-key
  path); unconfigured → warn and fail open.
- **PublicationService** (`core/service.ts`) — port of neutralpress' resolution (ENS Safe via
  NameWrapper, module sniffing on L2) over the shared pure resolvers.

### The ETH actor split (AD-1 / INV-10)

- **offer / publish / revoke** — the **author Safe** (`0x7907…`, derived from `s2s_${eoa}`,
  owned by the EOA) is the actor. `makeOffer`/`retract` are ERC-4337 userOps through the bundler,
  so `msg.sender` — and therefore `genesisAuthor` — is the Safe. The EOA is the **signer only**:
  it signs the EIP-712 content item (`proof.signer`), signs `lit actions auth` for the render
  gates (which then check `isOwner` of the author Safe, recovered), and owns the Safe. Sending an
  author write from the EOA does not revert on a genesis's first version: it succeeds and stamps
  `genesisAuthor = EOA`, permanently locking the Safe and 0xobsidian out of that document.
  (`preview` writes nothing on chain and asks no gate: it reads the publication module's `getLatest`
  for the genesis to learn the encryption state, and the action's decrypt gate is the only
  admission. `upload`'s one chain write is the drafts append, sent by the author Safe; it makes no
  offer.)
- **Identity everywhere else** — the item's `public.author`, frontmatter `author`, and the Filecoin
  piece attribution (`[publicationSafe, authorSafe]`) all carry the author Safe. The render action's
  `authorSafeAddress` is the author Safe for `author publish` and the publication Safe for
  `publication publish`. `s2s author info`/`config` print the EOA only as the Safe's owner.
- **new** — the Safe is the actor for the deployment sequence: both L1 and L2 Safes are deployed
  with the same salt via `toSafeSmartAccount`; the SafeRunner sends the registerSubdomain (L1),
  both `createModule` calls through the one publication kind factory (L2), the `enableModule`×2
  batch, the records write, and the owner adds on L2.

## Flow notes

- **Signed content**: `buildSignedContentItem`; `objectId` = frontmatter `genesis` when present, else
  the signed item's objectId. `genesis` is written back to the note's frontmatter (`upsertFrontmatter`)
  when it was missing. This write path is the missing half of the port: `author.ts:2` calls it the CLI
  port of neutralpress' `publishToPublication`, the step `SPEC-neutralpress.md:73-75` records as never
  wired there — that package publishes plaintext.
- **Encrypted notes** (`encrypted: true` in the frontmatter, or no `encrypted`/`encryption` key at all —
  encryption is the default write, AUTHOR-2; plaintext is the stated opt-out `encrypted: false`. The
  legacy `encryption` spelling is still read): `core/encrypt.ts buildEncryptFn`
  returns a Lit encryptor bound to `ctx.protocolInfo.pkp` with `LIT_USAGE_KEY`; shared's
  `buildSignedContentItem` calls it **after signing, before upload**. That order is safe because the
  signature covers `plaintextHash`, not the body: `plaintextHash` is the keccak of the JCS-canonical
  body — `jcs` over `{title, slug, content, custom}` (`shared/src/identity/sign-content.ts:54`) —
  fixed in `publicPart` before the EIP-712 signature (`:51-99`), so a ciphertext body still
  satisfies the commitment. The signed item carries `encryption: true`; a note that opts out with
  `encrypted: false` keeps `noOpEncrypt`, so the body is that canonical JSON in the clear. A note
  with neither key is **not** an opt-out: `resolveEncryption` returns `true`, so a missing
  `LIT_USAGE_KEY` or `protocolInfo.pkp` fails the write as a `UsageError` instead of publishing the
  body in the clear because a flag was absent. The stored body sits under a
  key holder's name in the item's `bodies` map — `buildSignedContentItem` writes the `s2s` entry for
  the press — and a reader resolves it with `bodyForKey(item)` rather than by field. Four checks at
  three call sites, in this order, all before any IPFS or chain side effect: `buildEncryptFn`
  resolves the credentials (`author.ts:109` → `encrypt.ts:240`) and a missing or empty
  `LIT_USAGE_KEY`/`protocolInfo.pkp` is a `UsageError`; the downgrade guard runs next
  (`author.ts:112`), so on a plaintext note it has already decided before anything is signed; then
  the write signs and encrypts (`author.ts:154` → `encrypt.ts:254`). `assertCiphertext` carries two of
  the checks in its single call: Lit's swallowed error strings are rejected instead of published, and
  an encryptor that echoes the plaintext back (directly, as a JSON string, or re-serialised) is
  refused rather than publishing the body in the clear under a lying `encryption: true`. It also
  meets the read path's shape: `decrypt.ts:36` does `JSON.parse(body.content)` before handing the
  value to `Lit.Actions.Decrypt`, and the first live run showed `Lit.Actions.Encrypt` returns bare
  base64 with no `dataToEncryptHash`, so a result that is not already JSON text is stored wrapped
  (`JSON.stringify`) — the parse then yields exactly the bytes Lit returned, and the read path needs
  no change. A stored body that is not JSON text was therefore written by something else, and
  `storedBodyIsDecryptable` refuses to offer it. The downgrade guard keys on the identity, `genesis` else `content_id`
  (`author.ts:386`; legacy `content_id`-only notes are covered), and refuses three states, each with
  its own message: the previous item is encrypted (restore `encrypted: true`, or
  `--allow-plaintext`); the previous revision cannot be read, cause-classified — a recorded CID that
  does not resolve gets "fix or remove the stale `cid`", while a timeout or a gateway fault gets
  "re-run …, or pass `--allow-plaintext`", so that first remedy does not name the flag; and an
  identity with no recorded `cid`, where nothing can be checked at all, also a `UsageError`
  naming the flag. No silent plaintext fallback. Whether `Lit.Actions.Decrypt` accepts a bare base64
  ciphertext without its `dataToEncryptHash` is unverified: the encrypt action returns the ciphertext
  only, so the writer has no hash to store. If a read fails to decrypt, the fix is in that action
  (`src/shared/src/lit/actions/encrypt.ts`), which must return the hash the decrypt call needs.
  Reading an encrypted note still has to pass the action's decrypt gate
  (`src/shared/src/gates/index.ts` for `canPreview`, the module's `hasAgreement` for a publish)
  inside `decryptRaw`.
- **The label**: frontmatter `label` is a short public name for the manuscript. `parseMarkdownNote`
  fills `ParsedNote.label`, trimmed, with a blank or non-string value resolving to `null` (no label,
  so a displayer falls back to the genesis id). It is a protocol key, not template data, so it stays
  out of the shared `custom` bag, where it would be signed into the body. `author.ts` passes it on as
  `label: parsed.label ?? undefined`, so a non-blank label is written onto the stored public part
  and a `null` writes no key at all. It is unsigned there: it rides on the public part and no
  signature covers it (ADR-003). The tool never writes it back — the frontmatter name is the
  author's. A note whose frontmatter already carried `label` signed it into the body's `custom`;
  the key is stripped now, so the next publish signs a different body and that version's objectId
  differs.
- **The publication address key**: frontmatter `publications` is a YAML sequence of strings, or a
  single string, that names the target publication when the note carries no `--s2s` tag. Precedence
  is `--publication`, then the first `--s2s` tag, then the first usable entry. Normalisation is CLI
  policy, not a shared rule: entries are trimmed and lowercased, blanks and non-strings are
  skipped, an empty sequence or `null` is absent, and a dot-free entry gains `.soul2soul.eth`.
  The suffix form follows an exactly-one-label rule: the part before `.soul2soul.eth` must be
  non-empty, dot-free and whitespace-free, so `.soul2soul.eth`, `acme .soul2soul.eth` and
  `a.b.soul2soul.eth` are `UsageError`s, as is any other dotted name (only its leftmost label
  would reach the ENS lookup). A bare entry must likewise be whitespace-free. The tag source preserves
  case while this key lowercases: `tags: [Acme--s2s]` yields `Acme.soul2soul.eth` and
  `publications: [Acme]` yields `acme.soul2soul.eth`. The key is not in shared
  `KNOWN_FRONTMATTER_KEYS`, so `parseMarkdownNote` puts it in `custom`; `author.ts`
  (`noteSigningInputs`) and `collection.ts` (`loadCollectionDocument`) delete it from the signed
  body for the same reason `label` stays out — it is addressing metadata, and signing it would
  change the objectId. A note that already carried `publications` in its `custom` bag signed it
  into the body; stripping it changes that version's objectId on the next publish, and `drafts
fetch` does not restore the key because it is local addressing metadata. The normaliser itself
  stays in author-cli (`commands/helpers.ts`); it is not part of shared `tags.ts`.
- **The split**: `upload` ends at Kubo + pins + the drafts append (its result carries no offer
  `txHash`, only `draft.txHash`). The Safe is checked and the drafts module resolved _before_ the
  pin, so a run that cannot append uploads nothing. The append runs after the bytes are pinned and
  before the offer, so a failed offer still leaves the version recorded; a failed append fails the
  command — the bytes are pinned, the log is not appended — and the retry is
  `s2s drafts append <genesis> <cid>`. It is one Safe transaction to the drafts module, so the
  running key has to meet the Safe's threshold; a Safe above it refuses before sending. The
  frontmatter identity block (`genesis`, `author`, `creation_date`) is written before the append,
  so a run that appends and then fails at the offer leaves a note that names its own row. `preview`
  appends nothing: a preview is not a version.
  It never resolves the publication (no ENS → Safe → modules lookup): the signed metadata needs
  only the name label, taken from the ENS name itself. On the **first** write-back it also stamps
  `creation_date`: neutralpress has always filled it on save, the CLI never did, and the real
  first-write time is not recoverable from the file — so an existing note gets the `modified_date`
  it already carried (a lower bound on its age), never `now`. `genesis` stays quoted, because a
  bare 64-hex `0x…` parses as a YAML number.
  It writes `cid` into the frontmatter (the CID of that upload — ephemeral: the next
  upload overwrites it, and it describes the note as of that upload, not current edits).
  `cid` succeeded `kubo_cid`; the old key is still **read** (by `offer`'s fallback and by the
  downgrade guard, both through `resolveKuboCid`) and is **deleted** on the next write-back, so a
  note never carries two CIDs naming different revisions. `cid` is not template data, so it is
  excluded from the shared `custom` bag like every other protocol key.
  It also writes `encrypted`: the encryption state **that publish actually used**, taken from the
  flag that drove the encryptor rather than from a second read of the file, and written on every
  publish — not only when absent — so the note always states what the last publish did and editing
  the key changes the next one. The value is a real YAML boolean (`encrypted: true` /
  `encrypted: false`), never a quoted string: `'false'` is truthy under `Boolean()`, so a quoted
  value would silently encrypt a note its author meant to publish in the clear. Reading resolves
  `encrypted` first, then the legacy `encryption` spelling (`lib/frontmatter.ts resolveEncryption`,
  the same read-then-rename precedent as `cid`/`kubo_cid`); neither key present means **encrypted**,
  and a key present but blank (`encrypted:`) means `false`, the author's opt-out; the legacy key is
  deleted on the next
  write-back, so a migrated note carries one key and no stale one. The published item's own field is
  unchanged: it stays `encryption: boolean` on `S2SContentItem`. Like `cid`, the key is a protocol
  key, not template data — it is stripped from the `custom` bag before signing, because shared's
  `KNOWN_FRONTMATTER_KEYS` predates the new name and would otherwise sign the flag into the body's
  `custom`. The read side is otherwise untouched: `Boolean(frontmatter.encryption)` in
  `shared/src/authoring/note.ts` still means a note carrying the string `'false'` encrypts, and the
  write-back's `true` then makes the file truthful.
  It also records `post_type`: a note with no usable one — the key absent, its value `null`, or a
  string that is only whitespace — gains `post_type: post` on the same write-back, recording the
  parser's default so the file names a usable type instead of the unusable value. An explicit
  value is untouched, including a non-string: `false`, `0` and anything else present are left as
  written.
  `offer` appends the CID to the drafts log, then re-resolves the note's on-chain identity
  (`genesis`, else `content_id`) and sends
  the `makeOffer(objectId, cid)` for `--cid` if given, else the stored `cid`; it
  expects `upload` to have run first (no identity — `genesis` or `content_id` — or no CID and no
  `--cid`, → usage error pointing at `s2s author upload`). When the note says `encrypted: true`,
  `offer` also verifies the item it is about to anchor: it fetches that CID and refuses if the
  stored item does not declare `encryption: true`, has no string body, or cannot be read or parsed —
  and the check is on the anchored CID (including `--cid`), not on the frontmatter's `cid`. It
  runs the same downgrade guard as the write path.
- **Publish precondition**: `publish` refuses, before it signs or pins anything, when the author
  Safe's append would not reach the agreement set — it is neither the publication Safe nor a
  whitelisted author, so `makeOffer` records the version as an offer and the site, which renders
  `getAgreements` only, never shows it. The read is the module's `isWhitelistedAuthor` (after the
  Safe comparison), through the EOA runner, never the author runner. The refusal names the note,
  the author Safe and the publication, and the next step: `s2s author offer <note>`, or the
  publication Safe's `whitelistAuthor` for that address. `offer` is not gated — it is what the
  refusal names. An existing agreement does not rescue the author: `makeOffer` suspends it and
  moves the document back to the offer set. A failed listing read warns and continues;
  `simulateAuthorWrite` still guards the write.
- **Render gate**: `authorSafeAddress` is the author Safe for `author publish` and the publication
  Safe for `publication publish` (`service.getMultiSig()`, ENS-resolved, like neutralpress);
  signature = `signMessage('lit actions auth')`; `litUsageKey` required; kuboToken passed as Bearer
  `_ipfsGatewayAuth`.
- **Which mode a run uses** (`core/preview-mode.ts`, a pure function). The encryption state it
  reads is the state of the version the renderer will read. `publish` renders this run's upload, so
  it takes the local note's flag and passes `publish` (render and update on Lit nodes). A preview
  makes no offer, so the renderer reads the publication's **latest** entry for the genesis, the same
  `getLatest` read prep makes: the state comes from the item that entry's cid names, not from the
  local note and not from the frontmatter `cid`, which only matches when the last write was the
  last offer. Three outcomes follow from that read, and none is a guess. No entry, plaintext note:
  `dev`, silently — the publication holds nothing of this note, so nothing was to be decrypted. No
  entry, ciphertext note: `dev` with a line saying the publication records no version yet and
  nothing was decrypted. A failed module read or item fetch: `dev` with a line naming the failure,
  carrying the decryption clause only when the note is ciphertext, since a plaintext note over a
  ciphertext entry is exactly the page that would come back revoked unexplained. When the entry is
  readable: a plaintext version passes `dev` and keeps the cheap runner; a ciphertext version asks
  the **pinned** manifest whether `capabilities.unsignedRender` is advertised. With the capability
  it passes `preview`, costing one render stage on Lit, unsigned (the only runtime that opens the
  body). Without it it passes `dev` with the pin line: the pinned action predates unsigned
  previews, and the fix is a newer release, unnamed because `0.1.4` is described in the release
  notes but not yet filed. **The CLI chooses the runner and asks no gate.** The action's decrypt
  gate is the only admission, so a refusal surfaces from the render result rather than from a CLI
  line; the gate's three paths and their expiry are [SPEC-gates](../gates/SPEC-gates.md)'s. No mode
  writes on chain: a preview reads `getLatest` once to learn the encryption state and makes no
  other read to choose the mode.
- **The retract re-render** goes through the same function with `publish: true`, so it is
  unaffected by encryption, admission or the pin.
- **Manuscript durability** (upload and publish only, never preview): fire-and-forget
  `backupToProviders` (filebase + pinata) plus the Filecoin leg (`runFilecoinLeg`) with
  `onFilecoinMismatch` CID reporting. The Filecoin leg needs the publication's Safe for the CAR
  recipients, so it resolves the publication lazily inside its own callback — after the Kubo and
  pin work is already done — and reports a warning when the publication cannot be resolved.
- **Render durability** (publish and revoke re-render only, never preview): after a successful
  render, shared `backupRenderCids` backs up `res.cid` (site root) and `res.maintainCache.data.cid`
  (archive pointer) to Filebase and Pinata, and — when a Filecoin key is configured — exports each
  Kubo DAG with `dagExport` and calls `uploadTree` with `[publication Safe, author Safe]`. The
  revoke re-render goes through the same `renderContent` path. With no Filecoin key the leg is
  skipped with one warning and the pins still run; failures warn and never fail the command.
- **Revoke**: on-chain `retract` **first** (author-caller full withdrawal), then a remove-plumbing
  re-render so the revoked path stops resolving. Revoke-path derivation honors the real on-chain
  `localePaths` (read via Records `getRecord('config')` → config CID → mapping), falling back to
  the legacy `/${locale}` prefix scheme when the map can't be resolved.
- **new**: requires a dev repository (`--repo`, or the answer asked on a TTY) and an ERC-4337 endpoint (`S2S_BUNDLER_URL` or a live support session). `createFeed` is a **stub returning the zero
  address** — Lens feed creation is not wired headless (see gaps).

### A folder is one collection

A directory that holds `_collection.md` is one manuscript, not one per file. `upload`, `offer`,
`preview`, `publish`, `revoke`, `works append` and `works remove` accept the directory and resolve
it to that manifest: the manifest is the bundle's own page and supplies `title`, `slug` and
`custom`, while every other markdown file in the folder is a member in folder order. The bundle is
signed once with `public.mediaType` `application/vnd.s2s.collection+json`; one encrypt, one CID,
one deal, one access set and one revocation cover the whole folder. Its body adds the members:

```json
{
  "title": "Field notes",
  "slug": "field-notes",
  "content": "…",
  "collection": {
    "slug": "field-notes",
    "items": [
      { "key": "first", "title": "First", "slug": "first", "content": "…" },
      { "key": "second", "title": "Second", "slug": "second", "content": "…", "tags": ["draft"] }
    ]
  }
}
```

A member's `key` is its slug, so two files that resolve to the same slug are refused rather than one
silently replacing the other. `position` defaults to the member's 1-based folder order; `locale`,
`postType` and `parent` inherit from the manifest when the member omits them; the signed document
stores the member's own `tags`, and render unions them with the manifest's, deduplicated. Members
are not signed individually and carry no objectId or proof of their own, so the write-back touches
only the manifest: it receives `genesis`, `cid`, `author` and `creation_date`, and the member notes
keep their frontmatter untouched. A revoke of the folder emits, for each member, a target shaped
`{ id: '<bundle>:<key>', slug, locale, postType }`, plus the bundle itself; prep then removes the
member pages as well as the index ([SPEC-protocol-actions](../press/SPEC-protocol-actions.md)).

## Distribution

There is no registry in the path. A release is one tarball, one checksum, and the installer:

| File                               | Contents                                                   |
| ---------------------------------- | ---------------------------------------------------------- |
| `s2s-<version>-node.tar.gz`        | `cli.cjs` and `defaults.json` at the archive root, ~1.2 MB |
| `s2s-<version>-node.tar.gz.sha256` | `<hash>  <file>`, the `sha256sum -c` shape                 |

`pnpm pack:cli` (`scripts/pack-release.mjs`) builds, stages the two files, tars them and writes
the archive plus its checksum into the same repo-root `dist/cli/` the bundle is mirrored to. The archive name carries **no OS or architecture**: the bundle is
text for node, so one artefact serves every platform. Upload both files to the release tagged
`v<version>`; `install.sh` derives the URL from that tag.

A production build (`pnpm build`) mirrors `cli.cjs` and `defaults.json` into the repo-root
`dist/cli/` (mode 755), beside `dist/safe-app/`, because that is where deploy and a manual copy
look for built artefacts; `pack:cli` then leaves `s2s-<version>-node.tar.gz` and its `.sha256`
in that same directory. Packing removes only its own two files, never the bundle, and stages in
the temp dir for that reason. The package `dist/` stays canonical (`bin`, `pack:cli`, the install
model all point at it); the mirror is a copy and is **not** refreshed by watch mode, so a 25 MB dev
bundle never lands in a directory meant for shipping.

`install.sh` (`src/author/author-cli/install.sh`, POSIX `sh`, also mirrored into `dist/cli/`)
checks node ≥ 20, resolves the version (argument, `S2S_VERSION`, a `s2s-<version>-node.tar.gz`
sitting in the current directory, else the last path segment of the `/releases/latest`
redirect — which must look like a version, or the "release" is a 404 in disguise), downloads
both files, verifies the checksum and installs to `$S2S_PREFIX` (default `~/.local`):
`lib/s2s/{cli.cjs,defaults.json}` plus a `bin/s2s` **symlink** to `cli.cjs`. The symlink rather
than a wrapper is what keeps `__dirname` pointed at the library directory, so `defaults.json` is
found beside the bundle (`core/defaults.ts`). `S2S_BASE_URL` swaps the download base for a mirror.
A checksum mismatch is a hard stop, not a warning.

The source is the first of: `S2S_BASE_URL` (a URL, or a plain path, which becomes `file://`),
the tarball in the current directory, then the GitHub release for the tag. That middle case is
why copying `dist/cli/` to another machine is the whole install: `sh install.sh` in that
directory needs no arguments and no network.

## Known gaps / follow-ups

- **Lens feed is not wired** for `new` — `createFeed` returns the zero address. The browser hosts
  talk to a Lens-compatible API with the owner session; a headless equivalent is a follow-up.
- **Collections in drafts.** `drafts fetch --out <folder>` does not rebuild `_collection.md` from the
  member drafts; a bundle fetched as a draft comes back as one note.
- **Frontmatter write-back** re-serializes the whole `---` block via yaml `Document`: existing key
  order and scalar values survive, **comments do not**, and `0x`-looking strings are **quoted**
  (so they round-trip as strings rather than re-parsing as numbers). `encrypted` is the one boolean
  written back, so it stays unquoted (`upsertFrontmatter` takes `string | boolean` and `Document.set`
  emits a YAML boolean). Both are documented caveats.
- **Live-chain paths** (`upload`/`preview`/`publish`/`revoke`/`new` against real RPCs) are not
  exercised by the automated suite — the dev chain is unreachable here and the full shared suite's
  live-chain `sequence` tests fail pre-session. See below.
- **`@filoz/synapse-sdk`** (pulled transitively by shared's Filecoin module) has no
  `exports`/`main`, which node ESM resolution rejects. It is fine under esbuild (bundled) and under
  node CJS, but **any vitest test that imports the Filecoin adapter fails to load**. The pure
  `upsertFrontmatter` is therefore isolated in `src/lib/frontmatter.ts` so tests never touch that
  graph.
- **Bin linking**: `s2s` is available via `node dist/cli.cjs`; the `bin` symlink appears when a
  package installs `@s2s/author-cli` (nothing depends on it yet).
- **Node floor**: `engines.node >= 20` in `package.json`, enforced at the top of `cli.ts` by
  `lib/node-version.ts` — the bundle's esbuild `target` is node20, and an older node parses the
  file then fails inside a dependency. The failure is one sentence on stderr (exit `1`), or the
  `--json` envelope with `code: "error"`. A bundle that will not parse cannot be caught this way:
  no code runs before the file parses.
- **The build resolves its own paths**: `esbuild.config.mjs` takes entry, outfile and the
  `defaults.json` copy from `buildPaths(dirname(import.meta.url))` (`esbuild.paths.mjs`), because
  esbuild resolves relative paths against the _process cwd_ — `pnpm --filter … build` and a build
  started from the repo root must land in the same `dist/`, not in `./dist` of whatever directory
  the caller happened to be in.

## Test seams

`pnpm test` (vitest, node env) covers the pure parts: arg parsing (`booleanFlags` never consuming
the next token, value flags, `--`, `-h`), env config defaults/overrides/aliases, `requireSetting`,
`saltNonceFor` (determinism, top-bit-cleared range), `upsertFrontmatter` (upsert, body
preservation, hex quoting), the config-file layer (field-registry coverage, the full
`env > project > custom > defaults > builtin` precedence matrix against temp dirs, the
`S2S_DEFAULTS_FILE` seam, per-provider field-by-field label merging vs whole-entry replacement on a
provider change, unset tombstones (a marker beating a lower layer, losing to a higher one, and never
silencing the env), the path seams (`userConfigPath`/`projectConfigPath`/
`defaultsPath` pin the whole set, and `XDG_CONFIG_HOME` moves the standard locations themselves),
list/enum normalization, file round-trip, secret and URL-credential masking), the bundle's
script-relative paths (`test/esbuild-paths.test.ts`: entry/outfile/defaults derive from the script
directory, never cwd), the `privateKey` file fallback (env and store still
win; one stderr warning per file; `config unset privateKey` removing it, refusing to create an empty
file), `s2s setup` (`--accept-defaults` writing nothing
on a non-TTY, pasted values landing only in `custom.json`, never asking about lit/ens/github/
privateKey), the preview-mode decision (`test/preview-mode.test.ts`: plaintext on `dev`, an encrypted preview
on `preview` when the pin advertises the capability, the pin line when it does not, the absent and
failed unreadable cases with and without a ciphertext note, and `publish` ignoring all of it;
`test/preview-mode-wiring.test.ts`: which mode reaches the renderer and that no gate is asked, plus
the preview-gateway URL and the unreadable fallbacks), and the author store
(`test/authors.test.ts`: file round-trip at mode 0600, XDG path resolution, tolerant reads of
missing/corrupt/malformed files, pet-name validation and case-insensitive uniqueness, one key one
name, switch, active-slot reassignment on `rm`, Safe write-back, the `env > project > store > user`
precedence matrix against temp dirs).

The store commands are tested at two levels: their `run(out, args)` functions directly (with
`XDG_CONFIG_HOME` pointed at a temp dir and `fetch` stubbed, so no real store and no network), and
the `authorStoreCommands` / `findAuthorStoreCommand` table that `cli.ts` dispatches from — it is
imported from `commands/author-store.ts` precisely so a test can reach it without the content
command graph (which drags in the ESM-only Filecoin adapter and will not load under vitest). What
is _not_ unit-tested is the dispatch itself: `cli.ts` running a store action before `buildContext`,
per-action `--help`, and the one-document `--json` envelope at that level are covered by the hand
smoke-tests below, because importing `cli.ts` pulls the same graph.

Every test that loads a config passes its own file paths (`userConfigPath`, `projectConfigPath`,
`defaultsPath`, `authorsPath`) or points `XDG_CONFIG_HOME` at a temp dir, so no
test reads or writes the developer's real `~/.config/s2s`. Gate:
`pnpm build` = `tsc -noEmit` + esbuild; eslint strict (`--max-warnings 0`) over `src/` and `test/`.

## Live execution notes

Hand smoke-tests that pass in this environment: bare invocation, `--version`, all four help
levels (top, author, publication, config), unknown group/action (exit 2), missing settings (exit
1), and the `--json` error envelope — all clean, with stdout carrying exactly one JSON document.
The `config` group runs with a completely empty environment (no private key, no RPC) — verified
with `env -i`. End-to-end authoring against live RPCs requires the full env surface (private key,
Lit keys, Kubo, bundler) and is the manual-acceptance step.

The paid publish/revoke acceptance suite lives at `test/live/` and is not part of `pnpm test`. Run
it with `pnpm test:live` from the repo root; it runs the installed `s2s` (`S2S_BIN`, else `s2s` on
PATH), expects the suite authors already stored, and has no build step. Every command is spawned
with `--json`, so a run spends real gas, Lit renders and pinning budget. The suite copies
`authors.json`, `publications.json` and `custom.json` into a fresh temp `XDG_CONFIG_HOME` and
never writes the real store; it switches authors through
`s2s author switch` and reads `S2S_LIVE_ENV_FILE` when set, else the repo-root `.env`. The
`listed` flow publishes, checks the page, proves a foreign revoke is refused, then revokes; the
`unlisted` flow has a direct publish refused with `author_not_listed`, then offers; the accept
identity admits it, runs `publication agreed` and `publication publish`; the unlisted author
revokes. The suite refuses to start when
`S2S_PRIVATE_KEY`, a project `.s2sconfig.json` `privateKey`, or a copied `custom.json` `privateKey`
would outrank the stored active author, because `author switch` would then sign as the wrong
identity.

`S2S_LIVE_AUTHORS` defaults to `test01,test02` and `S2S_LIVE_PUBLICATION` to
`test.soul2soul.eth`; `S2S_LIVE_FLOW` selects `listed`, `unlisted` or `both` (default) and
`S2S_LIVE_GATEWAY` is a comma-separated gateway list (default `https://ipfs.io/ipfs`).
`S2S_LIVE_ACCEPT_AUTHOR` names any author stored in `authors.json` that runs `publication accept`
(default: the listed author), and `S2S_LIVE_KEEP=1` keeps the temp tree for inspection. Before the
first write the suite resolves the publication Safe and its modules, reads `isWhitelistedAuthor` and
`isWhitelistedDev` for both suite identities, and requires exactly one to be a whitelisted author
and the other to be on neither list; otherwise it stops without spending and names both Safes,
asking for exactly one author from the publication Safe (safe-app Whitelists tab). The accept
identity's EOA must be a direct owner of the publication Safe: `publication accept` can sign through
a nested contract owner, but `publication publish` calls `isOwnerAt(publicationSafe, signer)` with
the EOA recovered from the Lit signature, so a nested-only owner would pass accept and fail publish.
Otherwise it stops and names the owners. It also logs the resolved modules and the publication's
`manifest_version` record, but does not gate on the version.
