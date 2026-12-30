# SPEC-author-shared — the authoring seam in `shared`

> **Parent:** [SPEC-author](SPEC-author.md) — the authoring front door. Canonical catalog:
> [SPEC-shared](../system/SPEC-shared.md) (this file does not repeat it — it describes the *seam* the
> authoring hosts import through).
>
> **Type:** seam spec. It exists because "authoring" is the one thing every host does and no host
> owns: the pure half lives in `shared`, and the rule for what may enter that half is the load-bearing
> part.
>
> **Audited against live code:** 2026-12-18.

---

## Responsibility

`shared` holds the **pure orchestration and primitives** for authoring: note parsing, tag → publication
resolution, content building, revoke-path derivation, publication-safe deployment sequencing,
the render orchestrator, and the injected-dependency interfaces. It holds **no** runtime adapters —
no env, no key handling, no chain client, no process, no filesystem. Each host supplies those.

The `authoring/` module (`shared/src/authoring/`, added 2026-10-18 with the binary) is the host-agnostic
core of that. `author-cli` consumes it; `neutralpress` still carries its own `parseNote`, `ens-tags`
and `revokedPathFor` copies.

## The `authoring/` module

| file | role | consumers |
|---|---|---|
| `note.ts` | `parseMarkdownNote` — frontmatter + body → `ParsedNote`: `contentId, postType, locale, tags, parent, position, encryption, title, label, slug, content, summary, custom, publications, genesis, frontmatter`. `label` is the manuscript's short public name, trimmed, with a blank or non-string value resolving to `null`; it is public but outside the digest, so it is kept out of `custom` by `KNOWN_FRONTMATTER_KEYS` (in the bag it would enter the body and change the objectId), and it rides on the public part instead. The leading `# ` title is read after leading whitespace is stripped, matching neutralpress's trimmed body. `slug` is the frozen URL slug: a non-empty string frontmatter `slug` wins (trimmed), otherwise it falls back to `slugifyTitle(title)`; it is also in `KNOWN_FRONTMATTER_KEYS`, so a stored slug never leaks into `custom` | author-cli (neutralpress still keeps its own `parseNote`) |
| `tags.ts` | `--s2s` publication tags in frontmatter → target publication | author-cli (neutralpress keeps its own `content/ens-tags.ts`) |
| `links.ts` | publication/site link derivation from resolved config | neutralpress (`pagePathFor`, re-exported through `render/render.helper.ts`); safe-app (`previewLink`, `s2s-deals-tab.ts:958`) |
| `revoke.ts` | `revokedPathFor` + the locale-prefix fallback | none yet — neutralpress keeps its own `revokedPathFor` in `publication/revoke.ts` |
| `../tree/` | the action-safe content-addressed author tree and CAR resolver: `tree.ts` (`<branch>/<collection>/<key>` paths, dag-json root/branch/collection nodes with `{ '/': cid }` links, `buildAuthorTree`, `readAuthorTree`), `cid.ts`, `cbor.ts` (`decodeDagCbor`), `car.ts` (`parseCarV1`, `parseAuthorTreeCar`) and `resolve.ts` (`resolveAuthorTreeBranch`, `resolveAuthorTreeBranchFromCar`/`{ expectedRoot }`) | author-cli (`s2s tree add` / `s2s tree show`) imports the model through the root barrel; protocol actions import the same module through `./lit-actions` |
| `publication.ts` | `resolvePublicationSafe` / `resolvePublicationModules` / `subdomainOf` — ENS name → Safe, then module resolution: a CREATE2 factory's prediction when the `publication_factory` record is passed (the address is read before it is deployed), the Safe's `NAME()` scan otherwise, which is also the only route for a V2-created publication | author-cli |

Reachability rule: `authoring/` is exported **only** from the root barrel (`shared/src/index.ts`)
and deliberately **not** from `./lit-actions` — it pulls `yaml`/`marked`/`slugify`, and the action
entry must stay runtime-free and zod-free (INV-7). The pure tree module lives under
`shared/src/tree/` instead: it has no node builtin, zod, ethers, yaml or other authoring dependency,
is re-exported by `authoring/index.ts` for existing root-barrel imports, and is exported directly
from both the root barrel and `./lit-actions`. Verify against the resolved action bundle, not the
import list, when adding anything there.

## Entry points (the wrong import is a wrong bundle)

| import path | what an authoring host gets | who |
|---|---|---|
| `@s2s/soul2soul-shared` | everything, including `authoring/`, identity, rendering, publication, ABIs | neutralpress, 0xobsidian (esbuild), author-cli (esbuild) |
| `@s2s/soul2soul-shared/safe-app` | `getManifest`, `LitService`, types, `cid-view/`, `ConfigBuilder`/`AssetsBuilder`, `S2SIPFSMethods` | safe-app (Vite) |
| `@s2s/soul2soul-shared/lit-actions` | types + ABIs + action-safe pure modules, including the author tree model, CAR v1 reader, DAG-CBOR decoder and branch resolver | protocol actions |
| `@s2s/soul2soul-shared/rendering/action-io` | zod runtime schemas | one action (`render`) |

## What each host actually imports

- **`0xobsidian`** — `LitService`, the type catalog (`S2SContentInfo`, `S2SPublicationConfig`,
  `S2SRipple`, `S2STemplateConfig`), Lens helpers, content types. It is an opaque dependency supplier
  to the rest: `shared` treats it as `any` at the `createTxRunner(oxo, chain)` seam
  ([SPEC-author-hosts](SPEC-author-hosts.md) AD-1).
- **`neutralpress`** — `getManifest`, `renderwithLitActions`, content types, `runFilecoinLeg`,
  `newPublicationSafe` + `buildNewPublicationDeps`, `createL1Runner`/`createL2Runner`.
- **`author-cli`** — the authoring seam (`parseMarkdownNote`, `extractFrontmatter`,
  `buildContentItem`, `noOpEncrypt`, `renderwithLitActions`, `runFilecoinLeg`, `toPreviewLabel`),
  publication resolution and encoding (`resolvePublicationSafe`, `resolvePublicationModules`,
  `subdomainOf`, `S2S_ENS_SUFFIX`), the builders and constants (`AssetsBuilder`,
  `ConfigBuilder`, `parseGitHubUrl`, `COLLECTION_MANIFEST_FILENAME`, the module-kind constants, the
  generated ABIs), and the runner types (`TxRunner`, `S2SIPFSMethods`, `buildFallbackRpcs`, `toBytes32Id`). Nothing from
  `neutralpress`/`0xobsidian` internals — the blank-slate rule forbids it, and the CLI writes its
  own node adapters.
- **`safe-app`** — the `/safe-app` entry (`shared/src/safe-app.ts`): the manifest, types, cid-view,
  heal, IPFS methods, config/assets builders. The deals tab also imports `previewLink`,
  `renderwithLitActions` and `toBytes32Id` from the root barrel (`s2s-deals-tab.ts:4-11`).

## The injected-dependency seams

Authoring is parameterized by narrow interfaces, never by concrete clients:

| seam | shape | hosts supply |
|---|---|---|
| `TxRunner` | read/write tx dispatch, `createL1Runner`/`createL2Runner` bridge | oxo EOA runner, Pimlico Safe runner, SafeAppsSDK proposer |
| `S2SIPFSMethods` | add/cat/dag + `backupToProviders` + `runFilecoinLeg(onFailure)` | kubo clients per runtime |
| `FilecoinCarBuilder` | browser/node subpath split | safe-app browser builder, node builder in the CLI |
| `LitService` | Chipotle REST client + usage keys | shared, constructed by the host with its own env |

**Extension rule (blank-slate, AD-2):** do not grow a universal host abstraction until a *second*
host needs it. The binary was written as a fresh adapter set on purpose; reuse-everything made the
design worse, and the existing seams are the whole permitted surface.

## Gotchas

- **`@filoz/synapse-sdk`** (transitive via the Filecoin module) has no `exports`/`main`, which node ESM
  resolution rejects. Fine under esbuild (bundled) and node CJS; **any vitest test that imports the
  Filecoin adapter fails to load**. Keep Filecoin-free logic in its own module so unrelated tests never
  pull that graph (this is why the CLI isolates frontmatter writes in `src/lib/frontmatter.ts`).
- **`parseMarkdownNote` uses the filename as the fallback title** and slugifies it. Pass the
  **basename**, not an absolute path, or the slug becomes the path with `/` stripped
  (`/home/…/whitepaper-author.md` → `homejoerawhitepaperauthor`) and that becomes the rendered path.
- **`res.path` from the render pipeline is already root-absolute** (`/1-introduction/`). Join, do not
  concatenate, when building preview/prod URLs.
- **`runFilecoinLeg` fails open by design** — an unresolvable publication degrades to a warning, so an
  upload never fails on the durability leg. Do not "fix" that into a throw without checking the hosts.
- **`tree/` is action-safe; `authoring/` is not.** Keep new tree readers/resolvers in
  `shared/src/tree/` and import them through the root barrel or `./lit-actions`. Do not import
  `../authoring` from it, or node builtins/zod/ethers/yaml reach the action bundle.
- **`authoring/` is not the identity layer.** The EIP-712 digest and the body hash live in
  `shared/src/manuscript/identity/` (`jcs`, `sign-content`, `signing-view`, `verify-content`,
  `contract-id`); the `authoring/` module builds neither.
