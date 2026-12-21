# releases

One section per manifest version, newest first. Versions stay in `0.x` until the protocol
leaves alpha; `1.0.0` is that signal and nothing else, so a release number is never a
scheduling decision. A section accumulates while the version is being
built and is closed when `pnpm update-protocol <version>` pins it: `config/<version>.json` is the
machine record of what that run pinned, this file is the human one.

An entry names the change and then says what a reader gets. The reference is the PR that carried it
(a task is one PR) or, for a mechanical change merged straight to `main`, the commit. Entries are
written when the change lands, not when the version is pinned — the point is to hold the list before
the manifest moves.

A change that needs a deploy step says so in its entry. An action change needs a rebuild and a
release; a contract change needs a Safe batch; a doc or spec change needs neither.

A build under test is pinned as `d.<major>.<minor>` (`d.0.1`) and gets no section here. The manifest
module keeps that lane out of the release order: it is never the live document, so nothing unpinned
reads it, and the next release is judged against the last release rather than against the test.

## 0.1.6 — unreleased

### author-cli

- A note stores its URL `slug` in frontmatter on the first upload, publish or offer when it has no non-empty slug, so a later title change keeps the page path and a manually edited slug still wins; preview writes no slug.
- `publication new` renders the starter homepage after storing the new publication, writing the rendered CID to `contenthash_wrapped` as the site root and backing it up; the result carries `rootCid` and the human block prints `contenthash`. A render or root-write failure keeps the stored row and fails naming the publication.

### press

- Press actions render a new publication's starter homepage from its `home` template, with
  colophon identifier `init` and no author node; the changed actions need a rebuild and release
  ([d5771c19](https://github.com/Incredibly-Neutral/Soul2Soul/commit/d5771c19),
  [22f56a8a](https://github.com/Incredibly-Neutral/Soul2Soul/commit/22f56a8a)).
- The press checks a fetched item's `objectId` against the `objectId` recorded on the publication
  module for the version read, and skips the check for an entry with no recorded id; the old
  first-version genesis anchor is gone, so a note created in one publication can be offered to
  another. The changed actions need a rebuild and release
  ([333ffc28](https://github.com/Incredibly-Neutral/Soul2Soul/commit/333ffc28)).
- A preview opens for a manuscript the publication holds or is considering, and for the author's
  own unoffered draft; a preview of an ended offer is refused. The changed actions need a rebuild
  and release
  ([1e69be34](https://github.com/Incredibly-Neutral/Soul2Soul/commit/1e69be34),
  [40602894](https://github.com/Incredibly-Neutral/Soul2Soul/commit/40602894),
  [22f56a8a](https://github.com/Incredibly-Neutral/Soul2Soul/commit/22f56a8a)).
- A slug change removes the old page in the same render, after the previous version is verified.
  The changed actions need a rebuild and release
  ([1f8d0f6f](https://github.com/Incredibly-Neutral/Soul2Soul/commit/1f8d0f6f)).
- A published page without the JCS canonicalisation marker is refused with a re-render
  instruction. The changed actions need a rebuild and release
  ([822b7449](https://github.com/Incredibly-Neutral/Soul2Soul/commit/822b7449)).
- A manuscript label is no longer carried into a render, and a collection filter that names a label
  is refused. The changed actions need a rebuild and release
  ([7c641416](https://github.com/Incredibly-Neutral/Soul2Soul/commit/7c641416)).
- A manuscript carries no author signature; the press serves its author from the publication's
  chain record. The changed actions need a rebuild and release
  ([0d21e77b](https://github.com/Incredibly-Neutral/Soul2Soul/commit/0d21e77b)).
- Action builds trim only the minified action, keeping the readable action document intact
  ([41cb7c25](https://github.com/Incredibly-Neutral/Soul2Soul/commit/41cb7c25)).

### publication

- The Safe app renders the starter homepage on new-publication completion, backs the new root up
  to Pinata, Filebase and Filecoin, and ignores a duplicate completion event after success
  ([d5771c19](https://github.com/Incredibly-Neutral/Soul2Soul/commit/d5771c19),
  [22f56a8a](https://github.com/Incredibly-Neutral/Soul2Soul/commit/22f56a8a)).
- New `S2SPublicationModuleV0_2` keeps the `S2S Publication Module` name and sets `VERSION()` to
  `0.2`, records each appended version's `objectId` (`makeOffer(genesis, objectId, cid)`),
  exposes only the latest version's recorded id through `getLatestObjectId(genesis)`, and removes the
  first-version genesis anchor. Existing publication
  proxies upgrade in place through their Safe; no new publication is needed, and old versions have
  no recorded id and render unanchored until their next append. The contract change needs an
  implementation deploy, factory approval and a Safe upgrade per publication
  ([333ffc28](https://github.com/Incredibly-Neutral/Soul2Soul/commit/333ffc28)).

### author (cli)

- New author installs create the drafts and records modules only; the owner-history module and
  signer history are removed from the CLI, and existing Safes keep their history module
  ([bef60625](https://github.com/Incredibly-Neutral/Soul2Soul/commit/bef60625),
  [d5e4ab76](https://github.com/Incredibly-Neutral/Soul2Soul/commit/d5e4ab76)).
- Manuscripts no longer carry an author signature; authorship is the publication module's chain
  record
  ([0d21e77b](https://github.com/Incredibly-Neutral/Soul2Soul/commit/0d21e77b)).
- `s2s publication agreed` shows each agreement's label and author name, aligned like the pending
  list, and `s2s publication publish` takes a comma-separated list of rows and renders them in one
  bulk render
  ([346a1da2](https://github.com/Incredibly-Neutral/Soul2Soul/commit/346a1da2),
  [06e7ea7a](https://github.com/Incredibly-Neutral/Soul2Soul/commit/06e7ea7a),
  [5403e64e](https://github.com/Incredibly-Neutral/Soul2Soul/commit/5403e64e)).
- `s2s publication new` hands the publication Safe to the author Safe on mainnet and Base, and
  `s2s publication owners add` accepts multiple addresses on both chains by default, with `--chain`
  to target one
  ([c7608fbe](https://github.com/Incredibly-Neutral/Soul2Soul/commit/c7608fbe)).

## 0.1.5 — 2026-12-11

Group `s2s@0.1.5`, id `32`. Batch
`0xd0e6b8981fc3dceeaf82a43d2b63fdd83911d775b77eff03598ef8d0fbacebbc` filed on 2026-12-11. All
seven action CIDs differ from 0.1.4, so the group is fresh and the build needs a release. Filing the
batch moves no publication: each one reads the manifest at its own `manifest_version` record, so
pinning this build to a publication stays a separate human step. Tag `0.1.5` names this commit.

- `prep`: `QmTuaaDjDWKNRi5L9MEvJopm2TC37oe7E57giu3FTzsVgA`
- `render`: `Qmdyva6YtBujwzV5QbauHJ6FSoDEKDiRmoNcWQnEgb5sUa`
- `update`: `QmUWynbLixKS8Q1m45Fq17fd2tM6bSqiSXrQdhX3GPJhYJ`
- `maintain-cache`: `QmRid7MVsbeLYKJQXtUTtmTGffAsrNvgmRKnFRX5qgH6oS`
- `repoint-archive`: `QmS3TKnZwGqC1rSh9As9ATYNMpViAe5Euyk3YSGV5vnBG5`
- `encrypt`: `QmdUH4RKG8rTGibZDtHdtFA5wAMtUqDZiz5QiensfkTLaL`
- `decrypt`: `QmRCxHXqDtF1x3vFiBbQyqVYcXsQBRFEkzUfmiXWpPC2dW`

### press

- Every action admits its caller by a signature, a Safe with its own ERC-1271 proof and an EOA by
  recovery, instead of an owner lookup
  ([35fd30f1](https://github.com/Incredibly-Neutral/Soul2Soul/commit/35fd30f1)).
- A manuscript proof from a contract wallet is settled by asking that wallet, so a page signed by a
  Safe is no longer read as forged
  ([3567b5c1](https://github.com/Incredibly-Neutral/Soul2Soul/commit/3567b5c1)).
- The render admits its caller once before it fetches anything, and opens a preview through the deal
  in force: an agreed manuscript lists for everyone, an offer only for its author
  ([141ee7a7](https://github.com/Incredibly-Neutral/Soul2Soul/commit/141ee7a7)).
- A mainnet write prices gas from the live base fee, so it no longer sits unmined
  ([f368cb1f](https://github.com/Incredibly-Neutral/Soul2Soul/commit/f368cb1f),
  [31fe9529](https://github.com/Incredibly-Neutral/Soul2Soul/commit/31fe9529)).

### publication

- A publish, and a website-tree reset, back up the new site root and its archive to Filebase, Pinata
  and Filecoin
  ([f7af8755](https://github.com/Incredibly-Neutral/Soul2Soul/commit/f7af8755),
  [dc14b1c3](https://github.com/Incredibly-Neutral/Soul2Soul/commit/dc14b1c3),
  [b534e263](https://github.com/Incredibly-Neutral/Soul2Soul/commit/b534e263),
  [4dfa3823](https://github.com/Incredibly-Neutral/Soul2Soul/commit/4dfa3823),
  [1f73cd2a](https://github.com/Incredibly-Neutral/Soul2Soul/commit/1f73cd2a)).
- A publication's records live on mainnet behind a direct L1 resolver, not on an L2 behind a CCIP
  read gateway, so a browser that supports ENS resolves the name itself, and mainnet fees are low
  enough, most of the time, to keep the records there
  ([31fe9529](https://github.com/Incredibly-Neutral/Soul2Soul/commit/31fe9529)).
- A config build reads assets, templates and the mapping at one commit, so a push mid-build cannot
  mix two revisions
  ([fa82b46a](https://github.com/Incredibly-Neutral/Soul2Soul/commit/fa82b46a)).
- A deal's dates survive a reload, and a date that does not parse renders as a dash instead of
  throwing
  ([fa82b46a](https://github.com/Incredibly-Neutral/Soul2Soul/commit/fa82b46a)).
- The app signs press auth as the Safe through the Safe Apps SDK, and a wallet that only announces
  itself over EIP-6963 can sign publish and sync
  ([35fd30f1](https://github.com/Incredibly-Neutral/Soul2Soul/commit/35fd30f1),
  [e94f2763](https://github.com/Incredibly-Neutral/Soul2Soul/commit/e94f2763)).

### author (cli)

- `s2s publication new` creates the publication Safe through the factory in under 30 seconds, asks
  for the repository and branch, and files the row in the local store; `s2s pub` is shorthand for the
  group
  ([7faf128c](https://github.com/Incredibly-Neutral/Soul2Soul/commit/7faf128c),
  [80f0cedf](https://github.com/Incredibly-Neutral/Soul2Soul/commit/80f0cedf),
  [b65e5899](https://github.com/Incredibly-Neutral/Soul2Soul/commit/b65e5899)).
- `s2s publication pending` lists the offers with their position, label and author, `accept` takes a
  row or a genesis, `agreed` lists the agreements in force, and `publish` republishes from an
  agreement row
  ([382ef436](https://github.com/Incredibly-Neutral/Soul2Soul/commit/382ef436),
  [24af4fcd](https://github.com/Incredibly-Neutral/Soul2Soul/commit/24af4fcd),
  [054f3f25](https://github.com/Incredibly-Neutral/Soul2Soul/commit/054f3f25),
  [24fb36b7](https://github.com/Incredibly-Neutral/Soul2Soul/commit/24fb36b7)).
- `s2s publication owners add` adds an owner to the Base Safe and reads the list back, and
  `s2s publication manifest get|set` reads and pins the manifest version on the publication's
  records module; when the active author is also a publication owner, the owner and manifest writes
  are sent from the publication Safe itself
  ([79bb09bc](https://github.com/Incredibly-Neutral/Soul2Soul/commit/79bb09bc),
  [f629b751](https://github.com/Incredibly-Neutral/Soul2Soul/commit/f629b751)).
- `s2s author bio` reads and writes the bio, `author new` and `author init` install the records
  module, and `author rename` moves a handle in the registry, which holds one handle for one
  address
  ([0541aaee](https://github.com/Incredibly-Neutral/Soul2Soul/commit/0541aaee),
  [0c7c2af2](https://github.com/Incredibly-Neutral/Soul2Soul/commit/0c7c2af2),
  [60c74bd9](https://github.com/Incredibly-Neutral/Soul2Soul/commit/60c74bd9),
  [31f6d839](https://github.com/Incredibly-Neutral/Soul2Soul/commit/31f6d839),
  [18655b8d](https://github.com/Incredibly-Neutral/Soul2Soul/commit/18655b8d)).
- `s2s works` keeps a curated list of works across publications as one record on the author Safe:
  it lists, appends from a preview, and removes by note or genesis; anyone reads the whole
  portable byline with one call, and a publication can show it in a widget when a reader clicks the
  author's name
  ([ff3c4be1](https://github.com/Incredibly-Neutral/Soul2Soul/commit/ff3c4be1),
  [3a128d72](https://github.com/Incredibly-Neutral/Soul2Soul/commit/3a128d72),
  [f2f4c35c](https://github.com/Incredibly-Neutral/Soul2Soul/commit/f2f4c35c),
  [dbe883d6](https://github.com/Incredibly-Neutral/Soul2Soul/commit/dbe883d6)).
- The drafts list shows the manuscript's own label, `s2s drafts label` backfills one, and the drafts
  module carries it
  ([4df138ab](https://github.com/Incredibly-Neutral/Soul2Soul/commit/4df138ab),
  [f6f79764](https://github.com/Incredibly-Neutral/Soul2Soul/commit/f6f79764),
  [de346b57](https://github.com/Incredibly-Neutral/Soul2Soul/commit/de346b57),
  [defed437](https://github.com/Incredibly-Neutral/Soul2Soul/commit/defed437)).
- `s2s author upgrade` upgrades an author's modules in place
  ([e6f932d5](https://github.com/Incredibly-Neutral/Soul2Soul/commit/e6f932d5)).
- `s2s author new --supported` requests a session from the gateway application, which holds the
  paymaster, RPC, Filecoin and pinning secrets, so those calls carry only the session token;
  `s2s support request|status|logout` manages the session, a live one refreshes in the background,
  and the sign-up runs before the Safe deploys
  ([a7cf23d2](https://github.com/Incredibly-Neutral/Soul2Soul/commit/a7cf23d2),
  [a1b92167](https://github.com/Incredibly-Neutral/Soul2Soul/commit/a1b92167),
  [8ad0ba34](https://github.com/Incredibly-Neutral/Soul2Soul/commit/8ad0ba34),
  [7fabc37d](https://github.com/Incredibly-Neutral/Soul2Soul/commit/7fabc37d),
  [42ab7b6c](https://github.com/Incredibly-Neutral/Soul2Soul/commit/42ab7b6c),
  [13d7a040](https://github.com/Incredibly-Neutral/Soul2Soul/commit/13d7a040)).
- Everything signs as the author Safe: authorship, render auth, drafts and publication writes are
  the Safe's ERC-1271 signature, a publication Safe owned by the author Safe signs through it, and
  new Safes deploy at 1.5.0
  ([35fd30f1](https://github.com/Incredibly-Neutral/Soul2Soul/commit/35fd30f1),
  [69cae300](https://github.com/Incredibly-Neutral/Soul2Soul/commit/69cae300),
  [30e80c8e](https://github.com/Incredibly-Neutral/Soul2Soul/commit/30e80c8e),
  [79bb09bc](https://github.com/Incredibly-Neutral/Soul2Soul/commit/79bb09bc),
  [dc8cb79c](https://github.com/Incredibly-Neutral/Soul2Soul/commit/dc8cb79c),
  [2d96c321](https://github.com/Incredibly-Neutral/Soul2Soul/commit/2d96c321),
  [8acb61ef](https://github.com/Incredibly-Neutral/Soul2Soul/commit/8acb61ef)).
- `-v/--manifest-version` forces the action document, a note's `publications` frontmatter names its
  publication, `post_type` is written back on publish, the preview link uses the preview gateway,
  and the legacy `config.json` layer is gone
  ([27972c3e](https://github.com/Incredibly-Neutral/Soul2Soul/commit/27972c3e),
  [77802224](https://github.com/Incredibly-Neutral/Soul2Soul/commit/77802224),
  [5662c940](https://github.com/Incredibly-Neutral/Soul2Soul/commit/5662c940),
  [9eb05ba3](https://github.com/Incredibly-Neutral/Soul2Soul/commit/9eb05ba3),
  [769d3c15](https://github.com/Incredibly-Neutral/Soul2Soul/commit/769d3c15)).

### repo

- A paid live suite runs from the repo root with `pnpm test:live`, drives the listed and unlisted
  publish and revoke flows, and refuses to start when a key would outrank the stored author
  ([86282f7f](https://github.com/Incredibly-Neutral/Soul2Soul/commit/86282f7f)).
- Root scripts resolve the shared package from its build again
  ([66430522](https://github.com/Incredibly-Neutral/Soul2Soul/commit/66430522)).

## 0.1.4 — unreleased

Group `s2s@0.1.4`, id `24`. Document
`0x80b2ba805a11bf544259f3f8ed6d3b6e3c70f1ce324e32295eb90c560f4b1006` (nonce 766), proposed and
unfiled: a publication Safe owner approves it, then `pnpm update-protocol 0.1.4` runs again to check
the filed document and the publication pin. All seven action CIDs differ from 0.1.3, so the group is
fresh and the build needs a release. Filing the document moves no publication: each one reads the
manifest at its own `manifest_version` record, so pinning this build to a publication stays a
separate human step. Tag: the commit that records the filed pin in `config/0.1.4.json`.

- `prep`: `Qmdb1wJ8AAWQbXUnNZhbADQ7a8K9sXDrbGjyKNeVPUivYo`
- `render`: `Qmcc8ZGmy2Tyz66Q2jB7bT9LwzQFfDZ8uBCJP8BVKLXmDT`
- `update`: `QmUtUTtHkfMsMH72tiMvYjBaZF8GnBVWAHDMqNEwvuDJQY`
- `maintain-cache`: `QmQGUxqiAHh1Mpc8Xi22FUAirSerRQ3GmJsy3go6vUs2tE`
- `repoint-archive`: `QmYQrvkYecoPwJzagX15r48ug1v8xVn9bNLkVzNMiRnfed`
- `encrypt`: `QmT84SLuQWzbNrm5j1oRLj889mpSjP4jkmVFMeRUknWCcK`
- `decrypt`: `QmZykRkdpeJBbjE3tEkrkocQNEEpzj6geGj4FfmenxnkTY`

### press

- Preview renders encrypted manuscripts and leaves the page unsigned, on a publication whose pinned
  action supports it
  ([eb536eb](https://github.com/Incredibly-Neutral/Soul2Soul/commit/eb536eb)).
- Preview opens for a listed reviewer, the manuscript's author, or an owner of the publication Safe,
  and an offered manuscript can be previewed instead of reading as revoked
  ([e38240b](https://github.com/Incredibly-Neutral/Soul2Soul/commit/e38240b)).
- A missing template, partial or signature now fails the page instead of publishing the input
  ([1a9135d](https://github.com/Incredibly-Neutral/Soul2Soul/commit/1a9135d)).
- Collections sort by date correctly, and a publication can choose ascending or descending order
  ([3decea6](https://github.com/Incredibly-Neutral/Soul2Soul/commit/3decea6),
  [2a66269](https://github.com/Incredibly-Neutral/Soul2Soul/commit/2a66269),
  [0c2eb88](https://github.com/Incredibly-Neutral/Soul2Soul/commit/0c2eb88)).
- A bulk build fits the request budget, and a page whose current content cannot be confirmed is
  refused instead of overwritten
  ([4cecb8d](https://github.com/Incredibly-Neutral/Soul2Soul/commit/4cecb8d),
  [fb7c0ac](https://github.com/Incredibly-Neutral/Soul2Soul/commit/fb7c0ac),
  [a8ddc4a](https://github.com/Incredibly-Neutral/Soul2Soul/commit/a8ddc4a),
  [e503f31](https://github.com/Incredibly-Neutral/Soul2Soul/commit/e503f31)).
- Revoking a manuscript removes its page wherever the publication's template placed it
  ([1c269c3](https://github.com/Incredibly-Neutral/Soul2Soul/commit/1c269c3),
  [77e0054](https://github.com/Incredibly-Neutral/Soul2Soul/commit/77e0054)).
- The colophon names the publication, its ENS name and its Safe address
  ([60a9761](https://github.com/Incredibly-Neutral/Soul2Soul/commit/60a9761)).

### publication

- Render site renders only the agreements you select, with a checkbox per row and a select-all
  ([1a63ea5](https://github.com/Incredibly-Neutral/Soul2Soul/commit/1a63ea5)).
- A row has one Preview action, and offers preview too
  ([e38240b](https://github.com/Incredibly-Neutral/Soul2Soul/commit/e38240b)).
- A preview tab says it is rendering and keeps its failure visible
  ([deb9e5f](https://github.com/Incredibly-Neutral/Soul2Soul/commit/deb9e5f)).
- After a publish render the header follows the new site root, and rows awaiting publish survive a
  tab switch
  ([111efaf](https://github.com/Incredibly-Neutral/Soul2Soul/commit/111efaf)).
- The render sweep is labelled Render site, and reviewers can be added in the Whitelists tab
  ([7122c9d](https://github.com/Incredibly-Neutral/Soul2Soul/commit/7122c9d)).

### author (cli)

- A folder can be published as one collection manuscript
  ([c3a4898](https://github.com/Incredibly-Neutral/Soul2Soul/commit/c3a4898)).
- Shorter commands: `s2s publish <note>` works the same as `s2s author publish <note>`
  ([08d4298](https://github.com/Incredibly-Neutral/Soul2Soul/commit/08d4298)).

### repo

- The build strips action comments through the parser, so a comment cannot break a bundle; every
  action CID changes, so this needs a fresh group
  ([685dcb9](https://github.com/Incredibly-Neutral/Soul2Soul/commit/685dcb9)).
- The release command names its test publication once, in `.env`, and prints the pin for the Safe
  owners instead of proposing it
  ([51fe2e9](https://github.com/Incredibly-Neutral/Soul2Soul/commit/51fe2e9)).
- The repo is Apache-2.0
  ([0b0fd97](https://github.com/Incredibly-Neutral/Soul2Soul/commit/0b0fd97)).

## 0.1.3 — 2026-11-19

Group `s2s@0.1.3`, id `5`. Batch
`0x509b9e7befde34cfdf110056a7e98a42834238a9e84569387a9c3c547573a1a3` (nonce 723), document
`0x0a9657b191e6dc6fa38b1d86eef8882f6a0616b6ad95e8aff9909b14aced9916` (nonce 724, filed). Tag: the
commit that records the pin in `config/0.1.3.json`.

- `prep`: `QmaqBDoP47Hd4wfSBNneKd5KZZk5D9rNUtsipAMgdvZHxu`
- `render`: `QmUSupjU1h5znM1CwL6TXT8LHyfZfCYpYvGZbP77ah7jKS`
- `update`: `QmXsqXupCwVPDkMrDmrKZrgFFnUa4ERzVm3B41VMZZfy5s`
- `maintain-cache`: `QmVuBSq8RHAy22zzcHpGpmqocPdNvT7vmCVdR3zFcHYTEz`
- `repoint-archive`: `QmR2BDTCR69L7zQEUWWvhPvTYsFT9uupf1P3o5YxKpaFJs`
- `encrypt`: `QmQNnefQsHQoUGyLaGJHMNhTaRtEYGfccejPsQXhJn7Rsh` (unchanged from 0.1.2)
- `decrypt`: `Qmed1FSkLzUJa7sXAyHt3nCn5yVQqvhvBrRB9JLKoq4hQZ`

- `contenthash_wrapped` is normalised to CIDv1, so a reset can no longer write `0xe3010070…`, which
  eth.limo refuses. `evm.test.ts` and `reset.test.ts` pin the bytes and the written value.
  Uncommitted, PR to follow.
- Records already written as `0xe30100…` stay broken until rewritten. `test.soul2soul.eth` has been
  re-rendered and now holds the v1 form of `bafybeifxybv6u74f5l6ucn53oihvirzjm22wri42x54e2jz5zy7ubrktay`,
  a well-formed record that eth.limo still will not serve: the name carries its own resolver,
  `0xF60CBa0C0C13b50C2ce1F83d0C2fb06C9e5AE534`, whose `baseRecordsContract` is the retired
  `0x32D75C02008ABC920D85D9b9058582c7217d1dC3`, so it answers empty for every key. A name with no
  resolver of its own (`s3nl.soul2soul.eth`) inherits the parent wildcard and resolves correctly.
- `update` names an unreachable previous root and no longer reads a refused `pin/add` as success, so
  a tree the node does not hold says so and asks for `reset` (#237).
- `author-cli publish` refuses an author whose append would be an offer, before anything is signed,
  encrypted or pinned, and points at `s2s author offer` (#238).
- `update-protocol` signs and posts the proposal itself, so a refusal prints the service's answer
  with the nonce, target and the proposals queued against it (48df54d, 9498e8f), and it does not
  rebuild a version that is already pinned (5f70b23).
- The document batch names the manifest module as its target; without one it went to the diamond
  (#236).
- safe-app: a deals row shows the render it owes, a failed render returns the row with its reason,
  and the sweep covers offers (#239).
- safe-app: actions on one line, short column headers, and dates read from the v2 shape (#240).

## 0.1.2 — 2026-11-18

Replaces the old naming on the read path: `getDeals` → `getAgreements`, `hasDeal` → `hasAgreement`,
in the action bundles, the archive scripts, `shared`'s out-of-force gate and the safe-app wrapper.

- `author-cli`: bundle rebuilt against the manifest module. It had still been reading flat
  `lit_action_*` records. Creating a publication through the CLI remains broken.
- `update-protocol`: proposes only the step that is missing, and takes the group id from the facet
  instead of predicting it.

Group `s2s@0.1.2`, id `4`. Seven actions, six new CIDs (`prep`, `render`, `update`,
`maintain-cache`, `repoint-archive`, `decrypt`). Document filed.

Publications move by setting `manifest_version` to `0.1.2` on their records module.
`test.soul2soul.eth` is still on `0.1.1`.

Tag `a7fb34c`, the tree that was pinned; `config/0.1.2.json` was written after it and carries the
`safeTxHash`.

## 0.1.1 — 2026-11-17 (tagged 2026-11-18, backfilled)

The first version the tooling produced end to end: a manifest document with its own number, its own
Lit group, and action CIDs nothing later may change. Tag `13e90bf`, the last commit that wrote
`config/0.1.1.json`; the pin itself is that file's `safeTxHash`.
`0x40286471030e13cc1b5bac2c860811900b065d12952eeed2120df0b038047d35`, group `s2s@0.1.1` id `2`,
seven actions.

- The manifest document moved off the records module's flat keys into `S2SManifestModule`, write-once
  per version; `shared` and the action bundle's `getManifest` both read it there.
- A new publication pins `manifest_version` on its own records module, in the batch that enables its
  modules, and only when absent.
- One Lit group per version, because `removeAction` would strip hashes an older publication still
  calls; `actions:group` writes `config/<version>.json` and refuses a version that already exists.
- `NAME` says the role, `VERSION()` says the build: `0.1`, with older `V<n>` names still accepted.
