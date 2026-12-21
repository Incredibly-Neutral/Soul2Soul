// ============================================================================
// Author write path — the CLI port of neutralpress' publishToPublication.
//
// Flow (upload/publish):  parse note → buildContentItem (shared) →
//   Kubo upload (2-space JSON to match the Filecoin CAR rootCid) →
//   frontmatter identity block → drafts-log append (real writes only) →
//   on-chain makeOffer → the rest of the frontmatter write-back → durability legs.
//
// Flow (revoke):          on-chain retract FIRST (the genesis author's verb,
//   and terminal: it ends the genesis and tombstones the latest version, so the
//   note id can never be offered again), then a remove-plumbing re-render so the
//   revoked path stops resolving on the production site.
// ============================================================================

import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

import {
  COLLECTION_MANIFEST_FILENAME,
  COLLECTION_MEDIA_TYPE,
  authorAddress,
  backupRenderCids,
  buildContentItem,
  collectionMemberId,
  parseMarkdownNote,
  renderwithLitActions,
  runFilecoinLeg,
  subdomainOf,
  toBytes32Id,
  toPreviewLabel,
} from '@s2s/soul2soul-shared';
import type {
  ParsedNote,
  RenderDurabilityEnvelope,
  S2SCollectionDocument,
  S2SContentBody,
  S2SManifest,
} from '@s2s/soul2soul-shared';
import type { PublicInputV2 } from '@s2s/soul2soul-shared';
import { S2SPublicationModuleV0_1 } from '@s2s/publication-contracts';
import type { Address } from 'viem';

import { createFilecoinStorage } from '../adapters/filecoin';
import {
  CID_KEY,
  ENCRYPTED_KEY,
  LEGACY_CID_KEY,
  LEGACY_ENCRYPTED_KEY,
  frontmatterDateToUnix,
  resolveEncryption,
  resolveKuboCid,
  upsertFrontmatter,
} from '../lib/frontmatter';
import { CliError, UsageError, ActionError, describeError } from '../lib/errors';
import { authorSafeState } from './author-safe';
import { loadCollectionDocument } from './collection';
import { requireSetting } from './config';
import { buildEncryptFn, fetchStoredItem, storedBodyIsDecryptable } from './encrypt';
import { gatewaySessionForConfig } from './gateway';
import {
  appendDraft,
  draftsFactory,
  normaliseDraftLabel,
  resolveDraftsModule,
  setDraftLabel,
  type AppendedDraft,
  type DraftsSeam,
  type ResolvedDraftsModule,
  type SetDraftLabelDeps,
} from './drafts';
import { ipfsUri } from '../lib/ipfs-link';
import { manifestFor, type CliContext } from './context';
import { choosePreviewMode, type PreviewModeChoice, type RenderEncryption } from './preview-mode';
import { PublicationService, type AuthorListing } from './service';

// ===========================================================================
// Shared result types
// ===========================================================================

/**
 * The root-CID write (`batchSetRecords` on the ENS records module), extracted
 * from the update action's trace. Whoever publishes needs to be able to tell
 * "the site did not change because the write failed" from "the write landed on
 * a node nobody resolves" — the action's trace is the only place that says.
 */
export interface RootTxOutcome {
  /** Tx hash of the root-CID write, when the node returned one. */
  hash?: string;
  /** `evmWrite`'s verdict — a mined-but-reverted tx is `false`. */
  success: boolean;
  /** Receipt status (1 = landed, 0 = reverted), when a receipt was waited for. */
  status?: number;
  blockNumber?: number;
  /** Send/revert error, when there is one. */
  error?: string;
}

export interface RenderOutcome {
  cid: string;
  path: string;
  /** The remove entries the update action was given (revoke/slug change). */
  remove: { path: string; replacedBy?: string }[];
  /** ipfs://<rootCid>/<path> style human-readable preview link. */
  previewUrl: string;
  /** Production ENS-based link (publish only). */
  prodUrl: string | undefined;
  /** ipfs://<rootCid> gateway-agnostic link. */
  ipfsUrl: string;
  /** Root-CID write outcome (absent on preview, which never writes on-chain). */
  rootTx: RootTxOutcome | undefined;
  /** Raw update-action trace: node list, previous root, new root, write result. */
  trace: unknown[];
}

/** What a manuscript republish reports: the new root and its on-chain write. */
export interface RepublishOutcome {
  cid: string;
  rootTx: RootTxOutcome | undefined;
  trace: unknown[];
}

/**
 * Pull the root-CID write outcome out of the update action's trace.
 *
 * The action pushes `JSON.stringify(evmWrite(...))` as one trace entry and
 * prose for everything else (update/main.ts). Scanning from the end means a
 * future action that logs more than one write still yields the LAST one, which
 * is the one that set the root.
 */
export function rootTxFromTrace(trace: unknown[] | undefined): RootTxOutcome | undefined {
  if (!trace) return undefined;
  for (let i = trace.length - 1; i >= 0; i--) {
    let entry: any = trace[i];
    if (typeof entry === 'string') {
      try {
        entry = JSON.parse(entry);
      } catch {
        continue;
      }
    }
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.success !== 'boolean') continue;
    const receipt = entry.receipt;
    return {
      hash: typeof entry.hash === 'string' ? entry.hash : undefined,
      success: entry.success,
      status: receipt?.status != null ? Number(receipt.status) : undefined,
      blockNumber: receipt?.blockNumber != null ? Number(receipt.blockNumber) : undefined,
      error: typeof entry.error === 'string' ? entry.error : undefined,
    };
  }
  return undefined;
}

export interface AuthorWriteResult {
  /** Stable on-chain identity (genesis objectId). */
  objectId: string;
  /** The note's own title, as parsed for the render and the body. */
  title: string;
  /** Kubo root CID of the content JSON. */
  kuboCid: string;
  /** Publication ENS name (e.g. name.soul2soul.eth). */
  publication: string;
  /**
   * The publication's module address, when the run resolved the publication.
   * `upload` resolves no publication (it needs only the name), so it is
   * undefined there; a render or offer always fills it. `works append` records
   * it so the publication is not resolved twice.
   */
  module: Address | undefined;
  subdomain: string;
  /** makeOffer transaction hash on L2 — present only when the run offered on-chain. */
  txHash: string | undefined;
  /** Present when the command ran the render pipeline. */
  render: RenderOutcome | undefined;
  /** Whether the note file's frontmatter was updated. */
  frontmatterWritten: boolean;
  /**
   * The drafts-log append this write made — undefined on a preview, which is
   * the one write-shaped run that must not touch the log.
   */
  draft: AppendedDraft | undefined;
}

export interface AuthorWriteOptions {
  /** Run the render pipeline (preview or prod depending on publish). */
  render: boolean;
  /** true → live prod update (prod render + durability pins); false → preview render only. */
  publish: boolean;
  /** true → also append the on-chain makeOffer. `upload`/`preview` make no offer. */
  offer: boolean;
  /** Revocation remove entries (render path only). */
  remove?: { path: string; replacedBy?: string }[];
  /**
   * Ids being revoked. The pipeline resolves each id's page path in prep, with
   * the renderer's own createPath and the publication's template, and removes
   * that. The slug travels with it because a retracted item's stored body no
   * longer carries one.
   */
  revoke?: { id: string; slug?: string; locale?: string; postType?: string }[]; /**
   * Allow replacing a previously-encrypted genesis with a plaintext body
   * (`--allow-plaintext`). Without it, a republish that drops `encrypted: true`
   * is refused — see `guardEncryptionDowngrade`.
   */
  allowPlaintext?: boolean;
  /**
   * Refuse unless the author Safe's append would become an agreement (it is the
   * publication Safe, or a whitelisted author). `publish` sets this; `offer`
   * does not, because offering is exactly what the refusal names as the next
   * step.
   */
  requireListing?: boolean;
}

/** What a test may replace in `authorWrite`: the drafts log's own reads. */
export interface AuthorWriteDeps {
  /**
   * The seam the append resolves its module through. Left out by every command:
   * the append then reads the chain, as `s2s drafts list` does.
   */
  draftsSeam?: DraftsSeam;
  /**
   * The reads and the send the label write uses. Left out by every command: the
   * label then reads the Safe's owners and sends through `authorRunner`.
   */
  labelDeps?: Partial<SetDraftLabelDeps>;
}

// ===========================================================================
// Author flow
// ===========================================================================

/**
 * Parse, sign, upload, and append a note to a publication. `render` runs the
 * preview/prod render pipeline; `publish` gates which one. Durability
 * (Pinata/Filebase/Filecoin) is fired fire-and-forget on real uploads.
 */
/** What the uploader signs for one parsed note: the public metadata and the body. */
export interface NoteSigningInputs {
  pub: PublicInputV2;
  body: S2SContentBody;
}

/**
 * The values one upload digests for a parsed note.
 *
 * Pure and exported so a test can run the write path's own mapping instead of
 * a copy of it: `drafts fetch` rebuilds a note from a stored item, and the only
 * check that the rebuild is faithful is that this function turns the rebuilt
 * note back into the item it came from.
 *
 * `modifiedDate` is this upload's time by construction, and `attributes` are
 * never recorded by this CLI; everything else comes off the note.
 */
export function noteSigningInputs(
  parsed: ParsedNote,
  options: { subdomain: string; creationDate: number; modifiedDate: number },
  extra: { collection?: S2SCollectionDocument } = {},
): NoteSigningInputs {
  const custom = { ...parsed.custom };
  // `publications` is addressing metadata consumed by resolvePublication, not
  // template data. Keep it out of the body for the same reason `label`
  // stays out: it would change the objectId of any note that carries it.
  delete custom.publications;
  if (parsed.summary !== undefined) custom.summary = parsed.summary;

  return {
    pub: {
      specVersion: '2',
      postType: parsed.postType,
      mediaType: extra.collection ? COLLECTION_MEDIA_TYPE : 'text/markdown',
      parent: String(parsed.parent),
      position: String(parsed.position),
      publication: options.subdomain,
      locale: parsed.locale,
      creationDate: options.creationDate,
      modifiedDate: options.modifiedDate,
      base: parsed.slug,
      tags: parsed.tags,
      attributes: undefined,
      // Public but unsigned: it rides on the stored public part, never the body,
      // so a label does not move the objectId. `null` is no label, and the
      // builder writes nothing for it.
      label: parsed.label ?? undefined,
    },
    body: {
      title: parsed.title,
      slug: parsed.slug,
      content: parsed.content,
      custom,
      ...(extra.collection ? { collection: extra.collection } : {}),
    },
  };
}

/**
 * Refuse a `publish` whose append would be recorded as an offer.
 *
 * The site serves agreements only (`getAgreements`), so an append from an
 * author who is neither the publication Safe nor whitelisted uploads, pins and
 * offers and then never appears — the exact silent outcome this gate turns
 * into a refusal that names `s2s author offer`.
 *
 * A failed read is not a verdict: a flaky RPC must not block a publish, and
 * `simulateAuthorWrite` still refuses a write the chain would reject. So the
 * read failure warns and continues.
 */
export async function guardAuthorListing(
  ctx: CliContext,
  service: PublicationService,
  publication: string,
  notePath: string,
  author: Address,
): Promise<void> {
  let listing: AuthorListing;
  try {
    listing = await service.authorListing(author);
  } catch (err) {
    ctx.out.warn(
      `could not check whether ${author} is listed on ${publication}: ${describeError(err)}` +
        ' — publishing anyway; the on-chain write is still simulated first',
    );
    return;
  }
  if (listing.listed) return;

  const safe = service.getMultiSig();
  throw new CliError(
    `refusing to publish ${notePath}: the author Safe ${author} is neither the publication Safe nor a\n` +
      `whitelisted author of ${publication}, so makeOffer records its append as an offer. The site\n` +
      'serves agreements only, so the note would never appear.\n' +
      `  next: run \`s2s author offer ${notePath}\` to record the offer on purpose, or have the\n` +
      `  publication Safe ${safe} whitelistAuthor(${author}) and publish again.`,
    1,
    'author_not_listed',
  );
}

export async function authorWrite(
  ctx: CliContext,
  notePath: string,
  publication: string,
  opts: AuthorWriteOptions,
  deps: AuthorWriteDeps = {},
): Promise<AuthorWriteResult> {
  const raw = readFileSync(notePath, 'utf8');
  // Basename, not the full path: `parseMarkdownNote` slugifies the filename as
  // the fallback title, so an absolute path slugifies into `/home/…/note` —
  // `homejoerawhitepaperauthor` — and that becomes the render path.
  const parsed = await parseMarkdownNote(raw, basename(notePath));
  // `encrypted` is the key this build writes, `encryption` its legacy spelling.
  // Shared's parser only knows the legacy one, so resolve both here and let the
  // one value drive the encryptor, the downgrade guard and the write-back.
  parsed.encryption = resolveEncryption(parsed.frontmatter);
  // A whitespace-only or null `post_type` is not a type. Normalize to the
  // parser's default before anything signs it, so the item and the write-back
  // below agree on the type that was published.
  if (missingPostType(parsed.frontmatter)) parsed.postType = 'post';
  // A folder is one manuscript: its manifest is the note, and its
  // members travel in the body. Loaded before any chain or IPFS work, so a
  // folder that cannot be read as a collection fails as a usage error.
  const collection =
    basename(notePath) === COLLECTION_MANIFEST_FILENAME
      ? await loadCollectionDocument(notePath, parsed)
      : undefined;

  // Resolve the encrypt function FIRST, before any chain/IPFS work: a note with
  // `encrypted: true` and no usable Lit key/PKP must fail closed with a usage
  // error, not upload a plaintext (or error-string) body. `upload`, `preview`
  // and `publish` all land here, so this one place covers them. (`offer` lands
  // here too — it uploads unless `--cid` says the bytes are already on IPFS; on
  // that path it verifies the target item instead — see offerContent.)
  const encryptFn = buildEncryptFn(ctx, parsed, notePath);

  // Refuse a silent downgrade (encrypted genesis → plaintext body).
  await guardEncryptionDowngrade(ctx, parsed, notePath, opts);

  // The author id is the author Safe's bare address, not the EOA — that is what
  // the plugin writes and what the manuscript's owner is. The item carries no
  // author proof; the key only signs the action auth and owns the Safe.
  // Resolved before the service so an on-chain append can be sent by the Safe.
  const author = await authorSafeState(ctx);
  if (!author.deployed && !opts.publish) {
    // A given Safe is deployed by its owners, not by this CLI: `author init`
    // would refuse it, so pointing there would be a dead end. A preview can
    // read the id and render; an upload cannot, and is refused below.
    ctx.out.warn(
      `author Safe ${author.address} is not deployed — ${
        author.safeSource === 'given'
          ? 'its owners have to deploy it on Base'
          : 'run `s2s author init`'
      } (an upload appends a draft, and that fails until it is deployed)`,
    );
  }

  // The append's two requirements are checked BEFORE the pin, not after it. A
  // Safe that is not deployed enables no drafts module, and a module that does
  // not resolve fails the append: discovered after the upload, either leaves
  // bytes pinned that no version in the log names. Resolving the module here
  // also means the append does not resolve it a second time.
  let draftsModule: ResolvedDraftsModule | undefined;
  if (opts.publish) {
    const rpcUrl = ctx.rpcs.L2[0];
    if (!rpcUrl) {
      throw new UsageError('no L2 RPC endpoint configured — set S2S_RPC_L2 (or BASE_RPC_URL)');
    }
    if (!author.deployed) {
      throw new CliError(
        `refusing to upload: the author Safe ${author.address} is not deployed, so it enables no drafts module and the append would fail — ${
          author.safeSource === 'given'
            ? 'its owners have to deploy it on Base'
            : 'run `s2s author init`'
        }`,
        1,
        'author_safe',
      );
    }
    try {
      draftsModule = await resolveDraftsModule(
        { safe: author.address, rpcUrl, factory: draftsFactory(ctx.config) },
        deps.draftsSeam,
      );
    } catch (err) {
      throw new CliError(
        `refusing to upload: ${err instanceof Error ? err.message : String(err)}`,
        1,
        'drafts_module',
      );
    }
  }

  // `upload` makes no offer: the publication contributes only its name, which is
  // derived locally. Resolving the Safe + modules is needed to offer on-chain
  // or to render — so a publication that does not exist yet (or an ENS name
  // with no address record) must not block an upload.
  const needsChain = opts.offer || opts.render;
  const service = needsChain
    ? await PublicationService.init(
        {
          l1: ctx.l1,
          l2: ctx.l2,
          l2Runner: ctx.l2Runner,
          ensRegistry: ctx.ensRegistry,
          ipfs: ctx.ipfs,
          // Only the append is an author write, and it must carry the Safe as
          // msg.sender — so the bundler-backed runner is only built when the
          // run actually offers on chain.
          ...(opts.offer
            ? { author: { address: author.address, runner: await ctx.authorRunner() } }
            : {}),
        },
        publication,
      )
    : undefined;
  const subdomain = service?.subdomain ?? subdomainOf(publication);

  // `publish` promises the note appears on the site, and only an agreement is
  // served: an unlisted author's append is an offer. Checked before the note is
  // encrypted or pinned, so a refusal leaves no bytes behind. The final
  // objectId does not exist yet; a first publish has no genesis, so it cannot
  // be an admitted document either.
  if (opts.requireListing && service) {
    await guardAuthorListing(ctx, service, publication, notePath, author.address);
  }

  const now = Math.floor(Date.now() / 1000);
  // The two recorded dates. `modifiedDate` is this upload; `creationDate` is the
  // note's own birth and must stay put across revisions. The chain is the same
  // one the write-back below uses — `creation_date`, else the `modified_date`
  // the note already had (a lower bound on how long it has existed), else now —
  // so the first publish signs exactly the date it records.
  const declaredCreation = parsed.frontmatter['creation_date'];
  const creationDate =
    frontmatterDateToUnix(declaredCreation) ??
    frontmatterDateToUnix(parsed.frontmatter['modified_date']) ??
    now;
  if (
    declaredCreation !== undefined &&
    declaredCreation !== null &&
    declaredCreation !== '' &&
    frontmatterDateToUnix(declaredCreation) === undefined
  ) {
    // Falling back to `now` here would re-birth the note on every publish and
    // change its objectId each time, so refuse and name the value.
    throw new UsageError(
      `refusing to publish ${notePath}: frontmatter \`creation_date\` is ${JSON.stringify(declaredCreation)}, which is not a date. Fix it to \`YYYY-MM-DDTHH:mm:ss\` (UTC) or remove the key.`,
    );
  }
  const { pub, body } = noteSigningInputs(
    parsed,
    {
      subdomain,
      creationDate,
      modifiedDate: now,
    },
    { collection },
  );
  const authorSigner = ctx.safeAuthorSigner(author.address);
  await authorSigner.assertCanSign();
  const contentItem = await buildContentItem(pub, body, encryptFn, author.address);

  const objectId = parsed.genesis ?? contentItem.objectId;
  // 2-space JSON.stringify is load-bearing: filecoin-pin builds the CAR from
  // the same serialized bytes, so Kubo CID == Filecoin rootCid (CID parity).
  const kuboCid = await ctx.ipfs.addToKubo(JSON.stringify(contentItem, null, 2), 'content.json');
  ctx.out.log(`✓ uploaded ${kuboCid} (${objectId.slice(0, 12)}… → ${subdomain})`);

  // The identity block is written BEFORE the append: the note has to name its
  // genesis by the time the log records one, or a run whose append succeeds and
  // whose offer fails leaves a row no note names. Written first, the worst case
  // is a duplicate version, never an orphan.
  const identityUpdates: Record<string, string> = {};
  if (!parsed.genesis) {
    identityUpdates.genesis = objectId;
    identityUpdates.author = author.address;
  }
  // Freeze the slug when the note has no stored slug, on a real write only
  // (preview must not write it). Without a stored frontmatter value the parser
  // derived one from the title (or filename); writing it back pins it so a
  // later title change keeps the same URL. An existing non-empty string slug
  // is the author's and is never overwritten here, and an empty derived slug
  // (a punctuation-only title) writes nothing.
  const derivedSlug = nonEmptyString(parsed.slug);
  if (opts.publish && derivedSlug && !nonEmptyString(parsed.frontmatter['slug'])) {
    identityUpdates.slug = derivedSlug;
  }
  // The note may predate `creation_date`: neutralpress fills it on save, the CLI
  // never did. There is no way to recover the real first-write time from the
  // file, so an existing note is stamped with the modified time it already had
  // (a lower bound on how long it has existed) rather than with `now`. Write
  // back the recorded value itself, so the next revision records the same birth.
  if (!nonEmptyString(parsed.frontmatter['creation_date'])) {
    identityUpdates.creation_date = new Date(creationDate * 1000).toISOString().slice(0, 19);
  }
  // Format migration: an author pinned before the change is rewritten to the
  // bare address it names, whatever that address is (a spelling change, not a
  // re-attribution). Never on the first publish, where the genesis author above
  // is authoritative and a stale declared one would otherwise win. The shared
  // helper is the only code that knows what the retired spelling was, so ask it
  // whether the value needs rewriting rather than matching the form here.
  const declaredAuthor = nonEmptyString(parsed.frontmatter['author']);
  if (parsed.genesis && declaredAuthor !== undefined) {
    const bare = authorAddress(declaredAuthor);
    if (bare !== declaredAuthor.toLowerCase()) identityUpdates.author = bare;
  }
  let frontmatterWritten =
    Object.keys(identityUpdates).length > 0
      ? writeNoteFrontmatter(notePath, identityUpdates)
      : false;
  // A real write records the version in the author Safe's drafts log, so the log
  // never lags a version. The condition is `opts.publish`: upload, offer and
  // publish set it, preview does not, and a preview must not write to the log.
  // The append comes BEFORE the offer on purpose — a failed offer then still
  // leaves the version recorded, and the retry the failure names,
  // `s2s drafts append`, appends these same bytes without uploading them again.
  let draft: AppendedDraft | undefined;
  if (opts.publish) {
    draft = await appendDraft(
      ctx,
      { genesis: objectId, cid: kuboCid, ...(draftsModule ? { module: draftsModule } : {}) },
      {
        // The Safe was resolved above this run; a second read could only
        // disagree with the id the item carries.
        safeState: () => Promise.resolve(author),
        ...(deps.draftsSeam ? { seam: deps.draftsSeam } : {}),
      },
    );
    logAppendedDraft(ctx, draft);
    // The label is the note's own `label` and nothing else: a public short name
    // the author chose. It is written after the append, so a label failure can
    // never turn a landed version into a failed upload. A note without a label
    // gets no label, and `drafts list` shows its genesis instead; the heading is
    // the document's title, not its public name.
    await recordDraftLabel(
      ctx,
      draft,
      author.address,
      parsed.label ?? '',
      deps.draftsSeam,
      deps.labelDeps,
    );
  }

  // On-chain append only when asked (`offer`/`publish`). A bare `upload` makes
  // no offer — its one transaction is the drafts append.
  let txHash: string | undefined;
  if (opts.offer) {
    if (!service)
      throw new Error('internal: on-chain offer requested without a resolved publication');
    txHash = await service.makeOffer(objectId, contentItem.objectId, kuboCid);
    ctx.out.log(`✓ offered ${objectId.slice(0, 12)}… → ${subdomain} (tx ${txHash})`);
  }

  // The rest of the write-back, after the offer: the upload's own CID, the
  // modified time, and the encryption state this publish used.
  const modified = new Date().toISOString().slice(0, 19);
  const updates: Record<string, string | boolean> = {
    modified_date: modified,
    [CID_KEY]: kuboCid,
    // The state this publish actually used — sourced from the flag that drove
    // the encryptor, never a second read of the file. Written every time, so the
    // note always says what the last publish did and the author edits it to
    // change the next one. A boolean, not `"true"`/`"false"`: a quoted `"false"`
    // is truthy under `Boolean()` and would silently encrypt.
    [ENCRYPTED_KEY]: parsed.encryption,
  };
  // A note whose post type is absent, null, or only whitespace gets the
  // parser's default `post` written back, so the file names a usable type
  // instead of the unusable value; any explicit value, including a non-string,
  // is left alone.
  if (missingPostType(parsed.frontmatter)) {
    updates.post_type = parsed.postType;
  }
  frontmatterWritten =
    writeNoteFrontmatter(notePath, updates, [LEGACY_CID_KEY, LEGACY_ENCRYPTED_KEY]) ||
    frontmatterWritten;

  // Durability — real upload/publish only (never preview-only renders).
  if (opts.publish) {
    scheduleDurability(ctx, publication, contentItem, kuboCid, author.address);
  }

  let render: RenderOutcome | undefined;
  if (opts.render) {
    if (!service) throw new Error('internal: render requested without a resolved publication');
    // The render action's `authorSafeAddress` is the AUTHOR Safe (neutralpress
    // passes `user.safe`); passing the publication Safe makes the action check
    // `isOwner` on the wrong contract.
    render = await renderContent(
      ctx,
      service,
      publication,
      objectId,
      author.address,
      opts,
      // The renderer reads the publication's latest entry on a preview and this
      // upload on a publish, so the encryption state comes from the matching
      // source; `renderEncryption` is that branch. The note's frontmatter `cid`
      // is not the source: it records the last write, not the latest entry.
      await renderEncryption(ctx, service, objectId, notePath, parsed, opts.publish),
    );
  }

  return {
    objectId,
    title: parsed.title,
    kuboCid,
    publication,
    subdomain,
    module: service?.publicationModule,
    txHash,
    render,
    frontmatterWritten,
    draft,
  };
}

export interface OfferResult {
  /** Stable on-chain identity (frontmatter `genesis`, else `content_id`). */
  objectId: string;
  /** The CID anchored on-chain. */
  kuboCid: string;
  /** Publication ENS name (e.g. name.soul2soul.eth). */
  publication: string;
  subdomain: string;
  /** makeOffer transaction hash on L2. */
  txHash: string;
  /**
   * The version this offer recorded in the drafts log. Present on every offer:
   * the append runs before `makeOffer`, so an offer that lands cannot leave the
   * log a version behind.
   */
  draft: AppendedDraft;
}

/**
 * Write the manuscript's label after a version has landed.
 *
 * The append is already on chain, so nothing here may throw: an empty or
 * over-long title is not written, a V1 module is named once on stderr, and any
 * other failure is a warning while the append result stands. The title is the
 * note's own `title`; the contract trims and caps it at 128 bytes, and so does
 * this before it asks.
 */
async function recordDraftLabel(
  ctx: CliContext,
  draft: AppendedDraft,
  safe: Address,
  title: string,
  seam: DraftsSeam | undefined,
  overrides: Partial<SetDraftLabelDeps> = {},
): Promise<void> {
  const label = normaliseDraftLabel(title);
  // Nothing to say and nowhere to say it: the contract would refuse both, and
  // the append is the fact that matters.
  if (label === null) return;

  try {
    const result = await setDraftLabel(
      ctx,
      { module: draft.module, safe, genesis: draft.genesis, label },
      { ...(seam ? { seam } : {}), ...overrides },
    );
    if (result.state === 'skipped' && result.reason === 'v1') {
      ctx.out.warn(
        'the drafts module needs the V2 upgrade before labels are recorded; this version was appended without one',
      );
    } else if (result.state === 'written') {
      ctx.out.log(`✓ draft label recorded (${draft.module.slice(0, 8)}…, ${label})`);
    }
    // A `pending-safe` result cannot come from a landed append (the append
    // itself needs a sole-owner Safe to send), so it needs no branch here.
  } catch (err) {
    ctx.out.warn(
      `the version landed but its label was not written — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * The one line every append prints. The count is the log's own read-back, not
 * this version's index: a retry that appends twice is one version more, and
 * nothing here numbers versions.
 */
function logAppendedDraft(ctx: CliContext, draft: AppendedDraft): void {
  ctx.out.log(
    draft.versionCount === undefined
      ? `✓ draft appended (${draft.module.slice(0, 8)}…, the count could not be read back)`
      : `✓ draft appended (${draft.module.slice(0, 8)}…, ${String(draft.versionCount)} versions in the log)`,
  );
}

/**
 * On-chain offer for a CID that is already uploaded — the `offer --cid` path
 * (re-offer after a failed chain write, backfill an older revision). `offer`
 * without `--cid` goes through `authorWrite` instead: it uploads the note and
 * offers exactly those bytes. No re-upload, no render, no durability pins —
 * only a missing frontmatter slug is frozen before the append, as on the write
 * path. The drafts append is not skipped: offering a CID appends that version
 * to the log first, exactly as an upload would, so the log cannot lag the
 * offers it is supposed to record.
 */
export async function offerContent(
  ctx: CliContext,
  notePath: string,
  publication: string,
  kuboCidFlag: string | undefined,
  opts: { allowPlaintext?: boolean } = {},
  deps: AuthorWriteDeps = {},
): Promise<OfferResult> {
  const raw = readFileSync(notePath, 'utf8');
  const parsed = await parseMarkdownNote(raw, basename(notePath));
  // Same resolution as `authorWrite`: `encrypted` first, then the legacy
  // `encryption` spelling, so the offer guards ask about the flag the note says.
  parsed.encryption = resolveEncryption(parsed.frontmatter);

  const objectId = parsed.genesis ?? parsed.contentId;
  if (!objectId) {
    throw new UsageError(
      `cannot offer ${notePath}: no on-chain identity (frontmatter \`genesis\` or \`content_id\`). Run \`s2s author upload\` first.`,
    );
  }

  const kuboCid = resolveKuboCid(kuboCidFlag, parsed.frontmatter);
  if (!kuboCid) {
    throw new UsageError(
      `cannot offer ${notePath}: no content CID (no \`--cid\` given and no \`${CID_KEY}\` in the frontmatter). Run \`s2s author upload\` first, or pass --cid.`,
    );
  }

  // `offer` anchors an EXISTING CID, so the note's flag is not what gets
  // published — the stored item is. Both directions are checked, before any
  // chain call:
  //   - note says encrypted: the anchored item (`--cid` included) must itself
  //     declare `body.encryption: true` and carry a decryptable protocol-key
  //     body (`bodies.s2s` in the current layout);
  //   - note says plaintext: the previous revision of the same genesis must
  //     not have been encrypted (the same question `upload` asks, same guard —
  //     otherwise `offer --cid <plaintext>` re-opens the downgrade).
  await guardEncryptionDowngrade(ctx, parsed, notePath, opts);
  const contentItem = await fetchStoredItem(ctx.ipfs, kuboCid, notePath);
  if (parsed.encryption) {
    assertStoredItemEncrypted(contentItem, kuboCid, notePath);
  }
  if (contentItem.objectId === undefined || contentItem.objectId.trim() === '') {
    throw new UsageError(
      `refusing to offer ${notePath}: ${kuboCid} carries no objectId, so the version could not be recorded on chain`,
    );
  }

  // The write is sent by the author Safe: the module keys genesisAuthor and the
  // whitelist on it, and the plugin does the same (`user.safe`).
  const author = await authorSafeState(ctx);
  if (!author.deployed) {
    // Chain state, not a usage error, and for a given Safe the fix belongs to
    // its owners: `author init` refuses to deploy a Safe it did not derive.
    throw new CliError(
      `cannot offer ${notePath}: the author Safe ${author.address} is not deployed — ${
        author.safeSource === 'given'
          ? 'its owners have to deploy it on Base'
          : 'run `s2s author init` first'
      }`,
      1,
      'author_safe',
    );
  }
  warnOnAuthorMismatch(ctx, notePath, parsed.frontmatter.author, author.address);

  // Freeze the slug when the note has no non-empty string frontmatter slug, the
  // same rule as `authorWrite`: the slug this offer anchors must survive a later
  // title edit. An existing slug is the author's and is left alone, and an
  // empty derived slug (a punctuation-only title) writes nothing.
  const derivedSlug = nonEmptyString(parsed.slug);
  if (derivedSlug && !nonEmptyString(parsed.frontmatter['slug'])) {
    writeNoteFrontmatter(notePath, { slug: derivedSlug });
  }

  // The log's two requirements are settled here, and the append is sent, BEFORE
  // the offer's own simulation: an offer that lands with the log a version
  // behind is the exact state the append exists to prevent, and a missing module
  // must not be discovered from a transaction that has already gone out.
  const rpcUrl = ctx.rpcs.L2[0];
  if (!rpcUrl) {
    throw new UsageError('no L2 RPC endpoint configured — set S2S_RPC_L2 (or BASE_RPC_URL)');
  }
  let draftsModule: ResolvedDraftsModule;
  try {
    draftsModule = await resolveDraftsModule(
      { safe: author.address, rpcUrl, factory: draftsFactory(ctx.config) },
      deps.draftsSeam,
    );
  } catch (err) {
    throw new CliError(
      `refusing to offer: ${err instanceof Error ? err.message : String(err)}`,
      1,
      'drafts_module',
    );
  }
  // Genesis from the note (the identity the item is anchored under), the CID
  // exactly as given: `offer --cid` appends the version it is about to anchor.
  const draft = await appendDraft(
    ctx,
    { genesis: objectId, cid: kuboCid, module: draftsModule },
    {
      // The Safe was resolved above; a second read could only disagree with the
      // id the offer is sent by.
      safeState: () => Promise.resolve(author),
      ...(deps.draftsSeam ? { seam: deps.draftsSeam } : {}),
    },
  );
  logAppendedDraft(ctx, draft);
  await recordDraftLabel(
    ctx,
    draft,
    author.address,
    parsed.label ?? '',
    deps.draftsSeam,
    deps.labelDeps,
  );

  const service = await PublicationService.init(
    {
      l1: ctx.l1,
      l2: ctx.l2,
      l2Runner: ctx.l2Runner,
      ensRegistry: ctx.ensRegistry,
      ipfs: ctx.ipfs,
      author: { address: author.address, runner: await ctx.authorRunner() },
    },
    publication,
  );

  const txHash = await service.makeOffer(objectId, contentItem.objectId, kuboCid);
  ctx.out.log(`✓ offered ${objectId.slice(0, 12)}… → ${service.subdomain} (tx ${txHash})`);

  return {
    objectId,
    kuboCid,
    publication,
    subdomain: service.subdomain,
    txHash,
    draft,
  };
}

// ===========================================================================
// Encryption guards on existing content
// ===========================================================================

/**
 * Refuse to offer a CID whose stored item is plaintext when the note asks for
 * encryption. Also refuses an item that cannot be read or whose encrypted body
 * for the protocol key does not meet the read-path contract — offering either
 * would anchor something the render path cannot decrypt.
 */
function assertStoredItemEncrypted(
  stored: Awaited<ReturnType<typeof fetchStoredItem>>,
  kuboCid: string,
  notePath: string,
): void {
  if (!stored.encryption) {
    throw new UsageError(
      `refusing to offer ${notePath}: ${kuboCid} declares \`encryption: false\` but the note has \`encryption: true\`. Re-upload the note (\`s2s author upload\`) so the offered CID is encrypted.`,
    );
  }
  if (stored.s2sBody === undefined) {
    throw new UsageError(
      `refusing to offer ${notePath}: ${kuboCid} says \`encryption: true\` but has no string body`,
    );
  }
  if (!storedBodyIsDecryptable(stored.s2sBody)) {
    throw new UsageError(
      `refusing to offer ${notePath}: ${kuboCid} says \`encryption: true\` but its body is not JSON ciphertext (got non-JSON text or an unusable value), so the render path could not decrypt it. Re-upload the note.`,
    );
  }
}

/**
 * Refuse to republish or re-offer a genesis as plaintext when its previous
 * revision was encrypted.
 *
 * `parsed.encryption` only reflects the CURRENT frontmatter, so a dropped,
 * renamed or mistyped key would put a plaintext body where a ciphertext one
 * was. This guard is load-bearing precisely because the two revisions are NOT
 * distinguishable from the outside: `plaintextHash` is computed over the
 * canonical plaintext before `encryptFn` runs
 * (`shared/src/identity/sign-content.ts:53-73`), so both revisions share
 * `objectId` and `plaintextHash` — only the
 * body (and its `encryption` flag) differ. The previous item's flag is the only
 * trustworthy record; it is read from the CID the last upload recorded.
 *
 * Everything that prevents the check from happening FAILS CLOSED, and the
 * failure says which of the three situations it is: no recorded CID (least is
 * known — a note with an identity but no `cid` can hide an encrypted
 * revision), a CID that does not resolve (a stale/hand-edited `cid`), or a
 * gateway that is unreachable/slow. `fetchFromKubo` is an ordinary HTTPS call to
 * `ctx.config.ipfs.primary.url` (repo default `ipfs.transport-union.dev`) bounded by
 * the shared 60s `MFS_TIMEOUTS.cp` — that ceiling is on the now-blocking
 * default path, and it cannot be shortened from here because `fetchFromKubo`
 * takes no signal/options; a client-side race would only leak the pending
 * fetch. No retry is attempted. `--allow-plaintext` is the escape hatch for all
 * three (a confirmed downgrade, or a read the author cannot complete plus a
 * deliberate decision to proceed).
 *
 * The one silent path is a note with no identity at all (`genesis` or
 * `content_id`): there is no previous revision, so there is nothing to compare
 * against.
 */
async function guardEncryptionDowngrade(
  ctx: CliContext,
  parsed: ParsedNote,
  notePath: string,
  opts: { allowPlaintext?: boolean },
): Promise<void> {
  if (parsed.encryption || opts.allowPlaintext) return;

  // The identity is what makes "a previous revision" a meaningful idea. Legacy
  // notes carry `content_id` instead of `genesis`; both are keyed here so a
  // plaintext re-publish through either route is checked.
  const identity = parsed.genesis ?? parsed.contentId;
  if (typeof identity !== 'string' || identity.trim() === '') return;

  const previousCid = resolveKuboCid(undefined, parsed.frontmatter) ?? '';
  if (previousCid === '') {
    // Least is known in this state, so it is not a warning: a note with an
    // identity but no recorded CID can hide an encrypted previous revision, and
    // the warning channel is stderr, which the plugin never renders on a
    // success envelope.
    throw new UsageError(
      `refusing to publish ${notePath}: identity ${identity} has no recorded \`${CID_KEY}\`, so the previous revision cannot be checked for encryption and this note has \`encrypted: false\`. Re-add the CID, restore \`encrypted: true\`, or pass --allow-plaintext to publish a plaintext revision anyway.`,
    );
  }

  let stored: Awaited<ReturnType<typeof fetchStoredItem>>;
  try {
    stored = await fetchStoredItem(ctx.ipfs, previousCid, notePath);
  } catch (err) {
    // `fetchFromKubo` throws "Failed to fetch from IPFS: <status>" for a non-2xx
    // answer and the AbortSignal error for the (60s, shared MFS_TIMEOUTS.cp)
    // ceiling — different problems, different remedies.
    const detail = describePreviousReadFailure(err);
    throw new UsageError(
      `refusing to publish ${notePath}: could not read the previous revision ${previousCid} of identity ${identity} to check whether it is encrypted — ${detail.reason}. This note has \`encrypted: false\`, so publishing could replace a ciphertext body with plaintext. ${detail.remedy}`,
    );
  }
  if (stored.encryption) {
    throw new UsageError(
      `refusing to republish ${notePath}: the previous item ${previousCid} for identity ${identity} is encrypted, and this note has \`encrypted: false\` — that would publish the body in the clear. Restore \`encrypted: true\`, or pass --allow-plaintext if the downgrade is intentional.`,
    );
  }
}

/**
 * Split a failed previous-revision read into a cause and the remedy for it.
 *
 * The read is the now-blocking default path, so a stale CID (author error, fix
 * the note), a gateway fault and a timeout (environment, retry later or accept
 * the risk) must not be reported as the same thing.
 *
 * Limit of the classification: it can only use the HTTP status and the abort
 * signal, because `S2SIPFSMethods.fetchFromKubo` discards the response body
 * (`shared/src/ipfs/index.ts:337-342`). A Kubo 500 whose body says "block was
 * not found locally" is therefore reported as a gateway fault; surfacing it as
 * a stale CID needs that body, which is a `shared/` change.
 */
function describePreviousReadFailure(err: unknown): { reason: string; remedy: string } {
  const message = err instanceof Error ? err.message : String(err);

  const status = /Failed to fetch from IPFS:\s*(\d{3})\b/.exec(message)?.[1] ?? '';
  if (status.startsWith('4')) {
    return {
      reason: `the recorded \`${CID_KEY}\` does not resolve (${message})`,
      remedy: `Fix or remove the stale \`${CID_KEY}\` in the frontmatter, then re-run.`,
    };
  }
  if (/abort|timeout/i.test(message)) {
    return {
      reason: `the gateway read timed out (${message})`,
      remedy:
        'Re-run once the gateway is responsive, or pass --allow-plaintext if you accept a plaintext revision.',
    };
  }
  return {
    reason: `the gateway could not be reached (${message})`,
    remedy:
      'Re-run once the gateway is reachable, or pass --allow-plaintext if you accept a plaintext revision.',
  };
}

/**
 * Why the item named by the publication's latest entry could not be read.
 * The cid is the module's, not the note's frontmatter, so the message says so.
 */
function describeLatestReadFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const status = /Failed to fetch from IPFS:\s*(\d{3})\b/.exec(message)?.[1] ?? '';
  if (status.startsWith('4')) {
    return `the cid the publication records does not resolve (${message})`;
  }
  if (/abort|timeout/i.test(message)) {
    return `the gateway read timed out (${message})`;
  }
  return `the gateway could not be reached (${message})`;
}

// ===========================================================================
// Render pipeline
// ===========================================================================

/**
 * The encryption state of the version a preview will render.
 *
 * A preview makes no offer, so the renderer reads the publication's LATEST
 * entry for the genesis (`prep` calls `getLatest` and cats that cid), not the
 * bytes this run uploaded and not the frontmatter `cid`. The frontmatter only
 * matches when the last write was the last offer; a later write leaves it
 * stale. Taking the flag from the note would let a note marked plaintext over
 * a published ciphertext entry read as plaintext, skip the gate, and render a
 * revoked page. The entry's cid is fetched and parsed by `fetchStoredItem`; a
 * failed read is never a guess, it becomes the unreadable state.
 */
export async function publishedVersionEncryption(
  ctx: CliContext,
  service: PublicationService,
  genesis: string,
  notePath: string,
): Promise<Pick<RenderEncryption, 'published' | 'unreadable'>> {
  const module = service.publicationModule;
  if (!module) {
    return { unreadable: { kind: 'failed', reason: 'the publication module is not resolved' } };
  }

  let cid: string;
  try {
    const entry = await ctx.l2.readContract({
      address: module,
      abi: S2SPublicationModuleV0_1,
      functionName: 'getLatest',
      args: [toBytes32Id(genesis) as `0x${string}`],
    });
    cid = entry.cid;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      unreadable: {
        kind: 'failed',
        reason: `the publication's latest entry could not be read (${message})`,
      },
    };
  }
  if (!cid) {
    return { unreadable: { kind: 'absent' } };
  }

  try {
    const stored = await fetchStoredItem(ctx.ipfs, cid, notePath);
    return { published: { encrypted: stored.encryption } };
  } catch (err) {
    return { unreadable: { kind: 'failed', reason: describeLatestReadFailure(err) } };
  }
}

/**
 * The encryption state handed to the renderer: publish renders this upload, so
 * the local note's flag is the source; a preview renders the publication's
 * latest entry, so the module read is. This is the branch that chooses between
 * the two, and it is separate so the choice can be tested without a write.
 */
export async function renderEncryption(
  ctx: CliContext,
  service: PublicationService,
  genesis: string,
  notePath: string,
  note: ParsedNote,
  publish: boolean,
): Promise<RenderEncryption> {
  if (publish) return { noteEncrypted: note.encryption };
  return {
    noteEncrypted: note.encryption,
    ...(await publishedVersionEncryption(ctx, service, genesis, notePath)),
  };
}

/**
 * The render mode for this run, and the line to print when a preview has to
 * fall back to the cheap runner.
 *
 * The CLI chooses the runner and asks no gate: publish names its own mode, a
 * plaintext version never decrypts, an unreadable version cannot be guessed,
 * and a ciphertext version renders on Lit only when the pinned action runs
 * unsigned. The action's decrypt gate is the only admission, so a refusal
 * surfaces from the render result. This function makes no chain read.
 */
export function previewMode(
  encryption: RenderEncryption,
  publish: boolean,
  protocolInfo: S2SManifest,
): PreviewModeChoice {
  return choosePreviewMode({
    publish,
    noteEncrypted: encryption.noteEncrypted,
    published: encryption.published,
    unreadable: encryption.unreadable,
    unsignedRender: protocolInfo.capabilities?.unsignedRender === true,
  });
}

export async function renderContent(
  ctx: CliContext,
  service: PublicationService,
  publication: string,
  objectId: string,
  authorSafeAddress: Address,
  opts: AuthorWriteOptions,
  /** What is known about the encryption of the version the renderer will read. */
  encryption: RenderEncryption,
): Promise<RenderOutcome> {
  const authorSigner = ctx.safeAuthorSigner(authorSafeAddress);
  await authorSigner.assertCanSign();
  const signature = await authorSigner.signAuth();
  const litUsageKey = requireSetting(ctx.config.lit.usageKey, 'LIT_USAGE_KEY');

  // The actions this publication runs are the ones its own pin names, not the
  // protocol's current document: a release reaches a publication only when its
  // pin moves, so reading the current version here dispatches the previous
  // prep after a release and looks like a fix that did nothing.
  const protocolInfo = await manifestFor(ctx, service);

  const choice = previewMode(encryption, opts.publish, protocolInfo);
  if (choice.notice) ctx.out.warn(choice.notice);

  // The actions upload through the same gateway the CLI writes to: the session
  // bearer authenticates the call and the gateway injects the Kubo credential.
  // Without it the action falls back to the public data gateway and writes
  // anonymously, which the host that gates writes answers with 401. The pair
  // is `<gateway>/kubo` + `Bearer <token>`, the same one `GatewayIpfs` sends.
  const gateway = gatewaySessionForConfig(ctx.config);

  const res = await renderwithLitActions(
    choice.mode,
    ctx.lit,
    signature,
    litUsageKey,
    protocolInfo,
    null,
    authorSafeAddress,
    publication,
    [objectId],
    undefined,
    ctx.rpcs,
    gateway === undefined ? undefined : `${gateway.url}/kubo`,
    opts.remove !== undefined && opts.remove.length > 0 ? opts.remove : undefined,
    undefined,
    gateway === undefined ? undefined : `Bearer ${gateway.token}`,
    opts.revoke,
    'erc1271',
  );

  if (!res.success) {
    // Carry the update trace out: when the root-CID write is the step that died
    // (Lit's 50-requests-per-session cap, a dead RPC, a reverted batch), the
    // trace is the only evidence of where it stopped.
    throw new ActionError(
      `render failed: ${String(res.error ?? 'unknown render error')}`,
      (res.trace ?? []) as unknown[],
    );
  }
  const cid = res.cid;
  if (!cid) {
    throw new ActionError(
      'render reported success but produced no root CID',
      (res.trace ?? []) as unknown[],
    );
  }

  // `res.path` is already root-absolute (`/1-introduction/`, from the
  // template's `path: /{slug}/`) — join instead of concatenating, or every URL
  // prints with a doubled slash (`https://polyphony.soul2soul.eth//1-intro/`).
  const join = (root: string, path: string) =>
    `${root.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
  const previewUrl = join(`https://${toPreviewLabel(cid)}.preview.transport-union.dev`, res.path);
  const ipfsUrl = join(ipfsUri(cid), res.path);
  const prodUrl = opts.publish ? join(`https://${publication}`, res.path) : undefined;

  // Every CID this publish produced is backed up at Filebase, Pinata and
  // Filecoin — the root a reader resolves and the archive pointer it may
  // follow. Fire-and-forget, so a slow provider never delays the command; the
  // helper warns and returns instead of throwing into the caller.
  if (opts.publish) scheduleRenderDurability(ctx, service, res, authorSafeAddress);

  const trace = (res.trace ?? []) as unknown[];
  const rootTx = rootTxFromTrace(trace);
  if (opts.publish) {
    if (!rootTx) {
      ctx.out.warn(
        'update action reported success but its trace carries no root-CID write result — the on-chain contenthash may be stale',
      );
    } else if (!rootTx.success) {
      ctx.out.warn(
        `root-CID write failed (${rootTx.hash ? `tx ${rootTx.hash}` : 'no tx hash'}): ${rootTx.error ?? 'unknown error'}`,
      );
    } else {
      ctx.out.log(
        `✓ root cid written on-chain${rootTx.hash ? ` (tx ${rootTx.hash})` : ''}` +
          (rootTx.blockNumber != null ? ` block ${rootTx.blockNumber}` : ''),
      );
    }
  }

  return {
    cid,
    path: res.path,
    remove: (res.remove ?? []) as any,
    previewUrl,
    ipfsUrl,
    prodUrl,
    rootTx,
    trace,
  };
}

/** The render call a manuscript republish makes, exposed so tests reach no Lit. */
export interface RepublishSeams {
  render: typeof renderwithLitActions;
  /**
   * Post-render hook, called after the root-CID outcome is read. The
   * starter-home path uses it to require a successful root write before
   * `scheduleRenderDurability`; `publication publish` leaves it unset.
   */
  onRendered?: (
    ctx: CliContext,
    service: PublicationService,
    res: RenderDurabilityEnvelope,
    authorSafeAddress: Address,
    rootTx: RootTxOutcome | undefined,
  ) => void;
}

export const defaultRepublishSeams: RepublishSeams = { render: renderwithLitActions };

/**
 * Republish one or more manuscripts and the pages their ripples touch, from chain.
 *
 * This is the render the author flow makes after a note is offered, with each
 * agreement's genesis as a content id: prep resolves the bodies from chain and
 * IPFS (`fetchById`), so no local note is needed, and derives the page jobs from
 * the publication config plus the ripple jobs (index and listing pages) that the
 * same config names. Every id is passed in one render call, so prep, render and
 * the root update run once for the set. No note is uploaded and no offer is
 * made. Nothing is reset, so the rest of the tree is left as it stands.
 *
 * `authorSafeAddress` is the identity the action auth names, passed through to
 * the action as its gate identity. `s2s publish` names the agreement's author Safe;
 * `s2s publication publish` names the publication Safe, the same identity the
 * Safe App signs as, and asks the module `canPublish(publicationSafe)` — true
 * for the publication itself. When that Safe is owned by a contract Safe, the
 * signature nests through the author Safe, which lists the key. A page already at
 * its destination is a refresh and asks nothing.
 */
export async function republishManuscript(
  ctx: CliContext,
  service: PublicationService,
  publication: string,
  contentId: string | readonly string[],
  authorSafe: Address,
  seams: RepublishSeams = defaultRepublishSeams,
  nestedOwner?: Address,
): Promise<RepublishOutcome> {
  const contentIds = typeof contentId === 'string' ? [contentId] : [...contentId];
  const authorSigner = ctx.safeAuthorSigner(authorSafe, nestedOwner);
  await authorSigner.assertCanSign();
  const signature = await authorSigner.signAuth();
  const litUsageKey = requireSetting(ctx.config.lit.usageKey, 'LIT_USAGE_KEY');
  const protocolInfo = await manifestFor(ctx, service);
  const gateway = gatewaySessionForConfig(ctx.config);

  let res: Awaited<ReturnType<typeof renderwithLitActions>>;
  try {
    res = await seams.render(
      'publish',
      ctx.lit,
      signature,
      litUsageKey,
      protocolInfo,
      null,
      authorSafe,
      publication,
      contentIds,
      undefined,
      ctx.rpcs,
      gateway === undefined ? undefined : `${gateway.url}/kubo`,
      undefined,
      undefined,
      gateway === undefined ? undefined : `Bearer ${gateway.token}`,
      undefined,
      'erc1271',
    );
  } catch (error) {
    throw new CliError(`render failed: ${describeError(error)}`, 1, 'publish_failed');
  }

  if (!res.success) {
    throw new CliError(
      `render failed: ${String(res.error ?? 'unknown render error')}`,
      1,
      'publish_failed',
    );
  }
  const cid = res.cid;
  if (!cid) {
    throw new CliError('render reported success but produced no root CID', 1, 'publish_failed');
  }

  const trace = (res.trace ?? []) as unknown[];
  const rootTx = rootTxFromTrace(trace);
  if (!rootTx) {
    ctx.out.warn(
      'update action reported success but its trace carries no root-CID write result — the on-chain contenthash may be stale',
    );
  } else if (!rootTx.success) {
    ctx.out.warn(
      `root-CID write failed (${rootTx.hash ? `tx ${rootTx.hash}` : 'no tx hash'}): ${rootTx.error ?? 'unknown error'}`,
    );
  } else {
    ctx.out.log(
      `✓ root cid written on-chain${rootTx.hash ? ` (tx ${rootTx.hash})` : ''}` +
        (rootTx.blockNumber != null ? ` block ${rootTx.blockNumber}` : ''),
    );
  }

  seams.onRendered?.(ctx, service, res, authorSafe, rootTx);

  return { cid, rootTx, trace };
}

// ===========================================================================
// Durability
// ===========================================================================

/**
 * Post-render backup for the two CIDs a publish writes: `res.cid` (the site
 * root) and `res.maintainCache.data.cid` (the archive pointer). Fire-and-forget;
 * Filebase and Pinata always run, and the Filecoin CAR leg runs when a storage
 * key is configured. Never blocks or fails the command.
 */
export function scheduleRenderDurability(
  ctx: CliContext,
  service: PublicationService,
  res: RenderDurabilityEnvelope,
  authorSafeAddress: Address,
): void {
  if (typeof res.cid !== 'string' || res.cid === '') return;

  const filecoinConfigured = Boolean(
    ctx.config.filecoin?.sessionKeyFile || ctx.config.filecoin?.privateKey,
  );
  if (!filecoinConfigured) {
    ctx.out.warn(
      'Filecoin not configured — render CIDs backed up to Filebase/Pinata only',
    );
  }

  // One storage init for both CIDs: the archive and root uploads share a key
  // and a chain, and the second should not pay for a second session.
  let storagePromise: ReturnType<typeof createFilecoinStorage> | undefined;
  const openStorage = () => (storagePromise ??= createFilecoinStorage(ctx.config));

  backupRenderCids(ctx.ipfs, res, {
    ...(filecoinConfigured
      ? {
          filecoin: async (targetCid: string) => {
            const storage = await openStorage();
            if (!storage) throw new Error('Filecoin storage not initialised');
            const carBytes = await ctx.ipfs.dagExport(targetCid);
            // Publication Safe + author Safe, never the signing EOA. Both are
            // resolvable here: PublicationService is already initialised and
            // the author Safe is the render's own argument.
            const owners = [service.getMultiSig(), authorSafeAddress];
            const kind = targetCid === res.cid ? 'render-root' : 'render-archive';
            return storage.uploadTree(carBytes, owners, kind);
          },
        }
      : {}),
    onWarn: (message) => ctx.out.warn(`backup: ${message}`),
  });
}

/**
 * Fire-and-forget 4-way backup: Kubo (done in authorWrite) + Filebase + Pinata
 * remote pins + Filecoin hot-storage leg. Failures are surfaced as warnings on
 * stderr — never fatal to the append.
 */
function scheduleDurability(
  ctx: CliContext,
  publication: string,
  contentItem: unknown,
  kuboCid: string,
  /** The author Safe — the Filecoin piece's author attribution, not the EOA. */
  authorSafe: Address,
): void {
  void (async () => {
    try {
      // A Filecoin leg that cannot init is not a failure to report on every
      // publish: with neither a session key nor a signer key the leg would
      // start, throw 'not configured' and warn — three lines of noise about a
      // feature the operator has not enabled. Skip the leg entirely instead;
      // `backupToProviders` then reports 'skipped'.
      const filecoinConfigured = Boolean(
        ctx.config.filecoin.sessionKeyFile || ctx.config.filecoin.privateKey,
      );
      const result = await ctx.ipfs.backupToProviders(kuboCid, {
        providers: ['filebase', 'pinata'],
        ...(filecoinConfigured
          ? {
              filecoin: (_cid: string) =>
                runFilecoinLeg(
                  'article',
                  async () => {
                    const storage = await createFilecoinStorage(ctx.config);
                    if (!storage) {
                      throw new Error('Filecoin storage not initialised');
                    }
                    // The Filecoin CAR is keyed by the publication's Safe, so this is
                    // the one durability leg that needs on-chain resolution. Resolve
                    // it here (not up front) so an upload to a publication that does
                    // not exist yet still completes its pins.
                    const service = await PublicationService.init(
                      {
                        l1: ctx.l1,
                        l2: ctx.l2,
                        l2Runner: ctx.l2Runner,
                        ensRegistry: ctx.ensRegistry,
                        ipfs: ctx.ipfs,
                      },
                      publication,
                    );
                    return storage.uploadJson(
                      contentItem,
                      // Both identities, and both Safes: the piece is attributed to the
                      // publication and to the author — never to the signing EOA.
                      [service.getMultiSig(), authorSafe],
                      'article',
                    );
                  },
                  {
                    onFailure: (message) => {
                      ctx.out.warn(`Filecoin backup failed: ${message}`);
                    },
                  },
                ),
            }
          : {}),
        onFilecoinMismatch: (rootCid) => {
          ctx.out.warn(
            `Filecoin CID mismatch: kubo ${kuboCid.slice(0, 12)}… ≠ filecoin ${rootCid.slice(0, 12)}…`,
          );
        },
      });
      if (!result.filebase && !result.pinata && result.filecoin !== 'ok') {
        ctx.out.warn('no backup provider confirmed the content');
      }
    } catch (err) {
      ctx.out.warn(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();
}

// ===========================================================================
// Revoke
// ===========================================================================

export interface RevokeResult {
  /** On-chain genesis of the revoked content. */
  objectId: string;
  /** Publication ENS name (e.g. name.soul2soul.eth). */
  publication: string;
  subdomain: string;
  /** retract transaction hash on L2; absent when the genesis was already ended. */
  txHash: string | undefined;
  /** The page paths the remove entry was given (prep-derived). */
  removePaths: string[];
  /** Result of the remove-plumbing re-render. */
  render: RenderOutcome | undefined;
}

/**
 * Revoke a publication's content on-chain FIRST, then re-render the removed path
 * so the production site stops resolving it.
 *
 * `retract` is terminal: for the genesis author it sets the ended flag and
 * tombstones the latest version, which drops the agreement or withdraws the bare
 * offer. Nothing re-opens it — a later `makeOffer` (or `admit`) on the same
 * genesis reverts `Ended()`. So this ends the note id: republishing it means a
 * new note, a new genesis. Revoking is stated as such in the log line.
 */
/**
 * The revoke targets for a bundle: the folder page first, then one page per
 * member. The bundle's id is its genesis; a member's is the genesis plus the
 * member key. Slug, locale and post type travel with each target because a
 * retracted body no longer carries them.
 */
export function revokeTargetsFor(
  genesis: string,
  parsed: Pick<ParsedNote, 'slug' | 'locale' | 'postType'>,
  collection?: S2SCollectionDocument,
): { id: string; slug?: string; locale?: string; postType?: string }[] {
  return [
    {
      id: genesis,
      slug: parsed.slug,
      locale: parsed.locale,
      postType: parsed.postType,
    },
    ...(collection?.items ?? []).map((item) => ({
      id: collectionMemberId(genesis, item.key),
      slug: item.slug,
      locale: item.locale,
      postType: item.postType,
    })),
  ];
}

export async function revokeContent(
  ctx: CliContext,
  notePath: string,
  publication: string,
): Promise<RevokeResult> {
  const raw = readFileSync(notePath, 'utf8');
  const parsed = await parseMarkdownNote(raw, basename(notePath));
  const genesis = parsed.genesis;
  if (!genesis) {
    throw new Error(`note ${notePath} has no genesis — nothing to revoke on-chain`);
  }

  // A collection bundle removes its index and every member page in one
  // re-render. The post-retract body cannot name them, so the folder is read
  // first: a folder missing a member would leave that page live, which is
  // worse than refusing. Never retract and then remove only the index.
  let collection: S2SCollectionDocument | undefined;
  if (basename(notePath) === COLLECTION_MANIFEST_FILENAME) {
    try {
      collection = await loadCollectionDocument(notePath, parsed);
    } catch (err) {
      throw new UsageError(
        `refusing to revoke ${notePath}: ${err instanceof Error ? err.message : String(err)} — the folder must be intact to name every member page`,
      );
    }
  }

  // Every path this command will remove is named BEFORE the terminal retract:
  // the bundle page plus one per member. A folder that cannot be read has
  // already refused above, before any chain write. Building this after the
  // retract could only fail on a note id that is already ended.
  const revokeTargets = revokeTargetsFor(genesis, parsed, collection);

  // `retract` is authorized as the genesis author, i.e. the author Safe.
  const author = await authorSafeState(ctx);
  warnOnAuthorMismatch(ctx, notePath, parsed.frontmatter.author, author.address);

  const service = await PublicationService.init(
    {
      l1: ctx.l1,
      l2: ctx.l2,
      l2Runner: ctx.l2Runner,
      ensRegistry: ctx.ensRegistry,
      ipfs: ctx.ipfs,
      author: { address: author.address, runner: await ctx.authorRunner() },
    },
    publication,
  );
  const authorSafeAddress = author.address;

  // 1. Retract first. Terminal: it ends the genesis as well as withdrawing the
  // version, so say so here rather than letting publish revert `Ended()` later.
  // A genesis already out of both sets was retracted by an earlier run whose
  // site removal did not land. `retract` again would revert "not an agreement
  // or offer" and stop the command before the removal it exists to finish, so
  // that half runs on its own.
  let txHash: string | undefined;
  if (await service.isSpent(genesis)) {
    ctx.out.warn(
      `genesis ${genesis.slice(0, 12)}… is already ended on-chain — skipping retract, removing the page`,
    );
  } else {
    txHash = await service.retract(genesis);
    ctx.out.log(`✓ retracted ${genesis.slice(0, 12)}… (tx ${txHash})`);
    ctx.out.warn(
      `genesis ${genesis.slice(0, 12)}… is now ENDED: this note id cannot be published again — a re-publish must be a new note (new genesis)`,
    );
  }

  // 2. Remove-plumbing re-render so the published site stops resolving it.
  // The path is not the caller's to derive: prep resolves the page this id
  // occupies with the renderer's own createPath and removes exactly that.
  const render = await renderContent(
    ctx,
    service,
    publication,
    genesis,
    authorSafeAddress,
    {
      render: true,
      publish: true,
      offer: false,
      revoke: revokeTargets,
    },
    { noteEncrypted: parsed.encryption },
  );

  // The update action decides the removal after the fact: it skips the path
  // when the page's genesis still reads as in force, and it reports the rm
  // failure only in its trace. Both leave the page live while the tree write
  // succeeds, so say it here rather than let a clean summary imply removal.
  const removalRefusal = (render?.trace ?? []).find(
    (line) =>
      typeof line === 'string' &&
      (line.startsWith('skip remove') || line.startsWith('✗ rm failed')),
  );
  if (removalRefusal) {
    ctx.out.warn(`the page was NOT removed: ${removalRefusal}`);
  } else if ((render?.remove ?? []).length === 0) {
    // The removal path is prepared by the action, not here. Two things look the
    // same from this side and mean different things: a prep deployed before it
    // accepted revoke targets says nothing at all, and a prep that read the
    // target but could not derive a page says why.
    const answered = (render?.trace ?? []).find(
      (line) => typeof line === 'string' && line.startsWith('revoke'),
    );
    ctx.out.warn(
      answered
        ? `no removal was prepared: ${answered}`
        : 'no removal was prepared: the deployed prep action does not accept a revoke target — add and release the rebuilt action, then re-run',
    );
  }

  return {
    objectId: genesis,
    publication,
    subdomain: service.subdomain,
    txHash,
    removePaths: (render?.remove ?? []).map((entry) => entry.path),
    render,
  };
}

// ===========================================================================
// Internal helper
// ===========================================================================

/**
 * The frontmatter `author:` is the author Safe's bare address; a note pinned
 * before the change records a value only `authorAddress` reads as an address,
 * so the comparison goes through it. A note whose recorded author is a
 * different address can still be *uploaded*, but the module will only accept
 * the write from its `genesisAuthor`, so say so up front rather than let
 * `OnlySafe()` explain it after a failed send.
 */
function warnOnAuthorMismatch(
  ctx: CliContext,
  notePath: string,
  declaredAuthor: unknown,
  authorSafe: Address,
): void {
  if (typeof declaredAuthor !== 'string') return;
  const declared = authorAddress(declaredAuthor);
  if (!/^0x[0-9a-fA-F]{40}$/.test(declared)) return;
  if (declared === authorSafe.toLowerCase()) return;
  ctx.out.warn(
    `note ${notePath} records author ${declared}, but this machine's author Safe is ${authorSafe} — the module only accepts writes from the genesis author`,
  );
}

function writeNoteFrontmatter(
  notePath: string,
  updates: Record<string, string | boolean>,
  remove: readonly string[] = [],
): boolean {
  const raw = readFileSync(notePath, 'utf8');
  const next = upsertFrontmatter(raw, updates, remove);
  if (next === raw) return false;
  writeFileSync(notePath, next, 'utf8');
  return true;
}

/** A trimmed, non-empty string from raw frontmatter; anything else is absent. */
function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * True when the raw `post_type` is unusable: the key is absent, the value is
 * `null`, or the value is a string that is only whitespace. Any other value,
 * including a non-string, is an explicit type and is left alone.
 */
function missingPostType(frontmatter: Record<string, unknown>): boolean {
  if (!('post_type' in frontmatter)) return true;
  const value = frontmatter['post_type'];
  return value === null || (typeof value === 'string' && value.trim() === '');
}
