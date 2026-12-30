# SPEC-author-tree — the author's content-addressed tree

> **Parent:** [SPEC-author](SPEC-author.md) — the authoring front door.
> **Siblings:** [SPEC-author-shared](SPEC-author-shared.md) — where the pure tree
> module lives; [SPEC-author-cli](SPEC-author-cli.md) — the binary that carries the
> commands; [SPEC-author-drafts](SPEC-author-drafts.md) — the optional chain draft log,
> which this tree does not touch.
>
> **Type:** component spec. It covers the pure author-tree model in `shared` and the
> author-side CLI half in `author-cli`.
>
> **Status:** implemented (shared module, CLI tree group, automatic write on offer,
> offline tests). The tree commands make no chain publication, offer, render or draft
> append; the automatic write runs inside a successful offer.

---

## Responsibility

The author tree is one content-addressed namespace for an author's notes, kept as a
DAG under an author Safe's records module. It stores paths, identities and item CIDs,
not item bytes. The shared module (`src/shared/src/tree/`) owns the pure node model,
build/read walk, CAR v1 reader, DAG-CBOR decoder and CAR branch resolver; it is
action-safe and exported from both the root barrel and `./lit-actions`. The CLI
(`src/author/author-cli/src/core/tree.ts` and `src/author/author-cli/src/commands/tree.ts`)
owns note expansion, content-item upload, frontmatter write-back, merge and the `tree`
record.

The tree does not replace the drafts log, the publication log, the works list or the
render. It is a pointer from a Safe to an IPLD DAG of already-uploaded content CIDs.

## Path scheme

Every leaf is addressed as:

```
<branch>/<collection>/<key>
```

- `<branch>` is `drafts` or a publication name; it is a single segment with no `/`.
- `<collection>` is a group such as `posts` or `pages`; a single segment with no `/`.
- `<key>` is the note's stable leaf key: its frozen `slug` from the note (trimmed,
  non-empty), else its genesis when the slug is blank. A key contains no `/`.
  The same key in the same branch/collection replaces the leaf; other leaves keep
  their order and a new key is appended.

Names are deterministic: branches and collections are sorted by UTF-16 code unit
(`compareNames` in `tree.ts`), while folder expansion on the CLI uses bytewise UTF-8
filename order.

## Node formats

All nodes are dag-json semantically and encode as dag-cbor in a CAR. A child reference
is an IPLD link in the form `{ "/": "<cid>" }`.

Root node:

```json
{ "format": "s2s-author-tree/1", "branches": { "<branch>": { "/": "<branchCid>" } } }
```

Branch node:

```json
{
  "format": "s2s-author-tree/branch/1",
  "name": "<branch>",
  "collections": { "<collection>": { "/": "<collectionCid>" } }
}
```

Collection node:

```json
{
  "format": "s2s-author-tree/collection/1",
  "name": "<collection>",
  "items": [{ "key": "<key>", "genesis": "<genesis>", "cid": { "/": "<contentCid>" } }]
}
```

The item's `cid` is the CID of an already-uploaded content item; leaf item nodes are
not put by the tree builder. `readAuthorTree` walks only root, branch and collection
nodes through injected `getNode`, never the item leaves.

## A CAR from a branch root

Because every branch, collection and leaf reference is a DAG link, a CAR exported
from a branch CID carries that branch's collection nodes and the item leaf nodes they
point to in one export. A CAR from the root carries every branch, collection and
leaf. The leaf bytes are the content items already on IPFS; the tree exports the
links to them, not their bytes.

## Shared tree module and CAR resolver

The pure tree module lives at `src/shared/src/tree/`: `tree.ts` (paths, node formats,
`buildAuthorTree`, `readAuthorTree`), `cid.ts` (CID v0/v1 parse and canonical string
encoding), `cbor.ts` (DAG-CBOR decoder), `car.ts` (CAR v1 reader) and `resolve.ts`
(branch resolver). It imports no node builtin, zod, ethers, yaml or authoring-only
dependency. `authoring/index.ts` re-exports it so existing host imports from the root
barrel keep working; `lit-actions.ts` exports it directly (INV-7).

Pure, no-I/O API:

- `parseCarV1(bytes)` / `parseAuthorTreeCar(bytes)` — parse CAR v1 bytes to
  `{ roots: string[]; blocks: ReadonlyMap<string, Uint8Array> }`. The reader accepts
  minimal unsigned LEB128 varints, a dag-cbor header `{ version: 1, roots: [CID links] }`
  and `(length, CID, data)` blocks; verifies each block with its sha2-256 multihash
  (code `0x12`) and refuses unsupported hash codes, non-minimal varints, truncated
  input, trailing garbage, unsupported versions, non-dag-cbor headers, malformed CIDs
  and duplicate CIDs with differing bytes. Block keys are deterministic canonical CID
  strings.
- `decodeDagCbor(bytes)` — decode the node shapes the tree uses: unsigned/negative
  integers, byte strings, text strings, arrays, string-keyed maps, booleans, null and
  tag 42 links (bytes starting `0x00` plus a binary CID) as dag-json links
  `{ "/": "<cid>" }`. Map keys become own properties, so a `__proto__` key neither
  mutates nor is dropped by a prototype setter. Indefinite lengths, floats, other
  tags/simple values, non-string map keys, duplicate map keys, invalid UTF-8 and
  trailing bytes are refused. Text decoding constructs `TextDecoder` lazily and falls
  back to a pure UTF-8 decoder when it is absent, so module load never depends on it.
  The decoder is generic about tag 42 CID hash codes; tree/CAR link validation
  (`canonicalCid` and CAR block verification) enforces sha2-256 (code `0x12`).
- `resolveAuthorTreeBranch(car, branch, opts?)` — accepts a parsed CAR or raw bytes;
  `resolveAuthorTreeBranchFromCar(bytes, branch, opts?)` is the bytes convenience.
  The CAR must carry exactly one root; zero roots and multi-root CARs are refused
  naming the count and root CIDs. The root may be the root node
  (`AUTHOR_TREE_FORMAT`, resolving `branches[branch]`) or the branch node itself
  (`AUTHOR_TREE_BRANCH_FORMAT`, requiring `node.name === branch`).
  `opts.expectedRoot` requires the CAR root CID to equal that CID. The result is the
  validated branch
  `{ name, cid, collections: [{ name, cid, items: [{ key, genesis, cid }] }] }` plus
  the CAR's `blocks` map and `block(cid)` lookup. Node formats, node names, item link
  CIDs, duplicate item keys, missing node blocks and cycles are refused with errors
  naming the branch, collection, key or CID.

Item leaf blocks are content items (UnixFS/dag-pb), never DAG-CBOR tree nodes. The
resolver validates every item link CID but does not decode item leaf bytes; when a
leaf block is present in the CAR its bytes stay available through `blocks` /
`block(cid)`, and branch resolution does not require the leaf blocks to be present.
The resolver reads bytes and structure only: no fetch, no chain, no gate, no decrypt
and no author-cli dependency.

## The `tree` record

The pointer sits on the active author Safe's records module under the exact key
`tree`:

```json
{
  "format": "s2s-author-tree/1",
  "root": "<rootCid>",
  "branches": { "<branch>": "<branchCid>", "...": "..." },
  "updated": "2026-12-29T09:20:00.000Z"
}
```

`root` is the tree root CID; `branches` mirrors each built branch CID; `updated` is
the UTC ISO timestamp of the build. The value is one small JSON string.

It is written with `setRecord` through the author Safe's records module route: resolve
the installed module the same way `works` does (factory → implementation → Safe's
enabled list), prove the Safe solely owns the key or return the call as
`pending-safe`, and after a send read the record back and verify the `root`, `branches`
and `updated` before claiming `written`. A failed read-back or a malformed stored
record is an error, never a silent overwrite. The records module is `onlySafe`; on a
multisig Safe the CLI sends nothing and returns the `setRecord` call for the owners.

## Automatic write on offer

After a successful on-chain offer, the CLI automatically adds the offered item's leaf
to the author tree on the author Safe. The trigger is a successful on-chain offer from
`s2s offer` (default or `--cid`) or `s2s publish`. `s2s upload` and `s2s preview` do
not write the tree. Explicit `s2s tree add` remains for manual branches and drafts.

The automatic path resolves the publication and its records module, reads the `config`
record (key `config` on the publication records module), and fetches the config JSON
through the gateway. It takes the collection entries from
`mapping.templateConfig[].collections` and matches the offered item against each
collection's `filters` with the press filter semantics: every filter object must match,
a value matches by scalar equality or array inclusion, and absent or empty filters
match every item. Collection membership is the union across every
`mapping.templateConfig[]` entry: the tree branch has one collection per slug, while
press resolves each template's collections separately. A slug declared more than once
is included when any matching declaration matches. The branch is the publication name;
the leaf key is the note slug, or the genesis when the slug is blank; the leaf carries
the offered item's genesis and CID. The item is added under every matching collection
slug.

A malformed filter set is refused and reduces to the fail-open warning: `filters` that
is not an array, a filter entry that is not an object, or a filter on `label` (press
also refuses label filters). For an encrypted stored item on `offer --cid`, `title`,
`slug` and `custom` in the matching view come from the current note because the stored
body is ciphertext. Membership affects only tree placement, not gates or integrity.

The existing `tree` record is read, merged and preserved: other branches, collections
and leaves stay as they are. Tree nodes are pinned through the same durability helper as
`tree add`; non-drafts branches attribute pins to the branch name, and drafts to the
offered publication. The record is written with the same read-back proof. `publish`
writes the tree before its render.

The automatic write is fail-open. A missing records module, a missing or unreadable
config, malformed filters, no matching collection, a malformed tree record, a
pending-safe multisig or a write failure warns on stderr and never fails an offer that
already landed. Pending-safe sends nothing. The offer's own success point is unchanged.

## Commands

### `s2s tree add <path...> --branch <name> --collection <name> [--publication <ens>] [--json]`

- **Paths.** Each `<path>` is a note file or a folder. A folder expands to its `.md`
  files in bytewise filename order, skipping `_collection.md`. Every note is parsed
  with `parseMarkdownNote` using its basename (never the absolute path).
- **Publication.** Each note's content item publication resolves as: explicit
  `--publication`; else the note's frontmatter `publications` entry (the same
  normalisation as `resolvePublication`); else the branch name when the branch is not
  `drafts`; otherwise a usage error naming the note.
- **Encryption.** Same rules as `upload`: default encrypted; only YAML `false`,
  `null`, `0` or `""` opt out. The existing `buildEncryptFn` runs before upload, so a
  missing `LIT_USAGE_KEY` or `protocolInfo.pkp` fails closed before any bytes leave.
- **Content item.** Built with `noteSigningInputs` + `buildContentItem`, using the
  author Safe address from `authorSafeState`, and uploaded as 2-space JSON via
  `addToKubo(..., 'content.json')`. Genesis is the note's existing frontmatter
  `genesis`, else the new item `objectId`.
- **Frontmatter write-back.** The same schema and conditions as `upload`, through the
  shared `writeNoteFrontmatter`/`upsertFrontmatter` helpers: `genesis`, `author`,
  `creation_date`, `slug` (when absent), `modified_date`, `cid`, `encrypted`,
  `post_type` (when missing), and the legacy `kubo_cid`/`encryption` keys removed.
  A rerun reads the written `genesis` and replaces the same key.
- **Merge and build.** The existing `tree` record is parsed and its root resolved via
  `readAuthorTree` with `dagGet`; new items merge into `<branch>/<collection>`,
  replacing a leaf with the same key and preserving every other branch, collection
  and leaf. `buildAuthorTree` rebuilds bottom-up with `dagPut` (node names
  `<branch>.json`, `<collection>.json`, `root.json`). Validation, duplicate-key checks
  and content-item build all run before upload; a failed build writes no record.
- **Durability.** Each uploaded content item CID and each built tree node CID
  (collection, branch and root) is scheduled through the same fire-and-forget
  durability helper as `authorWrite` (`core/durability.ts`): Filebase and Pinata,
  plus the Filecoin leg only when configured. An item uses its resolved publication
  for Filecoin attribution; a tree node uses its branch name when the branch is not
  `drafts`, else the first item's publication. A node with no publication skips only
  the Filecoin leg; Filebase and Pinata still run. The helper is never awaited, and
  provider failures or misses warn on stderr without failing the command or the
  record write. The record write remains the command's success point; there is no
  retry and a provider outage only produces warnings.
- **Output.** Human lines plus a `--json` result with `action: "tree.add"`, `branch`,
  `collection`, `items` (each note path, `key`, `genesis`, `cid`, publication,
  `frontmatterWritten`), `root`, `branches`, record module and write state
  (`written` or `pending-safe`, with `safeTxs` when pending). Every sent write is
  proved by the read-back record.

No draft append, no offer, no render and no publication chain write happen in
`s2s tree add`; an offer writes the tree only through the automatic path above.

### `s2s tree show [--json]`

Reads the active author Safe's `tree` record, resolves the root through `dagGet` and
`readAuthorTree`, and prints every branch, collection and item path with its CID.
When no `tree` record exists it prints `no author tree record yet` and exits 0 with
`root: null, branches: []` in JSON. It exits non-zero only on a read or parse failure
(missing record-module, RPC/read error, malformed record, missing or malformed node).

## Deliberately not done

- No draft append, no offer, no render, no publication module write and no chain
  publication record in the tree commands. The tree record is the only chain-adjacent
  write they make; the automatic path runs after an offer made elsewhere.
- No per-branch keys and no per-item encryption key. Encryption is the protocol PKP
  and opening an item remains the gates' decision; the tree is a namespace of
  links.
- No deletion, history, rename or dedupe of leaves beyond replacing by key.
- No CAR export command here; a reader can export from the root or a branch CID with
  the existing DAG export path. The shared resolver reads that CAR, it does not fetch
  or decrypt item leaves.

## Gotchas

- **CAR tree nodes are dag-cbor, item leaves are not.** The shared resolver decodes
  root, branch and collection nodes as DAG-CBOR and validates every `{ "/": cid }`
  link as a sha2-256 CID, but item leaves stay opaque block bytes. A CAR missing an
  item leaf still resolves the branch metadata; a CAR missing a tree-node block does
  not.
- **Folder order is bytewise.** `expandNotePaths` sorts UTF-8 bytes, not locale
  collation; `_collection.md` is skipped. Duplicate keys across notes in one run are
  refused before upload, naming the key and both files.
- **Rerun idempotence depends on the frontmatter write-back.** The first run writes
  `genesis`; the next run reads it and preserves the tree identity even though the
  content item's `item.objectId` can differ with a new `modified_date`.
- **`dagGet` returns parsed dag-json.** Links come back as `{ "/": "<cid>" }`, which
  is what `readAuthorTree` expects; passing raw bytes or a different link shape is a
  parse failure.
- **Multisig records writes are `pending-safe`.** Nothing is sent and the record does
  not change until the Safe's owners execute the returned `setRecord` call; the DAG
  nodes built for the proposal are already on IPFS at their CIDs.
- **The record and the DAG can diverge if someone edits the record outside the CLI.**
  `show` trusts the record's `root` and resolves the DAG; the CLI refuses to parse or
  overwrite a malformed record rather than repairing it.
- **Drafts/non-publication branch pins can warn when Filecoin is configured.** Pinning
  a tree node or item whose publication name does not resolve may log a Filecoin
  backup warning per node or item; Filebase/Pinata pins still run and the command
  succeeds.

## Test seams

The core ingest takes `TreeIngestDeps`: `safeState`, `readFile`, `writeFrontmatter`,
`buildEncrypt`, `buildContentItem`, `upload`, `dagGet`, `dagPut`, `pin`, `now`,
`readRecord` and `writeRecord`. Production wires `pin` to `scheduleDurability`. Tests
use an in-memory DAG and record map with no network, chain, Lit or Kubo, and cover
folder expansion, publication resolution, merge preservation, replacement by key,
duplicate-key refusal before upload, missing-key fail-closed, frontmatter write-back,
idempotent rerun, record shape, read-back proof, pending-safe, durability scheduling
for every item and tree-node CID exactly once, warning-only pin failures, and the
command JSON/human output.

## Safe-to-change

- 🟢 new node fields appended at the end of a node with the format version bumped when
  the contract changes; new collection/branch metadata; additional show formatting.
- 🔴 the path scheme and node link shape; the record key `tree`; the record's
  `format`/`root`/`branches`/`updated` fields; the read-back proof; the default-encrypt
  rule and fail-closed missing-key path; preserving other branches/collections on add.
