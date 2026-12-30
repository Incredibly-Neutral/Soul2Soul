# SPEC-protocol-actions

> **Audited against live code:** 2026-08-03; **partial re-audit 2026-08-06** for the Lit fetch-budget
> fix, `evmRead` failover, MFS tree-path removal (`remove`), and slug-override propagation (see
> handoff `handoff-actions-fixes-and-remove.md`). **Constants extraction implemented 2026-08-07**
> (see handoff `handoff-actions-extract-constants.md`) — `libs/constants.ts` + `renderer/constants.ts`
> deleted; gateway + RPCs now arrive via the `endpoints` action input (GAP-9 action-side resolved;
> orchestrator `rpcs` source still unwired, see handoff §6). **Tree-mutation integrity gate implemented
> 2026-08-07** (see §A3 Decision Tree below). **Request-budget re-audit 2026-11-26** for the
> per-invocation read cache, the update action's single destination read and fail-closed answer, and
> update batching. Sub-component paths and the Lens→module migration
> are reconciled to current code where today's work touched them; the ripples/collections narrative
> is confirmed against `prep`.
>
> Component spec for `src/press/actions/` — the Lit Action pipeline (the "neutral publisher").
> Read **SPEC-00** first. This spec follows the SPEC-00 §7 template and doubles as the
> **I/O contract** for unit/integration tests: every action's Inputs/Outputs table is also its
> fixture definition.
>
> Invariants carried by this component: INV-1, 2, 5, 6, 7, 8, 9, 11 (see SPEC-00 §4).

---

## Responsibility

Owns: turning licensed content into signed, addressable HTML and anchoring the site root
on-chain. Specifically — resolve a publication, enforce on-chain access, decrypt, render,
sign provenance, assemble the IPFS site tree, write the root.

Does **not** own: authoring/encrypting content (neutralpress), publication/Safe/module creation
(neutralpress), config/asset _production_ (safe-app), or the trust enforcement itself (Lit/Chipotle
enclave + on-chain groups — this code only _runs inside_ that).

Runtime: each action is a self-contained `main({...inputs})` function bundled to one file, fetched
by CID, executed on Lit nodes or on the Bun runner by the render mode. Globals: `ethers@5`,
`Lit.Actions.*` (see `action_globals.ts`). **No Node built-ins** beyond the shim (INV-7).

---

## Sub-component map

| Path                       | Role                                                                                                                                                              | State                                                                              |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `prep/main.ts`             | Stage 1 — build `jobs[]` from contentIds (cheap, no signing); `init` selects the `home` template and emits one root job; the ripple `fetchByPublication` read may use the optional author-tree loader for four or more entries | live                                                                               |
| `render/main.ts`           | Stage 2 — per-job: gate → decrypt → render → colophon (signed on publish, no `proofValue` when `unsigned`) → upload HTML                                                                          | live                                                                               |
| `update/main.ts`           | Stage 3 (merged) — assemble MFS tree, **remove stale paths**, pin, write root                                                                                     | live                                                                               |
| `render-dev/main.ts`       | Dev kit — renders an injected template, partials and body, then returns HTML; no chain, key or upload (Bun runner only)                                          | live                                                                               |
| `maintain-cache/main.ts`   | Publish tail — re-derives the content archive from chain + IPFS and writes the `content_cache_<publication>` pointer with `setText`, gated by `canPublish`; the drift refetch may use the optional author-tree loader, then the same `judgeRefetchedItem` and pointer-write flow | live                                                                               |
| `repoint-archive/main.ts`  | Recovery — writes that pointer to a caller-supplied archive CID after the archive reconciles to full deal coverage, gated by `canReset`                           | live                                                                               |
| `cbor/`                    | old root-builder                                                                                                                                                  | **gone** — merged into `update` (GAP-5 ✅); not in the group's permitted set       |
| `renderer/`                | Handlebars render (`renderHTML`)                                                                                                                                  | live                                                                               |
| `render/config.ctrl.ts`    | `getConfig`, `getTaskConfig`                                                                                                                                      | live                                                                               |
| `render/data.ctrlr.ts`     | `initTemplateData`, `fetchCollections`, path helpers; bootstrap `fetchByPublicationDetailed` and archive drift refetch may use the optional author-tree loader for four or more entries | live                                                                               |
| `render/metadata.ts`       | `addAndSignMetadata` (provenance)                                                                                                                                 | live (see GAP-1, GAP-2)                                                            |
| `libs/protocol.factory.ts` | in-action `getManifest` — the document, one `getManifest()` call on the hardcoded manifest module                                                              | live (dup of shared, see Gotchas)                                                  |
| `libs/ens.factory.ts`      | `getDomainOwnerAndModules` — the publication and records kinds are read from the factory the manifest document names, and nowhere else; `moduleAddress(safe, kind)` per kind, answer needs code | live |
| `libs/module.factory.ts`   | `getLatestEntry` / `getAgreements` / `fetchById` / `fetchByPublication` — reads latest cid and latest version's recorded `objectId` (`getLatestObjectId`, latest only, no per-index getter) from the publication module + IPFS cat (replaces `lens.factory`, GAP-10 ✅). The module's published set is `getAgreements(offset, limit)`. Bulk readers accept the optional author-tree loader at four or more entries with per-entry `catFile` fallback; single-item `fetchById` stays cat-based | live                                                                               |
| `libs/author-tree.ts`      | Optional bulk item source — resolves the author Safe's records module (`getModulesPaginated` + ERC-165 `supportsInterface` for `0xebd94196`), reads the `tree` record, selects the publication branch, exports and parses its CAR once per invocation, resolves the branch with `expectedRoot`; never throws, falls back per entry to `catFile` | live |
| `libs/unixfs.ts`           | Decodes UnixFS item leaf blocks (raw or dag-pb, including multi-chunk files) to text for the author-tree bulk read | live |
| `libs/evm.ts`              | `evmRead` (catch-all failover + aggregated error), `evmGetCode` (one `eth_getCode`, same failover), `evmWrite`, `toHexString`                                      | live ⚠ GAP-15 (partly addressed)                                                   |
| `libs/ipfs.factory.ts`     | IPFS cat/add/dag/MFS + `contenthashToIPFS`                                                                                                                        | live (dag/cbor helpers mostly dead)                                                |
| `libs/gates.ts`            | `canPublish`, `canPublicationAuthor`, `canRead`, `hasAgreement`, `isOffered`, `hasPublicationRecord`, `isCallerAuthor`, `canPreview`, `canAuthorVerdict`, `isOutOfForce`, `canReset`, `canReview`, `extractSignerAddress`; the run admission asks `canPublish`, then `canPublicationAuthor` (the publication module's `authorOf(genesis)` naming the proof signer with the proof verified), or on a preview asks `isOffered` on the requested id: an offered one goes to `canPreview`, one the publication recorded but no longer offers (`hasPublicationRecord` via `isGenesis`) is refused before fetch, and one it never recorded goes to `isCallerAuthor`, which admits only the author of the caller's own draft; the preview item gate asks `hasAgreement` for everyone, then `canPreview` for an offer | live |
| `libs/decrypt.ts`          | `decrypt` (`Lit.Actions.Decrypt`, after the run-level admission: `hasAgreement` on a publish (GATES-3), or on a preview `hasAgreement` for an agreed genesis, then `canPreview` for an offered one) | live |
| `decrypt/main.ts`          | GATES-1 — open an author's draft: one `canAuthorVerdict` call for modules, `authorOf` and the owner answer, entry read at the block the verdict names, cat, decrypt, `plaintextHash` check (decisions in `libs/author-draft.ts`) | live                                                                               |
| `encrypt/main.ts`          | encrypt a body under the PKP, `Lit.Actions.Encrypt`                                                                                                                  | live                                                                               |
| `libs/author-draft.ts`     | `decryptAuthorDraft` — the draft decision with injected reads, cat, decryptor and signature recovery                                                              | live                                                                               |
| ~~`libs/constants.ts`~~     | ~~endpoints + hardcoded API keys~~                                                                                                                                | **gone** — extracted to action input `endpoints` 2026-08-07 (GAP-9 action-side resolved; `renderer/constants.ts` also deleted). `rpcs`/`gateway` now threaded through `evm.ts` / `ipfs.factory.ts` / etc. Orchestrator `rpcs` source still unwired (handoff §6). |
| `libs/helpers.ts`          | `fetchWithTimeout`, `addressToUserId`                                                                                                                             | live                                                                               |
| `libs/init.ts`             | `INIT_ID`, `isInitId`, `buildInitTemplateData` — the new-publication homepage job and its empty template data                                                    | live                                                                               |

---

## Shared surface consumed (bundled INTO the action files)

Entry point: **`@s2s/soul2soul-shared/lit-actions`** — **types, ABIs and pure helpers, no Node
runtime** (INV-7). Imports: types `S2SJob`, `S2STemplateConfig`, `S2SBody`, `S2SRipple`,
`S2SPublicationConfig`, `S2SManifest`, `S2SContentInfo`; the contract ABIs
(`Abi_S2SRecordsModuleV0_1`, etc.); the pure identity and collection helpers; and the author-tree
exports `AUTHOR_TREE_FORMAT`, `parseCidString`, `resolveAuthorTreeBranchFromCar`, and
`ResolvedAuthorTreeBranch`.
These compile into each bundled action — they are this package's code, not an external service.
**Constraint:** nothing imported here may pull in a runtime/Node dep (would break the bundle). The
zod validators in shared are deliberately _not_ exported through this entry.

## I/O contract (generic — the per-action contracts in §A are instances of this)

The **definition** of conformant action I/O. The `lit-actions-io` skill is the _procedure_ to
produce it; **if skill and spec disagree, this section wins.** The Consumes/Produces tables in
§A1–A3 are the per-action instances.

**Envelope — every action except `encrypt` and `render-dev` returns one shape.**
`ActionResult<T>` (`shared/src/lit/actions/types.ts`):

```ts
type ActionResult<T> =
  | { ok: true; action: string; data: T; trace: any[] }
  | { ok: false; action: string; error: string; trace: any[] };
```

Discriminated on `ok`; `action` is the tag the action emits (`"prep"|"render"|"single"|"evm-update"`
on the three build stages; `maintain-cache`, `repoint-archive` and `decrypt` emit their own names).
The render action emits `render` on success and `single` on failure. `encrypt` returns
`{ ciphertext }`; `render-dev` returns `{ ok, action: 'render-dev', html, trace }` with no `data`
wrapper. `trace` is on **both** branches → survives a throw. The per-action
`<A>Input`/`<A>Data` interfaces live in `types.ts` (render-dev's are in `render-dev/schema.ts`);
`Data` is the `T`. Types re-export through `@s2s/soul2soul-shared/lit-actions`
(zod-free, INV-7).

**Fatal vs non-fatal — the rule that decides throw vs record.** Fatal (can't produce a result) →
`throw` a **string** naming the offending value → caught → `{ ok:false, error }`. Non-fatal (result
still produced, e.g. one collection item failed to decrypt but the page rendered) → push to `trace`,
stay `ok:true`. Never join non-fatal problems into `error`. `trace` is declared **before** the
`try` so the `catch` returns it too. Throw strings, not `Error` (Bun/Deno serialize `Error.message`
inconsistently). The render's fatal set is explicit: a failed template bundle, a failed fetch of a
referenced partial, an empty render, and a failed signature on a publish all fail the job. An
unsigned preview is not a failure path — it skips only the PKP key read and emits the colophon
without a `proofValue`.

**Validation — client-side only, both ends.** zod schemas live in `shared/src/rendering/action-io.ts`,
reusing the canonical base schemas in **`shared/src/publication/validation.ts`** (never a second
schemas file; SPEC-00 §0). `validate<A>Input` runs **before dispatch** (fail with the field name
before paying Lit cost); `validate<A>Output` validates the returned `ActionResult` **before consume**.
Bundles stay zod-free (INV-7) — the action's own guard is `requireFields` (presence-only:
`undefined`/`null`/`""`; passes `[]`/`0`/`false`, so add explicit shape asserts, e.g. non-empty array).

**Interface↔schema sentinel.** Interface (bundle, zod-free) and zod-inferred type are hand-paired:
`type _Assert = <A>Input extends <A>ActionInput ? true : never`. The sentinels for `single`,
`evm-update` and `maintain-cache` resolve to `true`; `S2SJob.html` is required in both the interface
and `jobSchema`.

**Dispatch — the render mode chooses each stage's transport (SPEC-00 §3).** `runAction` is the only
place a transport is named; everything after is uniform (validate-in → dispatch → check `ok` →
validate-out → consume `data`/`trace`), once per stage, never per branch:

```ts
async function runAction<T>(transport: 'runner' | 'lit', lit, cid, inputs, litUsageKey, label?): Promise<ActionResult<T>> {
  if (transport === 'runner') {
    const w = await fetch(process.env.S2S_RUNNER_URL ?? 'https://run.transport-union.dev/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cid, inputs }),
      signal: AbortSignal.timeout(10_000),
    }).then((r) => r.json());
    // Bun wraps {success,response}. success:false is logged; only a body with no
    // response at all is a throw, with the stage and its logs named.
    if (w.response === undefined) throw new Error(describeMissingResponse(label, w));
    return w.response;
  }
  // Lit: the bundle comes from IPFS_URL, then the Pinata gateway, under a timeout.
  const code = await fetch(`${gateway}/ipfs/${cid}`).then((r) => r.text());
  const envelope = await callWithTimeout(
    (signal) => lit.executeAction(code, inputs, litUsageKey, signal),
    120_000,
  );
  if (envelope?.response === undefined) throw new Error(describeMissingResponse(label, envelope));
  return envelope.response; // Lit: response IS the ActionResult
}
```

`renderwithLitActions` takes a `RenderMode` (`'dev' | 'preview' | 'publish'`) and routes the three
stages: prep is runner in every mode; render is runner in `dev`, Lit in `preview` and `publish`;
update is runner in `dev` and `preview`, Lit in `publish`. `maintain-cache` runs only on publish, on
Lit, and fires on the all-render-failed path when no removal is left to apply: it derives the
archive from chain and IPFS, not from the render, so a page that dies on the request budget does not
leave the pointer naming a snapshot nobody refreshed. The result rides on the thrown
error so the caller can mirror the CID with the pinning services. Every mode makes a single
attempt, publish included: `RENDER_RETRY_ATTEMPTS` is 1 by operator directive (2026-10), because
each retry re-fires the Lit action and re-drains a fresh session's 50-request budget. Fail fast; the orchestrator marks the job failed.

**Two error levels:** the action catches its own throws and returns `ok:false` inside the
envelope, so the runner's `success` flag covers the wrapper only and a body with no `response` at all
throws with the stage and its logs named. Action `ok:false` is a logic failure.
The runner wrapper exists on the Bun path only; `runAction` absorbs it so callers see one shape.
**prep is runner-only** (no signing → never on Lit, in any mode). A separate prod branch that returns
`success:true` on `ok:false` is the bug this structure forbids.

**The two boolean inputs.** The per-action inputs keep `preview` (true for `dev` and `preview`, false
for `publish`) because the deployed actions read it: render uses it in the cache-refresh gate
(`shouldWriteBackCache`), update uses it to skip the on-chain write. From 0.1.4 the render also uses
it to pick the caller admission, the item gate and the revoke rule (see §A2). The render action released in 0.1.4 also
reads `unsigned` (true for `dev` and `preview`); absent or false keeps the signing attempt. A pinned
render action that predates `unsigned` would ignore it on Lit and sign the page, so
`renderwithLitActions` refuses `preview` unless the manifest advertises
`capabilities.unsignedRender`, before dispatching anything.

The same release writes a second capability into the document it files, `capabilities.offerPreview`:
the render action it pins admits a preview caller against the requested id (an id it was never
offered needs no `canPreview`; an offered one does) and opens each item through `hasAgreement` first,
then `canPreview`
for an offer, so an offer may be previewed before it is accepted. Nothing in the press reads the
flag. The safe-app gates a row on neither capability; `shared/src/rendering/sequence.ts`
still refuses `preview` unless the pin advertises `capabilities.unsignedRender`, so every preview
needs that one. The two are filed together by the release, so one pin enables the whole preview.

## Action contracts (= test fixtures)

### A1 — `prep` `main({ publication, contentIds, configCid?, revoke?, endpoints })`

**Consumes**

| field               | type              | source                          | notes                                        |
| ------------------- | ----------------- | ------------------------------- | -------------------------------------------- |
| `publication`       | ENS name          | caller                          | e.g. `alice.soul2soul.eth`                   |
| `configCid`         | `string?`         | caller                          | if absent, `getConfig` reads `config` record |
| `contentIds`        | `string[]`        | caller                          | bytes32 genesis ids; `init` (or a nullish id defensively) selects the `home` template and emits one `/` job without fetching a body. The init job has no manuscript or slug and never produces a slug-change removal. |
| `revoke`            | `RevokeTarget[]?` | caller                          | ids to withdraw; the path is the publication's template's |
| `endpoints`         | `{ ipfsGateway?, ipfsGatewayAuth?, rpcs }` | caller | gateway and RPC lists |

**Produces** `data: { jobs: S2SJob[], remove?: { path, replacedBy? }[] }` — deduped by `id`. `remove` covers caller-named revocations (slug-change removals come from the render action, see A2). An `init` content id reads the `home` template from the config (throwing if absent) and emits `{ id: 'init', templateConfig, path: '/', templateData: undefined, html: '' }`; it does not call `fetchById`, read an old body, or ripple. For a **single** contentId
(`contentIds.length === 1`), also expands **ripples** — i.e. appends _additional re-render jobs_
for pages whose output depends on the published content (see "Ripples vs collections" below).
An item whose stored bytes fail the integrity check is skipped, not thrown: `trace` carries
`{ skipped: [{ genesis, cid, reason }] }` and the rest of the batch still becomes jobs.

**Network/chain:** `getManifest` (one BASE `getManifest()`) then
`getDomainOwnerAndModules` (ETHEREUM + BASE reads); `getConfig` (BASE read + IPFS cat); `fetchById` / `fetchByPublication` (publication module + IPFS); version-log reads for collection planning (BASE reads). Single-item reads (`fetchById`, `getOldBody`) stay cat-based; the ripple `fetchByPublication` read may take bytes from the author tree's branch for the publication when there are at least four entries, falling back to `catFile` per entry (see Library I/O). No signing, no PKP. **Runs on Bun runner.**

**Invariants:** INV-4 (module discovery): the publication and records modules are read from the
factory the manifest document's `publicationFactory` names — not from whichever factory deployed the Safe. It
answers `moduleAddress(safe, bytes32 kind)`, where `kind` is
`keccak256("s2s.module.publication")` (`0x93cd3ffe…`) or `keccak256("s2s.module.records")`
(`0x32af023b…`), derived at bundle load with `ethers.utils.id(...)`; the same pair lives in
`shared/src/protocol/constants.ts` for the app. A Safe the factory has no record of still gets an
answer: `S2SPublicationModulesFactoryV0_1.sol:299-304` returns a fresh prediction, and `address(0)`
when the kind has no implementation set. An answer without code at it is no module, and so is the
zero answer. A revert happens when the document names a factory older than `moduleAddress`:
the read fails, the action fails loudly, and the publication is refused. The code does not separate
that revert from a transport failure, because ethers v5 wraps a transport `SERVER_ERROR` as
`CALL_EXCEPTION` with `data="0x"` (see SPEC-system-contract GAP-15); failing closed is the rule
instead. There is no fallback for these two kinds — no module-list read, no ERC-165 probe, no
`NAME()` match, no CREATE2 version walk. **Not resolved at all:** `MANIFEST_MODULE`
(`0x0CbCB9FbbEA0A8DE0547fDb5389b24edB447873F`, `libs/protocol.factory.ts`) — the bootstrap root,
whose document names `publicationFactory`; it is a CREATE2 deployment of that factory, so its
address is carried rather than discovered. **Different authority, not a different source:** the
author Safe's drafts module lives in `shared/src/gates/modules.ts`, which also
asks a factory for `draftsModuleAddress` (:46-60) — there the
predictions are only probe order, and the Safe's `getModulesPaginated` list (:197) with
`supportsInterface` (:149) decide. This change does not touch that path. **Outside this package:**
the operator tools `scripts/lit/fetch-items.ts` and `scripts/lit/probe-archive.ts` still scan by
`NAME()`; they are pinned to the legacy fleet and use the viem helper from `shared`, not this
package's discovery, so the kind-based rule does not govern them. **Gotcha:** a missing module
throws `modules not found for '<publication>'`, so the envelope is `ok:false`, not an empty job list.

**Slug-change detection:** slug-change removals are no longer detected in prep. Prep still reads
the previous version from the version log for collection planning, but it does not diff slugs or
emit slug-change removals; its `remove` covers caller-named revocations. The render action diffs
the old and new slugs and returns those removals as `data.remove` (see A2 Produces).

---

### A2 — `render` `main({ job, signature, signatureScheme?, authorSafeAddress, configCid, publication, preview, unsigned, renderedContentIds?, maintainCache?, endpoints })`

**Consumes**

| field               | type                                           | source      | notes                                         |
| ------------------- | ---------------------------------------------- | ----------- | --------------------------------------------- |
| `job`               | `S2SJob`                                       | prep output | `{ id, templateConfig, templateData?, html, sourceId?, collectionKey? }` |
| `signature`         | hex sig over `hashMessage("lit actions auth")` | caller      | INV-1; recovery for an EOA, ERC-1271 for a Safe |
| `signatureScheme`   | `'eoa' \| 'erc1271'`                          | caller      | which verifier answers; absent means `'eoa'`  |
| `authorSafeAddress` | `address`                                      | caller      |                                               |
| `configCid`         | `string?`                                      | caller      |                                               |
| `publication`       | ENS name                                       | caller      |                                               |
| `unsigned`          | `boolean?`                                     | caller      | true for `dev` and `preview`; skips only the PKP key read inside `addAndSignMetadata`, so the colophon is embedded with its proof options and no `proofValue`. Absent/false keeps the signing attempt. Read by the render action released in 0.1.4; older actions ignore it. |
| `preview`           | `boolean?`                                     | caller      | true for `dev` and `preview`, false for `publish`. Every deployed render reads it for the cache-refresh gate; the 0.1.4 render also uses it to choose the run's caller admission (`isOffered` on the requested id, then `canPreview`; an id the publication recorded but no longer offers is refused, and an id it never recorded falls to `isCallerAuthor`, which admits only the caller's own draft), the item gate (`hasAgreement` on a publish, or on a preview `hasAgreement` for everyone then `canPreview` for an offer), and to keep an offer-only genesis live in its revoke guard. The update action reads it to skip the per-page add gate, since a preview writes no publication root. |
| `renderedContentIds` | `string[]?`                                  | caller      | the ids the caller rendered; the publish author fallback and the preview admission judge the first, falling back to the body id (an init job has no id of its own, so a bare init request has no first id and is refused, while `renderedContentIds[0]` = `init` hashes to `authorOf(init) = 0` and is refused) |
| `maintainCache`     | `boolean?`                                     | caller      | the orchestrator's cache-drift signal            |
| `endpoints`         | `{ ipfsGateway?, ipfsGatewayAuth?, rpcs }`      | caller      | gateway and RPC lists; required                |

**Produces** `data: { job, html, timestamp, maintainCache?, availability?, remove? }` where `html` = CID of the
uploaded page, `job.path` = interpolated slug path, `job.revoked` set when the gate refused the
decryption, or when the genesis is out of force for this mode, and `remove` = optional
`{ path, replacedBy? }[]` entries for slug changes (old page path, `replacedBy` the content id).
The init job has `job.path = '/'`, `job.id = 'init'` and no slug-change removal.
The orchestrator merges `remove` from successful render envelopes into the update action.

**Sequence (each step is an assertion point for tests):**

1. build the caller's `proof`: `{ signer: authorSafeAddress, signature, scheme:
   input.signatureScheme ?? 'eoa', chainId }`, with digest `authDigest()`
   (`hashMessage("lit actions auth")`) and `bindVerifyProof` as the verifier (INV-1). An EOA is
   proved by recovery; a Safe by its own `isValidSignature`, so the Safe's threshold answers and no
   owner is looked up. `signerAddress` is `proof.signer` throughout — the Safe under `erc1271` —
   never a recovered owner.
2. `getManifest(rpcs)` (in-action) → `S2SManifest` — one `getManifest()` on
   `MANIFEST_MODULE` (the host-side reader makes the same one call), no ENS walk, no `VERSION()`;
   the answer is one JSON document. A missing document, bad JSON, a bad shape or a version that
   disagrees with the one asked for fails here with that reason stated
3. `getDomainOwnerAndModules(publication, rpcs, protocolInfo.moduleFactory)` → `{ multisig, configModule, publicationModule }` (INV-4). The factory names both kinds and each answer is kept only when code sits at it.
4. caller admission, once per run: a publish asks `canPublish`, and only when that is false admits the publication-author path, which reads the publication module's `authorOf(genesis)` and admits the caller when it names the proof's signer and the proof verifies. That path is GATES-4's author whose page the site has carried: it does not ask `isOutOfForce`, read the drafts log, or resolve the Safe's modules. The ids differ: the admission judges the requested id, `renderedContentIds[0]` (falling back to the body id), not the ripple destination. An init job is admitted by `canPublish`; when that is false the same publication-author check is made against `renderedContentIds[0]`. An init job has no id of its own, so a bare init request has no `renderedContentIds[0]` and is refused, while `renderedContentIds[0]` = `init` hashes to an id whose `authorOf` is zero (`authorOf(init) = 0`) and is refused. A preview asks `isOffered` on the requested id first. An offered one asks `canPreview` on that id with the caller's proof. One the publication recorded but no longer offers is refused before fetch via `hasPublicationRecord` (the publication module's `isGenesis`): its offer has ended by retraction or rejection. One the publication never recorded is a draft, and only its author may open it: `isCallerAuthor` admits it when the caller's drafts log records the genesis as theirs and the proof verifies. A caller admitted by neither is refused before the body is fetched
5. `fetchById(signerId)` → body, where `signerId = job.sourceId ?? job.id`. This is a single-item cat read and never uses the author tree. For an init job (`isInitId` on that id) this is skipped; the job is normalized to `init` for metadata/colophon and uses `buildInitTemplateData` (path `/`, empty fields, every template collection slug as `[]`) instead of fetching a body. The init colophon's `identifier` is `init`. It has no author node (there is no manuscript author); the publication node still names the publication Safe and the ENS name
6. `getConfig(configCid, configModule)` → config
7. `initTemplateData(...)` → decrypts body if `body.encryption` (a publish gates on `hasAgreement`
   for the genesis, the renderer's GATES-3; a preview admits an agreed genesis for everyone and an
   offered one only through `canPreview`); sets `revoked`. The init job has no body to decrypt and skips this step, using the empty template data from step 5
8. if the job is a triggered id, the page has a path and decryption did not already mark it
   revoked: `isRevokedByAgreementState(signerId, publicationModule, rpcs, preview)`. A publish
   revokes when `hasAgreement` is false. A preview reads the module's `safe()` and then one
   `canRead(genesis, safe)`, which answers agreement-or-offer in a single execution, and revokes
   on a definitive false. A failed read revokes nothing. The init job skips this check, the archive pointer read and slug-change detection, since it has no manuscript or slug
9. if not revoked: `fetchCollections` → per-item `decrypt` (a publish gates on `hasAgreement`; a
   preview gates on `hasAgreement` first, then `canPreview` for an offer; one decrypt per
   `(genesis, cid)`) → (the init job skips `fetchCollections` and uses its empty `collections`, `drift: null`, `skips: []`; every template collection slug is present as an empty array) →
   `renderHTML` → `addAndSignMetadata` (the colophon; PKP sign unless
   `unsigned`, INV-5) → `uploadFile` → CID. At four or more entries, `fetchCollections` may take item bytes from the author tree for the publication branch on the bootstrap `fetchByPublicationDetailed` path and the archive drift refetch, falling back per entry to `catFile`; the archive blob itself is still cat'd, and every item from the tree still passes the same integrity checks as a cat'd item. A throw on either gate fails the page job; a collection
   item that fails it drops through `decryptCollectionItem`. A failed template bundle, a failed
   fetch of a referenced partial, and an empty render each fail the job here (fatal `template`
   availability entry). A failed signature fails a publish; an unsigned preview skips only the key
   read and emits the signatureless colophon
10. a revoked job: `job.revoked = true`, empty `html`; `path` is kept so the orchestrator can derive the remove entry

**Network/chain:** ETHEREUM+BASE reads (modules, config, gates), the publication module and IPFS
(body/collections), **PKP** for `Lit.Actions.Decrypt` and the metadata signature. Bulk collection
reads may also resolve the author Safe's records module, read its `tree` record, and export the
publication branch's CAR once per invocation; a miss falls back to per-item IPFS cat. **Runs on Lit for
`preview` and `publish`, on the Bun runner for `dev` (unsigned).**

**Invariants:** INV-1, 5, 7, 9, and the gates: a publish admits its caller once against the
requested id (by `canPublish`, or by the publication module's `authorOf(genesis)` naming the proof
signer and the proof verifying; the author path asks no `isOutOfForce`, reads no drafts log and
resolves no Safe modules) and decrypts under GATES-3's `hasAgreement(genesis)`; a preview admits
its caller once against the requested id (an offered one needs `canPreview`, one the publication
recorded but no longer offers is refused, and one it never recorded needs the caller's own drafts
log to name it), then opens each item through
`hasAgreement` for everyone and `canPreview` for an offer. `canRead` remains the reader gate (`canRead` = the publication's own `canRead(genesis, safe)` **AND** the
caller's proof, verified). `canRead`'s author half is `canAuthor`, which resolves the drafts log from the
author Safe, requires it to name that Safe for the genesis, and verifies the proof; a Safe whose
modules cannot be resolved is refused there. The publication Safe and a reviewer Safe sign for
themselves, and their proof verifies directly; no owner set is read. The append block `canAuthor`
reports is provenance and changes no answer. **Preview changes
the caller admission, the item gate and the revoke rule.** With `preview` true the render admits
its caller once against the requested id. It asks `isOffered` on that id first. An offered id asks `canPreview`, whose first
batch asks the contract's `canReview(genesis, signer)` for the caller alongside `hasAgreement` and
`hasOffer`; a listed reviewer's proof admits it. Every other path needs an agreement or an offer,
and when neither holds the render refuses before any author or Safe read. It then admits the
manuscript's author, whose Safe the
publication module's `authorOf(genesis)` records and whose drafts log must name that same Safe,
with the proof verified by `canAuthor`; or the publication Safe itself, named by the module's
`safe()` getter, whose proof must verify. The author path is reached before the publication-Safe
path, and an `authorOf` that
is missing, not an address or the zero address, or a drafts log naming another Safe, refuses the
author path alone. Every read is fail-closed: a throw or a non-`true` answer refuses the question it
was asked, and a `safe()` that is not a usable address refuses the publication-Safe path. Each item is then
opened on its own genesis: `hasAgreement` admits it for every caller (an agreed manuscript is public
and lists for everyone, GATES-3), and only an offer falls through to the caller's own `canPreview`
right (GATES-2). So an author sees every agreed item in a collection but never another author's
offer, and a listed reviewer opens the offer. A publish asks `hasAgreement` per item instead. Both
run after the run-level admission. A throw on any read fails the page job, as the publish path
already did; a collection item that fails it
drops individually through `decryptCollectionItem`. A preview also skips the per-page add gate: the run writes the caller's page into a temp copy of the publication tree and never to its root, so `canPublish` has nothing to protect. `update` is told `preview` for both `dev` and `preview` runs (`shared/src/rendering/sequence.ts` sets it to `mode !== 'publish'`), so this holds for a plaintext page too. For an encrypted body the item gate judges the bytes at the decrypt stage. A plaintext body has no item gate, but the caller admission still runs, and the only output is a temp root CID, never the publication root. `publish` keeps the add gate unchanged. `genesis = toBytes32Id(contentId)` — `toBytes32Id` lives in `@s2s/soul2soul-shared` and is imported at the top of
`gates.ts`. **Gotchas:** GAP-1 (provenance is built from the item's public metadata in `render/main.ts`, not literals — only the `S2SContentInfo` type-rename tail remains); **GAP-13** (informational) — the Bun shim has no `Lit.Actions.Decrypt`, so a `dev` render cannot open an encrypted body and the app does not offer it for one. A `preview` render runs on Lit for exactly that reason and passes `unsigned: true`, so it decrypts without signing, and that preview is also how a publication reviews an offer. The separate `decrypt` action serves a draft's author and is not a publication read (A1 library table, `libs/author-draft.ts`).

---

### A3 — `updateEvm` (merged) `main({ signature, signatureScheme?, authorSafeAddress, publication, jobs, preview, remove?, reset?, baseCid?, endpoints })`

**Consumes**

| field               | type                                       | source                          | notes                                                                                                                                                                             |
| ------------------- | ------------------------------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signature`         | hex sig                                    | caller                          | INV-1; recovery for an EOA, ERC-1271 for a Safe                                                                                                                                   |
| `signatureScheme`   | `'eoa' \| 'erc1271'`                      | caller                          | which verifier answers; absent means `'eoa'`                                                                                                                                      |
| `authorSafeAddress` | `address`                                  | caller                          |                                                                                                                                                                                   |
| `publication`       | ENS name                                   | caller                          |                                                                                                                                                                                   |
| `jobs`              | `S2SJob[]`                                 | single outputs (`renderedJobs`) | each has `path` + `html` (CID); an init job has `id: 'init'` and `path: '/'`                                                                                                      |
| `preview`           | `boolean`                                  | caller                          | true for `dev` and `preview` ⇒ skip the on-chain write; false for `publish`                                                                                                                                                        |
| `remove`            | `{ path: string; replacedBy?: string }[]?` | caller (orchestrator)           | MFS paths to delete — slug **renames** (`replacedBy` = a genesis among the incoming jobs, `job.id` or `job.sourceId`) or **revocations** (no `replacedBy`). See Sequence + trust model below. |
| `reset`             | `boolean?`                                 | caller                          | publication-owner gated; starts the tree empty, never batched |
| `baseCid`           | `string?`                                  | caller                          | the root this batch expects the published record to name; a mismatch refuses before any copy or write |
| `endpoints`         | `{ ipfsGateway?, ipfsGatewayAuth?, rpcs }` | caller                          | gateway and RPC lists; required |

Every build-stage action input that carries `signatureScheme` declares it in the shared zod schema
(`rendering/action-io.ts`); the auxiliary actions declare it in their own input types. The
validator strips keys it does not know, so a field the action reads but the schema omits arrives as
`'eoa'` and an ERC-1271 proof fails the signature check — the failure was silent until the
maintain-cache gate reported `cannot publish` on a run whose update had already landed.

**Produces** `data: { cid, trace? }` — `cid` = new site root.

**Sequence:** recover signer (INV-1) → `getManifest` (the document, whose `publicationFactory` is the factory discovery asks for) → modules (INV-4, with that factory) →
read prev `contenthash_wrapped` via `getText` on the L1 records contract (`libs/records.ts`) →
`contenthashToIPFS` (INV-6) → copy prev root into temp MFS → `cp` each job's html CID to
`{path}/index.html` (an init-ish job identity normalizes to `init` for the gate, provenance and path gate; a root path `/`, `index.html` or a trailing-slash root writes root `index.html`, not `//index.html`, and trailing slashes on page paths collapse) →
**`remove` loop** (delete stale paths — see below) → `cp` `config.assetsCid` → `/assets` (INV-11) →
mirror every file in `assets/txt/` to the tree root and drop the stale root txt →
`files/stat` new root → `pin/add` →
**if `!preview`**: `toHexString(root)` + one `evmWrite batchSetRecords` (contenthash on every write
node, `''` on a dropped alias) with the **PKP** (INV-10) → `finally` rm temp MFS.

**Tree-path removal (`remove`) — new 2026-08-06:** after the copy loop, before stat+pin, the action
processes `input.remove[]`. For each `{ path, replacedBy? }`: strip leading/trailing `/` (skip
empty, `index.html`, `assets`); if `replacedBy` is present it must equal a genesis among the
incoming jobs (`job.id`, or a collection member's `job.sourceId`) — a **rename** (same content moved
to a new path), allowed; a mismatch is skipped
(traced). With no `replacedBy` it is a **revocation**, allowed only while the page's genesis is
out of force and skipped once an agreement is in force (the shared `isOutOfForce` is the read). Each
validated entry is `files/rm`'d (recursive) on the temp MFS tree.
**Trust model:** the orchestrator supplies the `remove` list — the same actor that supplies `jobs`
(what to add). No gate stands in front of the loop, because a removal takes away a path the
agreements in force no longer put there. The published tree is the render of the agreements in
force; anything on it that is not that render is drift, and drift is repaired by the press rather
than authorised by a caller. So the loop limits what may go, not who may ask: a path whose genesis
still has a deal in force stays, and a caller nobody trusts can cause the removal of a page nobody
pays for.

**The root and init.** An init job is an ordinary page job whose destination is root `index.html`:
its identity normalizes to `init` for the per-page gate, provenance and path gate, and the root
path writes `index.html`, not `//index.html`. An existing root whose identifier is also `init` is a
refresh, so it skips `canPublish`. A root occupied by a different genesis is an add: the
path gate refuses it while `hasAgreement` is true, and allows replacement when no agreement is in
force, after `canPublish` admits the caller. The tree is copy-forward, so every other page in the
tree stays untouched.

**Network/chain:** Kubo MFS/pin on the `endpoints.ipfsGateway` node; L1 read (`getText`) + L1 write
(`batchSetRecords`, PKP-signed) on the records contract (`libs/records.ts`). **Runs on Lit for
`publish`; on the Bun runner for `dev` and `preview` (`preview=true`, no write).**

**Invariants:** INV-1, 4, 6, 8, 9, 10, 11. **Gotchas:** Kubo `files/cp` does not overwrite — code
`rm`s first; the root may come back CIDv0 and `toHexString` normalises it to v1 on the write (INV-6 / OPEN-TASK-1). **Tree-mutation integrity gate implemented 2026-08-07** — see §A3 Decision Tree below.

## A3 Decision Tree — update action logic gates (implemented 2026-08-07)

### Gap (why this exists)

Tree assembly moved out of the enclave when `cbor` (in-enclave root-builder) was merged into the
client-supplied-`jobs[]` `update` action (GAP-5 ✅). The merge kept tree-building but dropped the
implicit in-enclave custody over what enters the tree — never replaced with an explicit check.
This closes that gap.

### The chain that already exists (contract → PKP sig → tree)

- Contract `_append` is genesis-author-gated (INV-append): only `genesisAuthor[G]` (or Safe) can put
  a cid at `getLatest(G)`. On-chain identity is an address, authenticated by tx-origin.
- Render fetches `getLatest(G)` and **the PKP signs the rendered output** (`render/metadata.ts`
  `addAndSignMetadata`): `proof.proofValue` is a PKP sig over
  `canonicalize(schema)+canonicalize(proofOptions)`, where the schema commits to **both**
  `encoding.sha256` (sha256 of the HTML body) **and** the genesis (the explicit `identifier` field).
- So a real render output is HTML carrying a PKP sig that simultaneously commits to the HTML bytes
  **and the genesis**. That sig is the render↔update tie — update verifies it.

### Produce side (render/metadata.ts): the `identifier` field

`identifier: id` (the page's genesis bytes32, `job.sourceId ?? job.id`) is a top-level field in the
JSON-LD schema. The PKP sig covers the entire schema, so the field is signed with it.

### Consume side (update): decision tree

Every incoming job in `jobs[]` must pass **three checks** before its HTML enters the tree.
The remove path runs after the copy loop succeeds (structural execution order).

```
input.jobs[] →  verifyProvenance(htmlCid, id, pkp, gateway)
                    │
                    ├─ !preview ──▶ cat HTML from IPFS ──▶ extract JSON-LD ──▶ checks
                    │                                        │
                    │    ┌───────────────────────────────────┼───────────────────────┐
                    │    │ Check 1: Sig                      │ Check 2: Sha256       │ Check 3: Genesis
                    │    │ recoverAddress(                    │ recompute             │ schema.identifier
                    │    │   keccak256(                       │ sha256(html body)     │ == expectedGenesis
                    │    │     canonicalize(schema) +          │ == schema.encoding.   │ (signerId)
                    │    │     canonicalize(proofOptions)      │   sha256              │
                    │    │   ), proofValue)                    │                       │
                    │    │ == protocolInfo.pkp                │                       │
                    │    └───────────────────────────────────┼───────────────────────┘
                    │                                        │
                    └─ all pass ──▶ cp (add to tree)
                      └─ any fail ──▶ throw (reject entire update)

                                          NON-PUBLISHING PATH (runner, no getPrivateKey):
                                          preview=true (dev, preview) → skip verify entirely → cp anyway

                                          PATH GATE (verifyPathAvailable, every non-preview
                                          job it writes, after the destination read, before rm+cp):
                                            │
                                            ├─ a LEGACY-signed incoming page is refused on a
                                            │   free path and may not replace a legacy page
                                            │
                                            ├─ existingPage.identifier (one destination read)
                                            │
                                            ├─ existingGenesis == incomingGenesis?
                                            │   └─ YES → allow a JCS re-render; a legacy page
                                            │       may not replace another
                                            │
                                            └─ NO → hasAgreement(genesis) on publicationModule?
                                                    │
                                                    ├─ true → throw (refuse overwrite)
                                                    │   Path is occupied by deal-protected content
                                                    │   from a different genesis. Buyers paid for
                                                    │   that content; silent replacement steals it.
                                                    │
                                                    └─ false → allow (rm + cp)

input.remove[] →  per-entry (parallel)
                    │
                    ├─ sanitizeRemovePath(path) ──▶ rejects: .. traversal, reserved roots
                    │                                    (assets, index.html, empty)
                    │
                    ├─ replacedBy? ──▶ YES ──▶ jobGenesisSet.has(replacedBy)?
                    │                                │
                    │                                ├─ YES (rename) ──▶ files/rm
                    │                                │    Rename = content moved to new
                    │                                │    path. Same genesis, deal unaffected.
                    │                                │    No hasAgreement check needed — content
                    │                                │    wasn't removed, just relocated.
                    │                                │
                    │                                └─ NO  ──▶ skip (trace: unknown genesis)
                    │
                    └─ replacedBy? ──▶ NO (revocation) ──▶ !preview?
                                                              │
                                                              ├─ false (preview) ──▶ files/rm
                                                              │
                                                              └─ true (Lit path)
                                                                   │
                                                                   ├─ verifyRevocable reads
                                                                   │     mfsRoot+path+"/index.html"
                                                                   │     once → schema.identifier
                                                                   │
                                                                   ├─ toBytes32(genesis)
                                                                   │
                                                                   ├─ isOutOfForce(bytes32) on publicationModule,
                                                                   │     up to 3 attempts 2s apart; the retries
                                                                   │     bypass the session read cache
                                                                   │     │
                                                                   │     ├─ in force  → skip (trace: active deal)
                                                                   │     │   Content under active deal is
                                                                   │     │   immutable by anyone. Deal must
                                                                   │     │   be revoked first by the striking
                                                                   │     │   author or publication admin.
                                                                   │     │
                                                                   │     └─ out of force → files/rm (allowed)
                                                                   │
                                                                   └─ MFS read fails (no JSON-LD,
                                                                      pre-gate content, garbage)
                                                                      → skip remove (trace)
                                                                        Conservative: can't determine
                                                                        genesis → can't prove it is
                                                                        out of force.
```

The module's one agreement boolean decides both gates: `verifyPathAvailable` asks `hasAgreement`
directly, and `verifyRevocable` asks `isOutOfForce`, the same read with `false` as the answer it
wants. The publish shape of the render revoke guard asks `hasAgreement` too.
The render revoke guard has two shapes. A publish asks `hasAgreement` alone, so an ended agreement
is a revoke. A preview reads the module's `safe()` and then one `canRead(genesis, safe)`, which
answers agreement-or-offer in a single execution and cannot observe a deal mid-transition; it revokes
on a definitive false, so an open offer is not a revoke, and it keeps the page live when either read
fails, as the publish guard does on its one read.

### Execution order (structural invariant)

```
1. per-page gate in the copy loop: add needs canPublish (and a proof that verifies for the author
   Safe), refresh is ungated, a reset is gated once by canReset, and a preview asks neither (it
   writes to a temp tree and never to the publication root)
2. copy loop:  verifyProvenance() for each job → path gate → cp
3. remove loop: sanitizeRemovePath() → replacedBy | isOutOfForce → files/rm
4. assets copy → root txt mirror (every file in assets/txt → root; stale root txt cleared)
5. stat root → pin → `batchSetRecords` on-chain (one tx: contenthash on every write node, `''` on a
   dropped alias)
6. finally: rm temp MFS
```

Steps 2 and 3 are sequential: copy loop succeeds → jobGenesisSet is all-verified → remove loop
trusts it. If copy loop throws, remove loop never runs.

### Soundness subtleties

- **Check 2 (sha256) is mandatory, not optional.** The PKP signs the schema, not the HTML; `sha256`
  is what binds schema→bytes. Skip it → graft attack: stolen signed schema wrapped around junk HTML
  passes. 1+2 together = "PKP signed _this_ HTML claiming _this_ genesis."
- **`canonicalize` must be identical on both sides (GAP-2).** Every published page is signed under
  JCS-RFC8785 and carries `proof.canonicalization`; a page without the marker is refused, not
  downgraded. The renderer and the update gate share `canonicalizeProofPayload`; a one-sided change
  silently breaks every signature.
- **A non-publishing tree is unsigned by design (INV-7/GAP-6).** The render action skips only
  the PKP key read when `unsigned` is true, so a page from `dev` or `preview` carries the full
  colophon with a proof that has no `proofValue`; a `dev` render through an older pinned action
  instead lets the shim's `getPrivateKey` throw, and the catch emits the same proof options. The
  update action therefore enforces the verify gate only on the Lit/publish path (`if (!preview)`),
  and the runner path copies pages unverified. Bonus: preview HTML can never enter the prod tree
  (OPEN-TASK-2's flip side).
- **Copy loop succeeds before remove loop runs.** If any job fails verification the entire update
  rejects, so `jobGenesisSet` always contains verified HTML. The rename guard
  `jobGenesisSet.has(replacedBy)` transitively proves the target is verified.
- **Remove-revoke (`!replacedBy`) checks `!hasAgreement` on-chain — not authorship.** Any caller,
  trusted or not, can remove any path that has no active agreement. "Author A can only remove
  Author B's content when there is no agreement — when B or the publication revoked it first."
  Revocation is an on-chain operation performed by the manuscript's author or the publication admin
  before the update action runs.
- **Rename (`replacedBy`) does NOT check `hasAgreement`.** A rename changes the tree path but preserves
  the content — the agreement references the genesis, not the path. Buyer still gets what they paid
  for at the new slug.
- **Pre-gate content (no JSON-LD schema) is conservatively skipped.** The MFS read
  fails, `verifyRevocable` throws, the remove is skipped (traced). Without a genesis to pass to
  `hasAgreement` the action can't confirm the content has no active agreement, so it refuses the removal.
  Pre-gate content can be removed once a deal is revoked by calling `remove` with `replacedBy`
  set to a verified genesis arriving in the same update (rename the pre-gate path through
  verified content).
- **The path gate runs before the agreement question.** A legacy-signed incoming page is refused
  on a free path and over a legacy-signed destination; a legacy-signed destination is never
  replaced by a different genesis. Re-render a legacy page under `specVersion 1` (JCS) before
  writing it. The agreement check below applies only when the genesis differs.
- **Slug-overwrite deal check (`verifyPathAvailable`):** before `rm`+`cp` for an existing path,
  the copy loop reads the existing HTML's JSON-LD, extracts its genesis, and calls `hasAgreement`
  on-chain. If a deal exists **and** the incoming genesis differs, the update throws. This
  prevents an author from overwriting deal-protected content with their own content. Same-genesis
  re-renders are exempt (the page just updated, deal unaffected). The init root follows the same
  rule: an existing `init` root is a refresh, a different genesis is refused while an agreement
  is in force, and an unagreed root is replaced. A preview (`preview: true`) skips
  this check, because it writes nothing. The check is one `hasAgreement` read through `evmRead`;
  the remove-revoke check, not this one, is the read that is repeated twice and bypasses the session
  cache.

### What this does NOT need

- No new on-chain path→genesis index (sig carries genesis; contract already gates author; path is a
  render artifact per slug-override, not a content property — binding it on-chain fights the model).
- No re-verifying the PKP sig in the copy loop or remove loop (add loop gated the entry; remove
  loop parse-trusts it). Exception: the **copy loop** reads the existing entry's JSON-LD to check
  `hasAgreement` — but that reads genesis, not re-verifying a sig.
- No author signing of `jobs`/`remove` (PKP sig per-HTML is the stronger integrity proof and already
  exists; "sign the jobs" only binds who approved the list, not that the claims are true —
  superseded).

### Orthogonal hardening (implemented)

- **`..` path traversal:** `sanitizeRemovePath()` rejects any segment equal to `..` — splits on `/`
  and checks each component.
- **Reserved roots:** `sanitizeRemovePath()` blocks removal of `""`, `index.html`, and `assets` by
  name — the assets-copy runs after the remove loop and can't heal a missing root.

### Slug-change detection (auto — no client wiring needed)

Slug changes are detected automatically by the render action, only for the rendered content job
(`renderedContentIds` includes the job and the job's id is the signer genesis; ripple and
collection-member jobs do not duplicate the removal). After the current body decrypts and is not
revoked, render reads the previous version's CID from the on-chain version log (`getVersion`, with
`getLatestEntry` supplying the author), fetches that old item from IPFS, decrypts it through the
same gate when encrypted, and verifies its plaintext hash against the item. A read, decrypt or hash
failure skips the removal and leaves a trace entry. When the old and new slugs both exist and
differ, render resolves the old path with the old body's task template config and emits
`{ path: oldPath, replacedBy: genesis }`; an old path that is `/`, contains an unresolved placeholder,
or equals the new path is skipped. The orchestrator merges those render `remove` entries with any
caller revocations into update's `remove[]`, where update's `replacedBy` rule deletes the old path
only when the replacement page is in the same job set. No neutralpress changes needed. See §A2
Produces for details.

### Source files

| File                                      | Role                                                                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `src/press/actions/src/update/verify.ts`   | `verifyProvenance()`, `verifyPathAvailable()`, `sanitizeRemovePath()`, `readGenesisAtMfsPath()`, `verifyRevocable()` |
| `src/press/actions/src/update/main.ts`     | Caller — integrates checks into the job loop and remove loop                                                         |
| `src/press/actions/src/render/metadata.ts` | Produce side — `identifier` field in the JSON-LD schema                                                              |

---

## Ripples vs collections (two distinct mechanisms — do not conflate)

These are easy to confuse and are _not_ the same thing.

**Collection** = data pulled _into_ a page _while it renders_. Declared on a `templateConfig`
(`collections[]`), fetched in `single` by `fetchCollections` (e.g. the `home` template has a
`posts` collection via `queryByFeed`, so the rendered home page lists posts). A collection affects
the _content of one page_.

**Ripple** = a _cascade re-render rule_: when content of some `postType` is published, **other
pages must be regenerated** because their rendered output embeds/lists that content. A ripple
produces _additional jobs_, not in-page data. Example: publishing a `post` ripples to `home`,
because the home page shows the latest posts — so `home` must be re-rendered too.

`S2SRipple = { origins: string[]; destination: string; reference: string; query?: { genesis?: string }; filters?: any[]; trigger_filters?: Record<string,string>[] }`

- `origins` — the `postType`s that _trigger_ this ripple (selected in `getTaskConfig` via
  `ripples.filter(r => r.origins.includes(body.postType))`); `trigger_filters`, when present, must
  also all match the body (`rippleFiresForBody`).
- `destination` — the `templateConfig.reference` to render the cascaded page with (e.g. `home`).
- `query` — the destination page: `query.genesis` names one; otherwise the destinations are the
  publication's agreements (`fetchByPublication`), narrowed by `filters`.
- `reference` — present in the type/config but **unused** in `prep` (only `destination` + `query`
  are read); likely redundant/legacy — confirm before relying on it.

**How it runs (prep):** for the primary body, push its job; then _only if a single contentId was
requested_, for each matching rippleConfig: read the destination from `query.genesis`, or
`fetchByPublication` and apply `filters`; look up the `destination` template, push a job per
destination page. Dedupe by `id`. The cascaded job then
flows through `single` like any other — and _its_ collections pull the now-current data (so the
freshly published post appears in home's `posts` collection). **Ripple + collection thus compose:**
the ripple says "re-render home"; home's collection says "list the latest posts."

**Behavioral gotcha:** ripples expand **only** for `contentIds.length === 1`. A bulk render
(multiple ids) skips cascade expansion, so publishing N>1 items in one batch does _not_ trigger a
`home` re-render. An id can still yield more than one job: a folder collection id produces the
bundle's page job, when a template claims it, plus one job per renderable member, with member ids derived
from the bundle id. Naming a `query.genesis` destination in `contentIds` is not a safe way to
force it: every id in `contentIds` is passed to each render as a triggered id, so an unagreed
destination is marked revoked and its path is removed.

_Doc drift:_ `action-flow-diagram.md` describes ripples via `getRipplesOnce` from OrbisDB — stale
(Ceramic era), same drift noted in SPEC-00 Q5. The action path reads the publication module
(`query.genesis` or `fetchByPublication`, GAP-10 ✅).

### Collection bundles

A folder collection is a manuscript, not a template `collections[]` declaration: its
`public.mediaType` is `application/vnd.s2s.collection+json` and its body carries `collection.items[]`.
Render decrypts the bundle once per job, expands it with shared's `expandCollection`
([SPEC-shared](../system/SPEC-shared.md)), and lays out the member that job is for. A member's id is
`<bundleGenesis>:<key>`, a render-time identity the chain never records; its path comes from the
template for the member's own postType, and a member whose postType has no template is not rendered.
An empty `items[]` expands to nothing: the bundle's own page still renders and does not list itself
as a member.

Prep emits one job per member, so a 40-member folder produces 40 jobs. On update, a member that
disappeared or changed path produces a `remove` entry, and a deleted member's page comes off the
tree. A revoke of the folder carries a target per member, plus the bundle, so the member pages are
removed with the index.

`fetchCollections` keeps a container in its results even when the container's own postType or tags do
not match the filter, because the members are what gets filtered; dropping the container would drop
every member with it.

The press is stateless, so one decrypt serves one member page: a full rerender of a 40-member folder
costs about 40 decrypts. The bundle removes per-item signing and per-item deals, not the per-page
render. One bundle is one access unit, so everyone who can read one member can read all, and a
revoke takes the whole folder.

---

## Library I/O (boundary descriptions for unit tests)

| fn                                                                                    | in              | out                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getManifest(rpcs?, version?)`                                                          | RPCs?, version?  | `S2SManifest` — one `getManifest()` on `MANIFEST_MODULE`, or `getManifest(version)` for a filed snapshot, parsed as the JSON document; a document whose own `version` disagrees with the one asked for is refused. `publicationFactory` and `moduleFactory` are the same field of that document, so there is nothing left to reconcile                                                                                                              |
| `getDomainOwnerAndModules(pub, rpcs, factory)`                                        | `pub`, rpcs, factory | `{ multisig, configModule, publicationModule }` (null per kind the factory cannot name) — one `moduleAddress(safe, kind)` per kind, kept only when `evmGetCode` finds code; a throwing factory read propagates                                                                                              |
| `getConfig(configCid?, configModule)`                                                 | cid?/addr       | `S2SPublicationConfig` (parsed JSON)                                                                                                                                                                                                                                                                        |
| `getTaskConfig(config, body)`                                                         | config, body    | `{ templateConfig, rippleConfigs }` (throws if no mapping)                                                                                                                                                                                                                                                  |
| `fetchById(genesis, pubModule, rpcs, gateway)`                                        | bytes32 genesis | `S2SBody \| undefined` — `getLatest` + `getLatestObjectId` (latest version only) → IPFS cat → integrity → `toBody` (`module.factory`, GAP-10 ✅). Single-item read; no author-tree loader |
| `fetchByPublication(pubModule, rpcs, gateway, treeLoader?)`                           | module addr     | `S2SBody[]` — `getAgreements` (paginated) → cat each, or use the optional author-tree loader at four or more entries → `toBody`; per-entry `catFile` fallback. `fetchByPublicationWithSkips(pubModule, rpcs, gateway, treeLoader?)` and `fetchByPublicationDetailed(pubModule, rpcs, gateway, treeLoader?)` share the same bulk read and optional loader |
| `getAgreements(pubModule, rpcs, pageSize=100)`                                        | module addr     | `Entry[]` — enumerates the publication's agreements with `getAgreements(offset, limit)`; `pageSize` defaults to **100** (was 200, briefly 10) to keep each RPC response minimal inside the Lit fetch budget                                                                                                                                                        |
| `initTemplateData(protocolInfo, authorSafe, auth, templateConfig, body, pubModule, rpcs?, localePaths?, { preview?, collectionKey? })` | — | templateData `{ ...body, gateway, path, content(unescaped), revoked }`; decrypts when `body.encryption` |
| `isInitId(value)` / `buildInitTemplateData(protocolInfo, templateConfig, publication)` | job id / config | `isInitId` is true for `'init'` or a nullish id; the builder returns empty template data with path `/` and every template collection slug set to `[]` |
| `fetchCollections(templateConfig, pubModule, rpcs, gateway, archiveCid?, treeLoader?)` | templateConfig  | `{ collections, drift, skips }` — one enumeration read (the archive when its pointer is set, otherwise `fetchByPublicationDetailed`), caches in `allDeals`, filters per-collection in-memory (Lit fetch-budget fix; previously one `getAgreements` call per collection). At four or more entries the bootstrap `fetchByPublicationDetailed` read and the archive drift refetch may take item bytes from the optional author-tree loader, falling back per entry to `catFile`; the archive blob itself is still cat'd. An encrypted item is judged only on the fields it exposes in the clear (`id`, `author`, `locale`, `parent`, `position`, `postType`, dates, `tags`, `attributes`, `publication`): a filter on a private field (`title`, `slug`, `custom`, `content`) is deferred and applied in `render/main.ts` after `mergeDecrypted`, where the plaintext exists; a filter on `label` is refused before the first read, because no rendered body carries it                                                                                                                        |
| `renderHTML(config, templateConfig, templateData, gateway?)`                            | —               | `string` (HTML)                                                                                                                                                                                                                                                                                             |
| `addAndSignMetadata(id, html, protocolInfo, contentInfo?, { unsigned? })`              | —               | `string` (HTML + signed JSON-LD); `unsigned` skips the PKP key read and emits `proof` without `proofValue`                                                                                                                                                                                                   |
| `canPublish(authorSafe, pubModule, proof, digest, verifyProof, rpcs?)`                 | —               | `boolean` (the module's canPublish ∧ the proof verifies with the named author Safe) — the **add** gate, asked at most once per call, when a publish adds a path that does not yet carry the incoming genesis; never asked on a preview                                                                                                                                                                        |
| `canRead(contentId, pubModule, proof, digest, verifyProof, rpcs?)`                     | —               | `boolean` (the publication's `canRead(genesis, safe)` ∧ either `canAuthor`: the drafts log names that Safe and the proof verifies, the append block reported as provenance, refusal when the Safe's modules cannot be resolved, **or** the proof verifying directly for the publication Safe or a listed reviewer) |
| `canPreview(contentId, pubModule, proof, digest, verifyProof, rpcs?)` | — | `boolean` — the preview admission, asked for an offered id and for an offered collection item. Its first batch asks `canReview(genesis, signer)` for the caller alongside `hasAgreement` and `hasOffer`; a listed reviewer's proof admits it, and every other path needs an agreement or an offer, refused before any author or Safe read when neither holds. The remaining paths are the manuscript's author, whom the module's `authorOf(genesis)` records and whose drafts log must record that same author, with the proof verified by `canAuthor`; **or** the publication Safe the module's `safe()` getter names, whose proof must verify. The author path comes before the publication-Safe path. Fail-closed: a throw or a non-`true` answer refuses the question it was asked, an `authorOf` that is not a usable address or a drafts log naming another Safe refuses the author path, and a `safe()` that is not a usable address refuses the publication-Safe path |
| `canAuthorVerdict(genesis, safe, proof, digest, verifyProof, rpcs?)`                   | bytes32 genesis | `CanAuthorVerdict` — `ok` plus what the answer was read from: `block`, `ownerSet` (`append-block` \| `live`), `modules`, `modulesError`, `author`. One call for the whole author question; the decrypt action reads the entry from it                                                                          |
| `isOutOfForce`                                                                        | `bytes32 genesis` | `boolean` — no agreement in force for the genesis (an open offer is out of force). The **remove** limit: a page whose genesis is out of force may come off the tree, and no gate asks who is asking                                                                                                            |
| `decryptRaw(pkpId, body, authorSafe, pubModule, auth, rpcs?, { preview })`                | —               | `DecryptedPlaintext \| undefined` (`raw`, `parsed`, `rawFromDecryptor`); `decrypt` returns the parsed body (after the run-level admission, gated by `hasAgreement` on the normalised genesis on a publish, or on a preview by `hasAgreement` for everyone then `canPreview` for an offer)                                                                                                                                                                                                                                 |
| `evmRead(chain, addr, abi, method, args, rpcs?)`                                      | —               | call result — **catch-all failover**: tries each URL in `rpcs[]`, collects every failure in `failures[]`, throws one aggregated `Error` (`.failures` attached) on total failure. No transport-vs-revert distinction (attempted & reverted — ethers v5 wraps `SERVER_ERROR` as `CALL_EXCEPTION`; see GAP-15) |
| `evmWrite(chain, pkp, addr, abi, method, args, confirm?, rpc)`                        | —               | `{ success, hash, ... }` (PKP-signed; `rpc` required)                                                                                                                                                                                                                                                       |
| `toHexString(cid)`                                                                    | CIDv0 or CIDv1  | `0xe30101…` contenthash, **always CIDv1** (INV-6); a CIDv0 root is normalised with `toV1()` (same multihash)                                                                                                                                                                                                                                                                               |
| `contenthashToIPFS(hex)`                                                              | contenthash hex | CID string (INV-6): base32 v1 (`bafy…`) or base58 v0 (`Qm…`), the version the contenthash carries |
| `uploadFile(gateway, str)` / `catFile(gateway, cid)`                                  | —               | CID / text (Kubo `add`/`cat`)                                                                                                                                                                                                                                                                               |

**Author-tree bulk source (optional loader).** The bulk publication readers (`fetchByPublication` variants, `fetchCollections` bootstrap and archive drift refetch, and `maintain-cache`'s drift refetch) accept an optional author-tree loader and consult it only when there are at least four entries to fetch. For each author Safe represented among the entries, the loader resolves the records module from the Safe's enabled modules (`getModulesPaginated`) and checks ERC-165 `supportsInterface` for the `S2SRecordsModuleV0_1` interface id `0xebd94196`, reads the tree record under key `tree`, selects the branch whose name equals the publication ENS name, and fetches that branch's CAR once per invocation with `dag/export`. It parses the CAR with the shared author tree reader and resolves the branch with `expectedRoot` equal to the branch CID; the record and node formats are in [SPEC-author-tree](../author/SPEC-author-tree.md). One branch CAR is shared by all entries for that author and publication in the invocation. The tree supplies bytes for an entry only when the collection node names that entry's exact genesis and CID; the item leaf block is UnixFS (raw or dag-pb, including multi-chunk files) decoded to text. Any missing tree record or module, ambiguous records module, failed chain read, failed CAR export or parse, missing block, stale or mismatched genesis or CID, or decode failure falls back to `catFile` for that entry; the loader never throws. Tree lookup is used only for bulk reads: the single-item reads (`fetchById` in prep and render, `getOldBody`) stay cat-based, the archive blob itself is still cat'd, and `update` is untouched. There is no new action input and no new gate: every item fetched from the tree still passes the same shape, author, `plaintextHash` and `objectId` checks as a cat'd item, and `maintain-cache` still runs `judgeRefetchedItem` and the pointer-write flow unchanged.

## Key data shapes (capture these as fixtures)

- **`S2SBody`** (from `toBody`): discriminated union — `S2SBodyPlain` (`encryption: false, content, title, slug, custom?`) / `S2SBodyEncrypted` (`encryption: true`, no plaintext fields). Common base: `id, author, locale, parent, position, postType, creationDate, modifiedDate, tags[]`.
- **`S2SJob`**: `{ id, templateConfig: S2STemplateConfig, path?, templateData?, html: string, revoked?, sourceId?, collectionKey? }` — `sourceId` is the on-chain item (a collection member's bundle genesis), absent means `id`; `collectionKey` names the member.
- **`S2STemplateConfig`**: `{ reference, path (may contain `{slug}`), collections?[], ... }`.
- **`S2SPublicationConfig`**: `{ mapping: { templateConfig[], ripples[] }, assetsCid?, localePaths?, aliases?, domain?, ... }`.
  Canonical example: **`website-starter/mapping.json`** (the downloadable starter; the live
  showcase `s2s/sentiment` is an external repo). A `collection` is
  `{ slug, filters?, sortBy?, sortDirection? }`, `sortBy` one of `position`,
  `creationDate`, `modifiedDate`, `title`.
  ⚠ `mapping.json` embeds **publication-specific identifiers** (a ripple's `query.genesis`, for
  instance). **Currently** the safe-app `ConfigBuilder` uses `mapping.json` verbatim, so they are
  author-owned in the publication's repo. **Planned (admin-app TODO):** `ConfigBuilder` should
  inject them at build time. Until then, a copied `website-starter` carries someone else's values.
- **`S2SManifest`**: `{ version, gateway, ensRegistry, ensRecords, publicationFactory,
  recordsFactory, moduleFactory, pkp, litActions{prep, render, update, maintainCache?,
  repointArchive?, encrypt?, decrypt?}, capabilities?{unsignedRender?, offerPreview?} }`. `pkp` is
  the key's address; `moduleFactory` is `publicationFactory` under the name discovery uses.

---

## Invariants this component must preserve

INV-1 (auth string), INV-2 (record keys — see the duplicate-`getManifest` gotcha), INV-4
(module discovery through the factory), INV-5 (provenance canonicalization), INV-6 (contenthash
codec), INV-7 (runtime-agnostic), INV-8 (action CID ↔ group), INV-9 (Base/8453 hardcoded), INV-11
(assets→/assets).

## Local gotchas (component-specific, beyond SPEC-00 gaps)

- **A stored item's integrity is checked in one order.**
  `inspectItemIntegrity` (`libs/item-integrity.ts`) checks, in order: the shape, `public.author`
  against the deal's author, the recorded `objectId` anchor when the caller supplies one,
  `plaintextHash` against the stored body, and `objectId` against the EIP-712 digest of `public`. The author is the ledger's: `Entry.author`, written by the append. On the
  direct read path, the publication module supplies the latest version's recorded `objectId`
  (`getLatestObjectId(genesis)`, recorded at `makeOffer(genesis, objectId, cid)`; there is no
  per-index getter) and the latest fetched item's `objectId` must equal it. An entry with no recorded `objectId` (written before V0_2, or read
  from a module that has not upgraded) skips that check. The old first-version genesis anchor is
  removed: it required `getVersionCount(genesis) === 1` to carry the genesis as its `objectId`, which
  wrongly refused a note created in one publication and later offered to another. Collection readers
  keep the pure verdict on purpose: they render many items inside the Lit session's 50-request
  budget, and those items are still bound by the on-chain deal author.

- **Root txt mirror (update action, not an invariant).** The owner-controlled `assetsCid` may carry a
  `txt/` directory; every FILE in it is mirrored to the tree root, so the site answers both
  `/assets/txt/<name>` and `/<name>`. The directory is the opt-in, not an extension: `robots.txt` and
  `llms.txt` are the usual two, but any file in `assets/txt/` is mirrored. A name that is not a
  single path segment (`.`, `..`, or anything containing `/`) is refused before it touches a path,
  and a root `index.html` in any casing is never a target. Where a page's slug already owns the
  path — a directory at the root — the page wins: the file is skipped, and the path is never removed
  recursively. A copy failure is fatal; a publish must not silently keep last run's `robots.txt`. A
  root txt name the previous tree carried that the new `txt/` no longer holds is removed from the
  root — non-recursive, and a failed `rm` is a trace rather than a failure — so deleting the file
  upstream, or dropping `assetsCid` altogether, does not leave it published forever. The `ls` of
  `assets/txt` is fatal on any failure other than kubo's "file does not exist": only an absent
  directory may read as "no root txt", or a broken call would publish a site with no `/robots.txt`.
- **Two `getManifest`:** `libs/protocol.factory.ts` (ethers/evmRead, in-action) and
  `shared/src/protocol/index.ts` (viem, client). Both read the same document with one
  `getManifest()` call on `MANIFEST_MODULE_ADDRESS`; the action validates by hand (zod cannot enter
  a bundle) and the client through the shared zod schema. Both are typed `S2SManifest` (the action
  takes the type from `@s2s/soul2soul-shared/lit-actions`, never the viem reader), so a shape drift
  is a compile error rather than a silent `undefined` (INV-2). Named *manifest* because the protocol
  is Polyphony and this is one implementation's list of references to code, not the code. The
  in-action one walks no ENS and has no `dev` branch and no `configModule` to check (cf. GAP-8).
- **Lit action ABI fragments (module.factory.ts):** the generated ABIs at
  `protocol/contracts/generated/abis/S2SPublicationModuleV2.ts` are not importable by esbuild Lit
  action bundles. Hand-copy only the needed function fragments into `module.factory.ts` using the
  full JSON `components` format (not human-readable ABI strings — ethers v5 in the Lit runtime can't
  decode struct returns from them). When the contract changes, update fragments in that one file.
- **The one ENS walk left (redundant-walk note, 2026-08-06; settled 2026-11-16).** `getManifest` walks
  nothing: both readers make one `getManifest()` call on `MANIFEST_MODULE_ADDRESS`, the action with
  `evmRead` and the client with `readContract`. The third walk (`parentDomainController`) and the
  records-only discovery path that used it are gone with it. What remains is
  `getDomainOwnerAndModules`' two-hop walk (`nameWrapper()`→`ownerOf()`) for the publication Safe,
  and the document read on the constant.
- **The document, not a key set (2026-11-17).** The manifest is one JSON document per version on
  the manifest module, with its own `version`. The keys it replaced (`data_gateway`,
  `lit_action_prep`, …) are gone. `release.ts` (the `update-protocol` command) files the document
  with `setManifest(version, json)` and nothing else; `getManifest()` answers the live version and
  document, `getManifest(version)` a filed snapshot, `getVersions()` the history. A retained version
  may name CIDs the Lit group has since removed — the group's action list decides what runs, not the
  document. A publication names the document it follows in its records module's `manifest_version`
  record; `release.ts` reads that pin and leaves the write to the publication's owners.
- **Version agreement.** Three numbers, one meaning. The document names `x.y.z`: major changes when
  the document's shape changes, the second when an optional field is added, the third when a value
  moves, an action CID or an address. A CID change is a small bump, so it lands in the third digit.
  The module has no `VERSION()` and carries no major of its own: it cannot tell one document shape
  from another, so the document names its own version, and a read by version refuses a document
  whose `version` is not the one asked for. The contract's name carries the line it was written
  for, `V0_1`, never the patch and never `x.y.z`; a contract refactor moves that name, and a
  document bump inside `0.1` does not, because the module is not redeployed when the document
  moves. `release.ts` takes the version from its argument and files the document under it.
  The first version filed on the module is `0.1.1`; `0.1.0` is the records-module document the
  migration copies. The line is at `0.1.5`.
- **The manifest has its own kind, and its own module (2026-11-17; deployed).**
  `src/manifest/src/S2SManifestModuleV0_1.sol` is the document's contract, in its own package beside the
  contracts: `pnpm compile`, `pnpm test` and the five scripts (`deploy:impl`, `set:impl`,
  `create:module`, `upgrade:module`, `set:manifest`) live there, and nothing about it is in the publication package
  except the factory it is approved by. The calls the safe has to make are proposed to it the
  way the writer proposes: `PROTOCOL_PRIVATE_KEY` signs a batch on the Safe Transaction Service and
  prints the transaction hash; `--json` and `--data` print the same call for a machine that cannot
  reach the service. `setManifest(version, json)` writes an `x.y.z` beside the
  JSON, `getManifest()` answers the live version and document in one call by reading
  `jsonByVersion[currentVersion]` (the document is stored once), `getManifest(version)` answers a
  published one, `getVersions()` enumerates them in publish order. `ManifestSet` carries
  `keccak256(version)` as an indexed topic and `keccak256(json)` as the data, so an indexer filters
  by version and fetches the document once.
  **One version, and it is the document's.** The module has no `VERSION()`: it cannot tell one
  document shape from another, so a constant claiming a major would have to be kept in step with
  stored history by every upgrade, and a mismatch would make a document unreadable. The document
  names its own major, a reader that only understands major 1 refuses a 2.x document itself, and a
  major bump is a new writer rather than a new contract. The name still carries the manifest's major
  and minor, `V0_1`, so a reader can pair the contract it found with the document it reads; the
  `x.y.z` itself lives in the document and in `setManifest`'s argument.
  **What the contract enforces:** `x.y.z` only, three digit segments, no leading zeros
  (`LeadingZero`), a version written once (`VersionExists`, so repointing a CID is a new third digit
  and a pinned read never changes answer), and strictly increasing across `(major, minor, patch)`
  (`VersionNotIncreasing`), so the last entry is always the live one.
  **The dev lane.** A version prefixed `d.` is a build under test: `d.x.y`, two numbers, ordered only
  against the other dev versions, never the live document, never in `getVersions()`. It is read by
  name or by a publication's pin, so a test is tried against the real deployment without consuming
  the release number that replaces it, and a release after it is compared with the release line and
  not with the test (`d.0.1`, then `0.1.5` is fine). Storage gained `devVersion` and its three
  numbers, appended after every earlier slot.
  `getVersionAt` refuses an index with `IndexOutOfBounds`, `initialize` refuses a zero Safe, and
  `supportsInterface` reports the module's own id plus ERC-165 because the interface inherits
  `IERC165`.
  **The upgrade is `upgradeTo`.** OZ 4.9's `upgradeToAndCall` force-calls the new implementation even
  with `0x`, and this module has no `receive` or `fallback`, so the empty form reverts
  `Address: low-level delegate call failed`; a Safe wraps that as GS013, which names nothing.
  `pnpm upgrade:module --simulate` runs the call from the Safe as a bare `eth_call` and prints the
  revert before anything is proposed.
  **Storage.** The proxy holds the document, its version and history; upgrades move code only, so a
  future implementation must append variables and never reorder them. The owning Safe cannot change;
  a migration is an upgrade.
  **State:** the contract compiles, has twelve node tests in `src/manifest/test`, and is deployed
  on Base at `0x0CbCB9FbbEA0A8DE0547fDb5389b24edB447873F`. The readers read the document there; a
  publication's records module keeps its `manifest_version` pin and the `config` record the render
  reads for the publication's config CID.
- **Read cost and gate ordering.** Every action except `encrypt`, `decrypt` and `render-dev` reads
  `getManifest` before discovery — one `getManifest()` on
  the hardcoded module — and discovery takes its factory from that document, so there is no
  separate factory read and nothing to reconcile. An action that gates after discovery pays the
  document read before the gate: one request, where `main` paid the full walk.
  A read costs one request per RPC URL tried, so a second URL adds a request only where the earlier
  one fails. Nothing is otherwise retried in-session; the single exception is the remove check's
  repeat of `hasAgreement` (above), which bypasses the cache by design. Most of these reads are L2 and the walk is L1. The
  isolated bounds below assume one URL per chain. `getDomainOwnerAndModules` costs 4 when both L2
  batches answer and the factory names at least one module: 2 ENS reads, 1 batch for both
  `moduleAddress` reads, 1 batch (or solo loop) for the `getCode` reads. A wholly refused batch
  falls back to the per-kind, per-URL loop, so one refusal costs 6 and two cost 8. `getManifest` 1. Per action
  that is a fixed prologue, one URL per chain: prep, render, update, maintain-cache and
  repoint-archive 5 each (the document read plus 4 for discovery), 7 with one discovery batch
  refused and 9 with both.
  Against `main`: prep 6 → 5, render 11 → 5, and update, maintain-cache and repoint-archive 12 → 5.
  `main` spent the difference on a module-list read plus role and `NAME()` probes, and on a
  five-request protocol path.
- **The manifest read from a hardcoded module (2026-11-13):** `getManifest` calls
  `getManifest()` on `MANIFEST_MODULE`
  (`0x0CbCB9FbbEA0A8DE0547fDb5389b24edB447873F`, `libs/protocol.factory.ts`), the Base module
  `release.ts` writes to. That constant is the one place a redeploy can drift: point it at a
  retired module and the read reverts or answers empty, so **every action that reads it fails** with
  `manifest: cannot read the current version on …` and no other trace. Change the constant with the
  module redeploy, and keep it in step with `shared/src/protocol/constants.ts`
  (`MANIFEST_MODULE_ADDRESS`).
- **Lit enclave fetch budget (fixed 2026-08-06):** Lit nodes have an internal fetch budget
  exhausted by **repeated identical RPC calls**, not response size. The enumeration read
  (`getAgreements`) returns a dynamic `tuple[]`, and calling it 3+ times returned
  `"missing response"` (empty body) from both DRPC and Alchemy. `fetchCollections` previously called `fetchByPublication` (→ that enumeration)
  **once per collection**; it now fetches **once** and filters per-collection in-memory. The
  helper's `pageSize` (100, lowered from 200) supplies the read's `limit`: it is a helper
  parameter (`module.factory.ts`), not an argument of `getAgreements(offset, limit)`. Lesson:
  inside a Lit action, never issue N identical on-chain reads — fetch once and filter locally.
- **A filter cannot read ciphertext (2026-11-26).** A collection item's `title`, `slug`, `custom`
  and `content` live inside the encrypted body, so comparing them before decryption dropped every
  encrypted member of a filtered collection. `fetchCollections` therefore applies only the public
  fields before decryption (the `PUBLIC_BODY_KEYS` set in `render/data.ctrlr.ts`); a filter whose
  keys are private passes there, and `render/main.ts` runs the whole `filterCollection` again on the
  merged plaintext. An encrypted item's sort order is likewise taken after decryption, where the
  title exists. A plaintext item keeps the single pre-decryption filter.
- **One invocation, one read budget (2026-11-25):** the render action judges every encrypted
  collection item through a gate: `hasAgreement` on a publish, or on a preview `hasAgreement`
  first and `canPreview` only for an offer. A repeated `hasAgreement` is the same answer for the
  publication, and `libs/evm.ts` keeps the read promise per invocation. Before this, a preview
  judgement resolved the author Safe's modules (`getModulesPaginated` plus two `supportsInterface`
  probes per enabled module) and asked `isOwnerAt` for the same signer — identical arguments, ~9
  requests per item, so four items overflowed the 50-request session and the home page stopped
  rendering at three. `libs/evm.ts`
  now keeps a per-invocation cache of the read promise (keyed on chain, contract, method, args and
  block tag) and `render/main.ts` turns it on at the top of `main()`. Concurrent reads of one key
  share one request; a failed read is dropped from the cache, not remembered. `authorOf(genesis)`
  and `blocksOf(genesis)` differ per item and are never collapsed. The cache is per bundle
  execution — a fresh invocation starts empty, so nothing stale survives into the next session.
  The update action turns the same cache on at the top of `main()`; its path gate asks
  `hasAgreement` through `evmRead` rather than building a provider of its own, and a page's
  destination is read once (`files/read`), with the confirming `files/stat` only when the
  bytes there already match the source's.
- **No handle read on the render path (2026-12-02).** The render knows each item's author Safe
  (`body.author`) and nothing about its handle: `S2SRegistry.nameOf(safe)` is not called, the
  registry address sits in neither the manifest nor `endpoints`, and every call would spend one of
  the same 50 requests that already carry the manifest, modules, config and gate reads. A per-item
  lookup is unbounded in the item count and cannot ride there; one per page (the byline) is the only
  bounded form. Whether the page resolves the name at render time or the reader resolves it when it
  displays the address is open.
- **Update batches (2026-11-25):** an update run costs 23 requests in the worst case: 17
  measured, plus 6 for a run whose assets tree and both root txt files all change. A page costs
  at most five: read the destination, cat the source, the path gate, rm, cp the new one. A
  replacement takes that path without the stat; a page whose bytes already match the source pays
  the stat, and its gate asks the chain nothing because the genesis is the same, so the stat and
  the chain read never both fall on one page and no page pays six.
  A withdrawal adds five. On those costs four pages are 23 + 20 = 43, three pages plus one
  withdrawal 23 + 15 + 5 = 43, two pages plus two withdrawals 23 + 10 + 10 = 43, and five pages
  23 + 25 = 48, still under the cap. The sequence reserves six per page as a conservative margin,
  so it plans on four pages 23 + 24 = 47, three with one withdrawal 23 + 18 + 5 = 46, two with
  two 23 + 12 + 10 = 45, and five 23 + 30 = 53, over the 50-request cap. The 23 assumes the root
  listing answers; a listing that fails or is discarded spends one more per root txt name, so
  four pages leaves three requests under the reservation and a site with more than three root txt
  names would overrun that fallback. A destination whose read answers `unknown` is asked twice
  and then stat'd (see the fail-closed bullet), which spends two extra requests; the page copies
  run under `Promise.all`, so every destination read is issued before any refusal and four pages
  can spend eight extra, not two. The cap is 50 with no slack below it, so `sequence.ts` uses
  three constants: four pages with no withdrawal, three with one, two with two. It fills one
  batch in job order until adding the next page would pass 50, capped at the size the pending
  withdrawals allow. Six pages therefore ride as 4 + 2, and a render with one withdrawal as
  3 + 3. On a publish, each batch runs sequentially: each call writes a contenthash and the next
  copies that tree forward. A later publish batch passes the previous batch's root as `baseCid`;
  the action refuses before copying or writing when `contenthash_wrapped` names a different root;
  preview and dev pass none, and a failed later batch now reports the last landed root with
  `success:false` rather than dropping it. A removal rides with the batch that carries the genesis named in its
  `replacedBy` (the update only applies
  it when that genesis is among its own jobs), and one whose replacement appears in no batch rides
  the last batch so the update traces the skip rather than dropping it; a revoke rides with the
  last batch. A reset is never batched, because it starts from an empty tree.
- **Update fails closed (2026-11-26):** the destination read is the only evidence the path
  gate gets, so an inconclusive answer is never handed on as "free". The read is asked once
  more, then `files/stat` is asked; if neither positively says the path is empty, the job is
  refused and nothing is written. (Before, one flaky read let a job classify an occupied path
  as an ADD and skip the `hasAgreement` check.) The stale root txt names come from the ROOT
  listing — its plain files other than `index.html`, since a page is a directory — because a
  200 with no entries in `assets/txt` is indistinguishable from an empty directory, and taking
  that as the whole set left a stale `robots.txt` at the root forever; the `assets/txt` listing
  is only the fallback for when the root listing is unknown. On a fresh tree (reset or no
  previous root) the `/assets` and root txt `rm`s are skipped when nothing can be at the name,
  saving about four requests on a reset without trusting any listing. The previous-pointer read
  starts against the canonical node in the warm-up batch instead of waiting behind the config
  read; a legacy `domain` override spends one unused read, and nothing else changes. The publish
  gate starts in the same batch only when the tree is fresh, where every job is an ADD and the
  gate will certainly be asked.
- **Hardcoded secrets (GAP-9) — action-side resolved 2026-08-07:** `libs/constants.ts` (and
  `renderer/constants.ts`) deleted; gateway + RPCs now arrive via the `endpoints` action input,
  not hardcoded. Zero secrets in `actions/src`. Remaining: orchestrator `rpcs` source unwired
  (handoff §6) + rotate the previously-exposed keys. See SPEC-00 GAP-9.
- **Lens gone from the action path (GAP-10 ✅):** `api.testnet.lens.xyz` is no longer called by
  actions (`lens.factory.ts` → `module.factory.ts`). Lens remains only on the authoring side.
- **Provenance (GAP-1):** `render/main.ts` builds the metadata from the item's public metadata
  (`author.address` from the item's `public.author`, `contentCid = body.cid`, `contentGenesis = the job's genesis (job.sourceId ?? job.id)`, `isBasedOn.genesis = toBytes32Id(body.parent)`);
  PKP-signed in `render/metadata.ts`. The author identifier is a JSON-LD `PropertyValue` node
  naming a CAIP-10 account id: `propertyID: 'CAIP-10'`, `name: 'Safe smart account'`,
  `value: 'eip155:8453:<authorSafeAddress>'` — the address exactly as the item carries it, chain
  id from one constant in `render/metadata.ts` (the same one the PKP `verificationMethod` uses).
  The `publication` node mirrors it: one `propertyID: 'CAIP-10'` PropertyValue naming the
  publication Safe (the `multisig` `getDomainOwnerAndModules` returns), plus `name` holding the
  publication's ENS name. The render signer appears nowhere on the `publication` node — it is the
  proof's `verificationMethod`; the retired `address` / `address:safe` pair is gone, and the node
  key is `publication` (old pages keep the retired `publisher` key; nothing reads the term).
  `update/verify.ts` reads the author identity through
  shared's `accountAddress()` and selects by value shape, not by term, so a page pinned before
  either change still reads as the same address. GAP-1's only remaining tail is the
  `S2SContentInfo` type-rename.
  The genesis is the colophon's explicit `identifier`, and `encoding.sha256` binds it to the page
  bytes; `contentUrl` names `body.cid` and has no fallback. The init homepage has no manuscript
  author: its colophon's `identifier` is `init`, the author node is omitted, and the publication
  node still names the publication Safe and the ENS name.
- **Canonicalization (GAP-2):** `render/metadata.ts` signs JCS-RFC8785 of the schema and proof
  options and records `proof.canonicalization`. `update/verify.ts` requires the marker and
  recomputes the same payload; a page without it is refused with a re-render instruction.
- **Dead code:** `__renderer/`, most dag/cbor helpers in `ipfs.factory.ts`,
  `processBase`/commented base-merge in `render/data.ctrlr.ts`.

## Safe-to-change vs do-not-touch

- 🟢 Handlebars templates/helpers, RPC URLs, timeouts, log lines, dead code removal.
- 🔴 The `"lit actions auth"` string; record-key names/set; the contenthash
  codec; the canonicalization in `metadata.ts`; anything that makes an action depend on a Node
  built-in (breaks INV-7); writing a CIDv0 root as-is (`0xe3010070…`), which no standard contenthash parser accepts, so
  eth.limo refuses the name.

---

## Test coverage (seam/invariant → test → status)

> The I/O tables in §A are fixture definitions; this section records **which tests exist and their
> status**, so gaps surface in the spec rather than only at runtime. Statuses: ✅ covered, ⚠ stale,
> ⛔ missing, ⊘ skipped. **The action tag ≠ dir ≠ config name** (see §Sub-component map): the
> `update` action emits `'evm-update'`, which its tests assert; the `render` action emits `'render'`
> on success and `'single'` on failure.

| Seam / invariant                                                               | Test file                                | Status                | Note                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------ | ---------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ActionResult` envelope (ok/action/trace; fatal-vs-non-fatal; `requireFields`) | `shared/src/rendering/action-io.test.ts` | ✅                    | shape-only, Lens-era fixtures but value-agnostic                                                                                                                                                                                                                                                                                                                                                                  |
| dev `prep→single→update` sequence (Bun runner, no gates)                       | `shared/src/rendering/sequence.test.ts`  | ⚠ **blocked (live)**  | reads `TEST_CONTENT_IDS` (comma-separated) and falls back to a real bytes32 genesis; `chainReady` requires `MAINNET_RPC_URL`, `BASE_RPC_URL`, `TEST_PUBLICATION` and `TEST_PRIVATE_KEY`, so the live tests skip without them |
| dev sequence shape contract (prep→single input handoff)                       | `sequence.test.ts` “seam contract”       | ⚠ blocked (live)      | runs prep live and validates every job with `validateSingleInput`; same `chainReady` gate |
| non-fatal trace survives (ok:true + trace, no error join)                     | `sequence.test.ts` Test 3                | ⊘ skipped             | `describe.skip` — TODO, never authored. The fatal-vs-non-fatal rule (§I/O) is untested. |
| stage-failure envelope (ok:false, string error, no throw)                      | `sequence.test.ts` Test 4                | ✅ (gated)            | runs only when `chainReady`; covers a no-modules publication                                                                                                                                                                                                                                                                                                                                                      |
| stage transport per render mode + preview capability gate                     | `sequence.test.ts` (mode blocks)         | ✅                    | mocked `runAction`: runner/Lit per stage for `dev`, `preview`, `publish`; `preview`/`unsigned` input values; `preview` without `capabilities.unsignedRender` throws before any dispatch |
| preview item gate + preview revoke guard                                       | `press/actions/src/libs/decrypt.test.ts`, `render/revoke-guard.test.ts` | ✅                    | `decryptRaw` asks `hasAgreement` on the normalised genesis first on both a publish and a preview, so an agreed item is public and lists for every author; in a preview an offer falls through to `canPreview`, so another author's offer is dropped and a listed reviewer opens it; a non-`true` answer refuses and a read that throws propagates so the job fails; the guard asks `hasAgreement` alone on a publish, and in a preview asks `safe()` then the module's one `canRead(genesis, safe)`, keeping an offer-only genesis live when it admits or when either read fails, and revoking on a definitive false even when a separate `hasOffer` would say true. `canPreview`'s three paths and its fail-closed reads are covered in `shared/src/gates/index.test.ts`, and the start-gate split (an id the publication never recorded goes to `isCallerAuthor` for the caller's own draft, a recorded id whose offer ended is refused before fetch without asking `isCallerAuthor`, a failed record read fails before fetch, an offered one goes through `canPreview`, admission on the requested id) in `render/start-gate.test.ts`; `hasPublicationRecord`'s `isGenesis` read and literal-true handling in `libs/gates.test.ts` |
| render fatal set (template bundle, referenced partial, empty page) | `press/actions/src/renderer/render-fatal.test.ts` | ✅ | template cat 404 rejects; an empty template rejects; a referenced partial 404 rejects; an unreferenced partial is never fetched; a nested reference is fetched transitively; `@partial-block` and parameterised tags stay literal; the happy path still returns HTML |
| publish signature failure vs unsigned | `press/actions/src/render/metadata.test.ts` | ✅ | a failed key read rejects a publish with `page signing failed:`; `unsigned` does not read the key and returns the colophon without `proofValue` |
| decrypted collection item path + one decrypt per body | `press/actions/src/render/direct-path.test.ts` | ✅ | a decrypted item gets the path `pathsForCollections` resolves; one body in two collections decrypts once; one id at two cids decrypts and verifies twice |
| private-field filter on an encrypted collection item | `press/actions/src/render/data.ctrlr.test.ts` | ✅ | an encrypted item survives a `title` filter for the post-decrypt pass, still fails a `postType` filter, and a plaintext item keeps the single pre-decrypt filter |
| `update` gate classification (REFRESH vs ADD, remove as repair, reset via `canReset`, preview) | `press/actions/src/update/page-gate.test.ts` | ✅ | one destination read per job, reused by the gate and the refresh check; `canPublish` asked once per request, never for a removal; a removal whose `replacedBy` is in no job of the call is skipped and traced (batching rides on this rule) |
| slug-change removal from render | `press/actions/src/render/slug-change.test.ts`, `shared/src/rendering/sequence.test.ts` | ✅ | render decrypts and verifies the previous version before emitting the old path with `replacedBy`, skips a revoked render, hash/author mismatch, denied decrypt and root/unresolved/same path, and ripple and collection-member jobs do not emit a duplicate removal; the sequence merges render removals into update, drops malformed and duplicate entries, and deletes the old path only when its replacement is in the same run |
| init homepage render and root path | `press/actions/src/render/init.test.ts`, `update/init.test.ts` | ✅ | prep emits one `/` job from the `home` template; render admits it by `canPublish`, or when false by the publication's `authorOf(renderedContentIds[0])` (a bare init request has no `renderedContentIds[0]` and stays refused; `renderedContentIds[0]` = `init` gives `authorOf(init) == 0` and stays refused), skips body fetch, decrypt, revoke, collections and slug-change detection, renders empty template data with collection slugs as `[]`, signs identifier `init` with no author node and the publication node at the publication Safe; update writes root `index.html`, refreshes an existing `init` root without asking `canPublish`, refuses an occupied root under an active agreement, and replaces an unagreed one |
| `update` budget + fail-closed reads | `update/requests.test.ts`, `reset.test.ts`, `root-txt.test.ts`, `revoke-retry.test.ts`, `verify.sanitize.test.ts`, `verify.chain.test.ts` | ✅ | requests counted per path; batching (four pages in one call, six as 4 + 2) is asserted in `shared/src/rendering/sequence.test.ts`; a preview writes no contenthash; an unreadable destination is re-asked once, then refused — never treated as free; `sanitizeRemovePath` refuses traversal and the reserved roots; a failed copy of the previous root says the tree must be rebuilt; the pointer is read once per call |
| author-tree bulk loader (module discovery, branch selection, CAR resolve, fallback) | `press/actions/src/libs/author-tree.test.ts` | ✅ | resolves the records module by enabled module and ERC-165 interface id, reads `tree`, selects the publication branch, exports once per invocation, resolves with `expectedRoot`, and falls back per entry on every miss or failure |
| UnixFS item leaf decode | `press/actions/src/libs/unixfs.test.ts` | ✅ | raw and dag-pb leaves decode to text, including multi-chunk files; malformed or missing blocks fail cleanly |
| module.factory tree-backed bulk read | `press/actions/src/libs/module.factory.test.ts` | ✅ | new cases cover the optional author-tree loader, the four-entry threshold, serving a leaf only on exact genesis and CID match, and per-entry `catFile` fallback; single-item reads stay cat-based |
| INV-append / `makeOffer` / `hasAgreement` on-chain gating (the trust boundary)      | —                                        | ⛔ **missing**        | the module's Hardhat suite has no test for the genesis-author append gate (its `makeOffer` test is a happy path); INV-append is untested on-chain.                                                                                                                                                                                                                                                                                       |
| INV-8 desync (records-updated-but-group-not, and inverse)                      | —                                        | ⛔ missing            | flagged as a contract test in §Test seams; not authored                                                                                                                                                                                                                                                                                                                                                           |
| GAP-2 canonicalization (nested-key tamper → verify fail; marker-less page → refused) | `update/verify.canonicalization.test.ts` | ✅ | a marker-less page is refused; a nested-field change invalidates a JCS signature |
| determinism (frozen clock: `metadata.ts` `new Date()`, `update` `Date.now()`)  | —                                        | ⛔ missing            | output CIDs non-deterministic; no clock injection                                                                                                                                                                                                                                                                                                                                                                 |

### Fixture requirement (dev-path test unblock)

`contentIds` is a **bytes32 genesis**, not a Lens post id. Live fixture (from a real publish on
`s3nl.soul2soul.eth`, makeOffer tx `0x6d10f033…`):

- **publication:** `s3nl.soul2soul.eth` (`.env: TEST_PUBLICATION`, len 18)
- **genesis / contentId:** `0x9a1600a648241726b0470d0b0b85df1d166e0aa74b88789b5f569294baa5a063`
- **env vars present in `.env`:** `TEST_PUBLICATION`, `TEST_PRIVATE_KEY`, `TEST_AUTHOR_SAFE`, `TEST_CONTENT_IDS` (read by the test, comma-separated)
- **env vars MISSING from `.env`:** `MAINNET_RPC_URL`, `BASE_RPC_URL` → must be added or the live tests skip silently (`describe.skipIf(!chainReady)`)

**Remaining fixture work:**

1. `shared/src/rendering/fixtures/inputs.ts` — `sampleJob.id` and `validPrepInput.contentIds` use
   `'lens-post-1'`; update to a genesis-shaped id for consistency (value-agnostic for the local
   shape tests, but stops misleading readers).
2. `.env` — add `MAINNET_RPC_URL` + `BASE_RPC_URL` (L1/L2 endpoints) so `chainReady` is true.

### Tests hit live infra — hermeticity gap

The live sequence test fetches CIDs from the chain, calls the real Bun runner
(`run.transport-union.dev`), and (in `preview:true` merged) **pins to the shared Kubo node** (skips
only the on-chain write). The action tests stub IPFS and RPC locally, and `sequence.test.ts` mocks
`runAction` to assert the mode routing, but no test drives the full pipeline hermetically — live
runs are flaky and mutate shared state.

---

## Test seams (for the per-action → sequence plan)

- **Determinism:** freeze the clock — `metadata.ts` `new Date().toISOString()` and `updateDagItem`
  `Date.now()` make output CIDs non-deterministic. Inject a test key for `getPrivateKey` to make
  signatures reproducible (and to verify the INV-5 round-trip).
- **Endpoints:** the runner URL is hardcoded; the gateway and RPC lists arrive in the `endpoints`
  input. Parameterize the runner URL to point integration runs at ephemeral infra. (Lens is gone
  from the action path — GAP-10.)
- **Per-action fixtures:** capture one real `S2SManifest`, `S2SPublicationConfig`, encrypted +
  unencrypted `S2SBody`, and a `S2SJob`. Assert output shapes per the tables above.
- **Sequence test:** prep.jobs → single(job) → update(renderedJobs); assert the shape handed
  across each boundary (this is where the camelCase/snake class of bug surfaces first).
- **Negative tests that prove invariants:** path-gateway serve → `/assets` breaks (INV-11);
  records-updated-but-group-not (INV-8) as a contract test. The canonicalisation negative test
  exists (`update/verify.canonicalization.test.ts`).
