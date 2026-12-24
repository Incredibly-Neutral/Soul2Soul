# PRESS — the only place plaintext is held

Read against: `~/code/polyphony/whitepaper/press.md` (2026-10-29).

Branch: [SPEC-protocol-actions](SPEC-protocol-actions.md) — PREP → RENDER → UPDATE, the I/O contract, the decision tree.
Pictures: [publish](../../prototype/diagrams/press-publish.md) and [preview](../../prototype/diagrams/press-preview.md)
— each run from job to result, render then update, and [what the runs share](../../diagrams/press-gates.md).

The press is the only party that must hold a manuscript decrypted, and it holds it in order to do
two things: open it to the people a gate names, and turn it into pages. Everything else the press
does is checkable after the fact — the code it ran, the page it built, the root it recorded. Only
the moment of decryption is not, which is why the protocol spends its trust here and nowhere else.

Two things therefore have to hold before anything else in this file matters: the runtime is sealed
enough that the operator cannot see in, and the operators are constituted so that colluding against
an author's or a publication's rights is not a realistic option (PRESS-1, PRESS-2). Neither can be
proven by reading code; both are properties of a deployment, and a reader of this file should treat
them as the assumptions the rest of it stands on.

What *can* be stated as a requirement is what the press must do with the plaintext once it has it
(PRESS-3 to PRESS-9): keep its keys inside, decrypt only on a gate, build only from content the
publication itself put on the ledger, sign what it built, and record one hash for the whole site
against the publication's name.

---

## PRESS-1 — sealed, and able to say which code ran

The press MUST run in a runtime that keeps its code and its keys hidden from everyone, its operator
included, and that MUST be able to attest which code is running.

Note: "attest" is a statement about the code's identity that anyone can check afterwards. It does
not require trusting the operator's word, but it does not by itself prove the hardware kept its
promise — that part is a trust the protocol places and cannot verify from here.

## PRESS-2 — operators that will not collude

An implementation MUST constitute the operators of that runtime so that colluding against the
rights this protocol gives authors and publications is not realistically available to them —
whether by federated governance over a diverse set, or by making defection cost more than it gains.

## PRESS-3 — the keys stay inside

The press's keys for decryption and signing MUST stay inside the runtime. They MUST NOT be
exportable to the operator, and a copy of the code running elsewhere MUST NOT carry them.

There MUST be a way to rotate each key and a way to recover it.

## PRESS-4 — decrypt only on a gate, in the same execution

The gates MUST be part of the code the runtime attests. A manuscript MUST be decrypted for anyone
only in an execution that first asks a gate and gets a pass, against the ledger state read at that
moment (GATES-6).

Note: the requirement is about the order inside one execution, not about policy. Whoever runs the
press cannot skip the gate by asking differently, because the gate is in the code that holds the
key.

## PRESS-5 — pure functions, addressed by their own content

Every function the press runs MUST be pure: given the same input and the same ledger state, the
same output. Each MUST be addressed by the hash of its own code, and the set of them MUST be
published by the implementation's governance.

Note: running a copy of a function MUST NOT get anyone past a gate. What a copy lacks is the key,
not the code.

## PRESS-6 — templates and configuration only as the publication recorded them

The press MUST build a publication's pages only with templates and configuration that the
publication has recorded on the ledger by content address. A request MUST NOT be able to substitute
either.

## PRESS-7 — monetized text is encrypted again under the reader gate

Where an agreement monetizes a manuscript, the press MUST encrypt the rendered text again under the
reader gate before any reader can reach it. What a reader receives MUST NOT be the plaintext the
press decrypted.

## PRESS-8 — a signed colophon for every page

Every page MUST carry a colophon signed by the press. It MUST bind at least: a hash of the page
itself, the manuscript the page was built from, and the agreement under which it was built.

Note: the colophon is what a reader checks (READER). It is a claim *by the press*, and it is worth
exactly what PRESS-1 and PRESS-3 are worth.

## PRESS-9 — one hash for the site, recorded against the name

The press MUST record a single hash covering all of the site's pages and assets on the ledger,
against the publication's name, in a transaction the press signs itself.

Note: how that hash is formed is not specified here — only that one value covers the whole site and
that changing any page changes it. A reader resolving the name to that value is resolving to the
site as a whole, not to a listing of pages that could disagree with it.

---

# This implementation

Built as actions executed inside a TEE enclave (Lit V3, Chipotle): the key is derived in-sandbox and
never leaves it, and the key, the permitted action CIDs and the usage key are bound on the ledger as
a Lit Group on Base.

The actions are `prep`, `render`, `update`, `maintain-cache`, `repoint-archive`, `render-dev`,
`encrypt` and `decrypt`. Seven are Lit actions, bundled deterministically and registered by the hash
of their build; `render-dev` is built and pinned the same way but is not registered, because it runs
on the Bun runner with no key. The render action verifies the latest item it fetches against the
`objectId` recorded for the latest version when one exists, and reads entries with no recorded id
without that check.
`prep` builds the job list, `render` turns one manuscript into one
page, `update` assembles the tree and records its root. `encrypt` encrypts a body under the PKP and
returns the ciphertext. `decrypt` opens an author's draft: it asks GATES-1's gate, reads the draft
entry at the block the gate judged it at, cats that entry's CID, parses the item's `s2s` body as JSON
(`bodies.s2s` on a v3 item, `body` on a v1/v2 item; an item carrying neither, or one that does not
parse, is refused), decrypts it, and releases the plaintext only if it hashes to
`public.plaintextHash`. `maintain-cache` and `repoint-archive` maintain the per-publication cache
pointer, and `render-dev` renders an injected template, partials and plaintext body with no chain,
key or upload, for the starter dev kit. `prep` also accepts the id `init`: it selects the `home`
template and emits one job for `/` with no manuscript. `render` admits that job through `canPublish`
in both publish and preview, and when that is false makes the same publication-author check against
`renderedContentIds[0]`; an init job has no id of its own, so a bare init request has no
`renderedContentIds[0]` and is refused, while `renderedContentIds[0]` = `init` hashes to an id
whose `authorOf` is zero (`authorOf(init) = 0`) and is refused. It skips
the body fetch, decrypt, revoke check, collections and
slug-change detection, and renders empty template data with every collection slug as an empty array;
its colophon has identifier `init` and no author node, while the publication node still names the
publication Safe. `update` writes it through the normal root path and path gate.

## Readings

- **The record anchors a version.** `makeOffer(genesis, objectId, cid)` records each appended version's
  `objectId` on the publication module. `getLatestObjectId(genesis)` returns only the latest version's
  recorded id; there is no per-index getter. The press anchors the latest entry it reads by comparing
  the fetched item's `objectId` with it and refuses a mismatch.
  An entry from an older module or a version appended before V0_2 has no recorded `objectId`; the press
  skips the comparison and reads it unanchored. The old first-version genesis anchor is removed,
  because it refused a note created in one publication and later offered to another.
- **PRESS-8's colophon** is the signed JSON-LD block the renderer injects into every page: a SHA-256
  of the hashed page region, the manuscript's genesis and, when the item carries a plaintext hash,
  that hash and, when it has one, the item's CID, the author that the publication module's
  `authorOf(genesis)` names, the publication's identity, and the publication module as the licence.
  The genesis record is the page's authorisation: `authorOf(genesis)` names the author. The hash
  covers the page *without* the colophon, and the colophon is inserted outside the hashed region by
  construction, so signing does not invalidate the hash it carries.
- **PRESS-9's "one hash"** is an IPFS directory root: the press assembles the site as a directory in
  a mutable filesystem, pins it, and writes the resulting root CID as `contenthash_wrapped` on the
  publication's name. The directory CID is a Merkle root over every page and asset, which is the
  property PRESS-9 asks for; the press does not assemble a Merkle tree of its own.
- **PRESS-9's "the press signs itself"** — the write transaction is signed by the press's own key,
  never by an operator's, and the same key signs the colophon.

## Additions

Things this implementation does that the protocol does not require. Recorded here; deliberately
absent from the public docs.

- **Deterministic builds.** The same sources produce byte-identical bundles, so the hash a reader
  sees attested can be re-derived by anyone from the repository. This is what makes PRESS-1's
  attestation checkable rather than trustable; it is not a protocol requirement, since a protocol
  cannot require a particular build system.
- **A page may be built with content missing.** Data failures are classified (config, template,
  data); config and template failures fail the build, and so does a failed signature on a
  publish, because a published page without its colophon is not a page. Unavailable content items
  are dropped from the page and reported. Template failures include a missing referenced partial
  and a render that produces nothing, so a page is never published with its header, footer or body
  block silently absent. The protocol says nothing about partial pages — it says a page carries a valid
  colophon, which this still satisfies.
- **Removal, and the condition on it.** Withdrawing a manuscript returns the job with its path and
  no html, and the update removes that path from the tree — but only after checking on the ledger
  that no agreement is in force over it. Removal is not a protocol requirement; it is what GATES-4's
  "has carried" is for.
- **A path gate.** Before a page is written to a path, the incumbent page is read for its genesis,
  and a page naming a different genesis is refused while an agreement is in force. A page without
  the JCS marker never reaches this gate: verifyProvenance refuses it first. It is a repair, not an
  invariant.
- **A starter homepage.** A new publication may receive a home page before any manuscript exists.
  The render request names `init` in place of a manuscript; the press renders the `home` template
  with empty fields and empty collections, signs the colophon with identifier `init` and no author
  node, and the publication node still names the publication Safe. Update writes it to the root
  through the same path gate: an existing `init` root is a refresh, a root carrying a different
  genesis is refused while an agreement is in force over it and replaced when no agreement holds,
  and other pages in the tree stay untouched. The protocol's PRESS-8 names a manuscript in the
  colophon; this page has none, so the identifier is the literal `init`.
- **One root, several names.** A publication may list aliases, and the same root is written to each
  name in a single batch; removing an alias clears its record. The protocol speaks of *the*
  publication's name; this treats extra names as additional doors to one root.
- **A cache pointer.** A second text record per publication points at a content archive the render
  reads collections from. It is a performance path and is explicitly non-authoritative: a failed
  read degrades to fetching each item, and correctness never depends on it. It is not disposable,
  though: after a publish the archive CID is backed up to Filebase, Pinata and Filecoin exactly like
  the site root, so the pointer resolves through the same durability tier even though it can never
  make a page correct on its own.
- **Preview builds.** A request may ask for a build that skips the provenance gate and the ledger
  write. Useful for authors; not a guarantee, and never reachable as a published page.
- **Publication-owned tree reset.** Recorded in `gates.md` — a holder may clear the site outright.

## The name a listing shows

A v2 manuscript may carry `label`, a short name its author wrote that sits outside the digest
(ADR-003). It names the manuscript in the author's drafts list and the publication's offer
rows, which read it from their own records. It is never given to a render: `toBody` and
`mergeDecrypted` carry no label, so a template has no label to show, and a collection filter
naming `label` is a `config:` error rather than a filter that matches nothing. The stored item
and its parsing schema still carry the label. The press does not substitute a genesis id for a
missing label — displayers that want the fallback resolve `label ?? genesis` themselves. No
press decision may key on a label: it is unsigned, so any relayer can rewrite it.

## Gaps without a proposal

- **PRESS-7 is unbuilt.** Nothing in the press encrypts a rendered page; the gate is checked before
  *decryption* (`hasAgreement` on a publish, or on a preview `hasAgreement` for an agreed item then
  `canPreview` for an offer), and the resulting HTML is uploaded and pinned
  in the clear. A monetized manuscript is
  therefore protected where it is stored and not where it is read: the page that carries it is
  public, and the reader gate never sees it. The invariant stands; the implementation is behind it.
- **PRESS-6 is unbuilt for configuration.** The renderer prefers the config recorded on the module
  when no CID is supplied, but it accepts a config CID from the request and never compares it with
  the recorded one. The templates, template paths, locale paths and the paths a page takes can
  therefore be chosen by whoever triggers the build, and the page that results still carries a
  valid press signature. The templates themselves are fetched by content address, as required; it
  is the choice of *which* config that is unguarded. The update action reads the recorded config
  for the assets and aliases it writes, so those are not the request's to choose.

## Not yet established

- **PRESS-1's sealing.** That the action CIDs are bound on the ledger and the render action's CID
  is named in every page is checkable, and is implemented. Whether the runtime keeps the code and
  keys hidden from its operator is a property of the deployment, not of this repository.
- **PRESS-2's operator set.** Who runs the runtime, how they are chosen and what makes collusion
  unrealistic is a governance fact. Nothing in the repository selects or constrains them.
- **PRESS-5's "published by governance".** The registration path exists — builds are pinned, hashed
  and added to the account in a batch signed by the protocol's safe — but whether that counts as
  publication by governance is a process question this repository cannot answer.
