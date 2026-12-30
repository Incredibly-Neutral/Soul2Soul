/// <reference path="../action_globals.ts" />

import {
  ActionResult,
  SingleInput,
  SingleData,
  DataAvailabilityEntry,
} from '@s2s/soul2soul-shared/lit-actions';
import { decryptRaw } from '../libs/decrypt';
import { getDomainOwnerAndModules } from '../libs/ens.factory';
import { uploadFile, decodeArchiveCid } from '../libs/ipfs.factory';
import { createAuthorTreeLoader } from '../libs/author-tree';
import { getManifest } from '../libs/protocol.factory';
import { RECORDS_CHAIN, RECORDS_ADDRESS } from '../libs/records';
import { evmChainId, evmRead, enableReadCache } from '../libs/evm';
import {
  fetchById,
  getLatestEntry,
  getVersion,
  readItemByEntry,
  toBody,
  verifyDecryptedBody,
} from '../libs/module.factory';
import { createPath } from '../libs/paths';

import { getConfig, getTaskConfig } from './config.ctrl';
import { expandCollection, isCollectionContainer } from '@s2s/soul2soul-shared/lit-actions';
import {
  filterCollection,
  initTemplateData,
  fetchCollections,
  mergeDecrypted,
  pathsForCollections,
  shouldWriteBackCache,
  sortCollection,
} from './data.ctrlr';
import { addAndSignMetadata, type S2SContentInfoWithDates } from './metadata';
import { renderHTML } from '../renderer/html.ctrlr';

import {
  authDigest,
  bindVerifyProof,
  canPublish,
  canPublicationAuthor,
  canPreview,
  isOffered,
  hasPublicationRecord,
  isCallerAuthor,
} from '../libs/gates';
import { requireFields, setRpcAuth } from '../libs/helpers';
import { INIT_ID, buildInitTemplateData, isInitId } from '../libs/init';
import { toBytes32Id } from '@s2s/soul2soul-shared/lit-actions';

/**
 * On-chain revoke check: is `jobId`'s genesis currently out of force?
 *
 * A publish run asks only `hasAgreement`: the published tree is built from the
 * agreements in force, so agreement false is a revoke. A preview run asks the
 * module's own `canRead(genesis, safe)` instead: it answers true only while an
 * agreement or an offer holds the genesis, so offer false alone is not a
 * revoke. That one call is the whole answer, evaluated at one block — reading
 * `hasAgreement` and `hasOffer` as two calls could see a deal that moves from
 * offer to agreement between them as false for both, and drop a page the gate
 * admitted. `safe()` is fixed for the module's lifetime, so reading it first
 * opens no window.
 *
 * Conservative by design (reviewer C/G): revoked is answered ONLY on
 * definitive `false` answers — a genuine on-chain revoke. On any RPC failure it
 * returns false (treat as still active) so a transport error can never turn a
 * live page into a revoked-and-removed one; the orchestrator's
 * runRenderActionWithRetry handles transient RPC failures. Mirrors the
 * established evmRead pattern in libs/gates.ts (canRead).
 */
export async function isRevokedByAgreementState(
  jobId: string,
  publicationModule: string,
  rpcs?: string[],
  preview = false,
): Promise<boolean> {
  const genesis = toBytes32Id(jobId);
  const hasAgreement = () =>
    evmRead(
      'L2',
      publicationModule,
      ['function hasAgreement(bytes32 genesis) view returns (bool)'],
      'hasAgreement',
      [genesis],
      rpcs,
    );

  if (!preview) {
    let agreementActive = true;
    try {
      agreementActive = await hasAgreement();
    } catch (e) {
      console.log(
        `hasAgreement read failed for ${jobId.slice(0, 12)}… — not treating as revoked: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    return !agreementActive;
  }

  // Preview: an open offer is live too, and the module's canRead is the one
  // answer that covers both. It reads the genesis's deal state and compares the
  // reader to `safe` in a single execution, so it cannot observe a deal
  // mid-transition. `safe()` never changes for a deployed module, so the read
  // before it is not part of the race. A failure on either read keeps the page
  // live rather than revoke it.
  try {
    const safe = await evmRead(
      'L2',
      publicationModule,
      ['function safe() view returns (address)'],
      'safe',
      [],
      rpcs,
    );
    const readable = await evmRead(
      'L2',
      publicationModule,
      ['function canRead(bytes32 genesis, address reader) view returns (bool)'],
      'canRead',
      [genesis, safe],
      rpcs,
    );
    return readable === false;
  } catch (e) {
    console.log(
      `safe/canRead read failed for ${jobId.slice(0, 12)}… — not treating as revoked: ${e instanceof Error ? e.message : String(e)}`,
    );
    return false;
  }
}

// ENS records contract ABI (getText only) — local mirror of update/main.ts;
// no shared ABI import. Used to READ the per-publication content archive
// pointer (`content_cache_<publication>` text record on the publication node).
// The render only reads; the dedicated maintain-cache action owns the pointer
// write (setText), so setText is intentionally not included here.
const RECORDS_CONTRACT_ABI = ['function getText(bytes32 node, string key) view returns (string)'];

// Why a publication with an unresolved module is refused. One sentence, because
// the two outcomes are one refusal to the caller: the factory answered and named
// nothing with code at it, or it did not answer at all (older builds have no
// `moduleAddress`). A failed read is not classified here — see
// libs/ens.factory.ts and GAP-15 — so the RPC cause is appended, not interpreted.
const MODULES_UNRESOLVED =
  'publication modules unresolved: the factory named no module with code at it, or did not answer moduleAddress at all, as an older factory cannot, so a publication from an earlier factory is refused';


/**
 * Warn-once latch for decrypted plaintexts that can only be called a DOUBT.
 *
 * `verifyDecryptedBody` returns a verdict, not a boolean:
 *   'verified'    — the raw bytes hash to the item's plaintextHash;
 *   'mismatch'    — they do not (tampering: the item is dropped below);
 *   'weak'        — the expected digest is not a keccak hex, so it cannot be
 *                   checked with keccak (a third-party hash algorithm — the same
 *                   carve-out as inspectItemIntegrity's 'hash-malformed');
 *   'uncheckable' — there is nothing to check against (legacy item).
 * The last two are served, and this latch keeps the log to one line per verdict
 * per invocation, matching data.ctrlr's warnedNonRawPlaintext.
 */
const warnedUnverifiedDecrypted = new Set<string>();
const warnUnverifiedDecrypted = (verdict: string, genesis: string): void => {
  if (warnedUnverifiedDecrypted.has(verdict)) return;
  warnedUnverifiedDecrypted.add(verdict);
  console.log(
    `item integrity: rendering decrypted item ${genesis} unverified (${verdict} plaintext, not a mismatch)`,
  );
};


async function main(
  input: SingleInput,
): Promise<ActionResult<SingleData & { remove?: { path: string; replacedBy?: string }[] }>> {
  // One invocation, one budget. Identical reads share one request for the rest
  // of this run: the author Safe's modules and the signer's ownership are the
  // same answer for every item a collection judges (see libs/evm.ts).
  enableReadCache();
  let html: string | undefined = undefined;
  let remove: { path: string; replacedBy?: string }[] | undefined;
  let t0 = Date.now();
  console.log(`new render @ ${new Date()}`);
  let trace: any[] = [];
  let errors: string[] = [];
  // Structured availability report: every data-fetch failure classified by kind.
  let availability: DataAvailabilityEntry[] = [];
  // Cache-drift signal surfaced in the success envelope: set true when the
  // write-back would fire (shouldFire). The orchestrator uses this to launch
  // the dedicated maintain-cache action in its own fresh session.
  let maintainCachePending = false;

  try {
    requireFields(input, ['job', 'signature', 'authorSafeAddress', 'publication', 'endpoints']);
    const {
      job,
      signature,
      authorSafeAddress,
      configCid,
      publication,
      preview,
      unsigned,
      endpoints,
      maintainCache,
      renderedContentIds,
    } = input;
    const gateway = endpoints.ipfsGateway;
    const rpcs = endpoints.rpcs;
    // Auth for Kubo RPC on the data gateway (token-gated writes; sent on reads too).
    setRpcAuth(endpoints.ipfsGatewayAuth);
    const treeLoader = createAuthorTreeLoader(publication, gateway, rpcs?.L2);

    // The caller proves the identity it names: `authorSafeAddress`, signed in
    // the scheme the caller declares. The chain id is the SafeMessage domain a
    // Safe's ERC-1271 answer is bound to; the verifier reads it from the RPC, so
    // a proof cannot invent a chain to replay on.
    const chainId = await evmChainId(rpcs?.L2);
    const proof = {
      signer: authorSafeAddress,
      signature,
      scheme: input.signatureScheme ?? ('eoa' as const),
      chainId,
    };
    const digest = authDigest();
    const verifyProof = bindVerifyProof(rpcs?.L2, chainId);
    const auth = { proof, digest, verifyProof };

    const protocolInfo = await getManifest(rpcs);
    if (!protocolInfo) throw 'Failed to fetch protocol info';

    // The init homepage has no manuscript behind it: its id is the literal
    // `init` (or absent defensively), never a content genesis.
    const initJob = isInitId(job.sourceId ?? job.id);

    // Per-publication content archive pointer (ENS text record). Mirrors
    // update/main.ts's namehash + getText read for contenthash_wrapped. Only
    // read when the template actually has collections (fetchCollections only
    // uses the archive then) — no collections ⇒ no pointer eth_call.
    let archiveCid = '';
    if (!initJob && (job.templateConfig.collections || []).length > 0) {
      const node = ethers.utils.namehash(publication);
      try {
        archiveCid = await evmRead(
          RECORDS_CHAIN,
          RECORDS_ADDRESS,
          RECORDS_CONTRACT_ABI,
          'getText',
          [node, `content_cache_${publication}`],
          rpcs?.L1,
        );
        // The pointer is an EIP-1577 ipfs-ns contenthash envelope (0xe3 0x01 +
        // CID bytes, written by toHexString in the maintain-cache/update write
        // path). Convert it BACK to a raw CID for fetchCollections' catFile —
        // passing the raw envelope straight to /api/v0/cat?arg=0xe3... 500s and
        // blows the session HTTP cap; decodeArchiveCid swallows decode failures
        // (records that aren't an ipfs-ns contenthash) into '' → no-archive.
        archiveCid = decodeArchiveCid(archiveCid);
      } catch (e) {
        // Cache pointer is non-authoritative (RFC trust model: the cache is a
        // performance optimization, getAgreements is the correctness oracle). A failed
        // pointer read must never fail the render — degrade to the no-archive
        // (N-cat) path, which fetchCollections handles when archiveCid is ''.
        console.log(
          `archive pointer read failed, falling back to no-archive: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    trace.push({
      cache: 'pointer',
      publication,
      archiveCid: archiveCid || '(empty)',
      collections: (job.templateConfig.collections || []).length,
      maintainCache,
    });

    let modules: Awaited<ReturnType<typeof getDomainOwnerAndModules>>;
    try {
      modules = await getDomainOwnerAndModules(publication, rpcs, protocolInfo.moduleFactory);
    } catch (error) {
      throw `${MODULES_UNRESOLVED}: ${error instanceof Error ? error.message : String(error)}`;
    }
    const { multisig, configModule, publicationModule } = modules;

    if (multisig == null || configModule == null || publicationModule == null)
      throw MODULES_UNRESOLVED;

    // The synthetic member id (`bundle:key`) is not an on-chain id. Anything
    // that must resolve on chain — the fetched bundle, the provenance genesis
    // and the metadata signature — uses the signed bundle genesis. job.id stays
    // the job's identity; job.path stays the member path.
    const rawSignerId = job.sourceId ?? job.id;
    const signerId = initJob ? INIT_ID : rawSignerId;
    if (initJob) job.id = INIT_ID;
    // The admission judges what the caller asked to render, not the destination
    // body. sequence.ts sends the caller's contentIds as renderedContentIds on
    // every job call, so a ripple/collection destination is admitted on the
    // requested manuscript, not on its own home genesis.
    const admissionId = initJob ? INIT_ID : ((renderedContentIds ?? [])[0] ?? signerId);

    // GATES-4: one caller check governs the whole render. A publish asks
    // canPublish, which admits the author Safe and the publication's holders
    // and delegates. A revoked genesis retracts first, so canPublish is false
    // for its author once the publication has unlisted them; GATES-4 / AUTHOR-3
    // still serve the author the publication recorded, so
    // canPublicationAuthor admits the caller when the publication's authorOf
    // names them and their proof verifies. The init homepage has no manuscript
    // of its own: if canPublish refuses, it is admitted only when the first
    // rendered id has a publication-recorded author who proves the caller.
    //
    // A preview asks isOffered first. An offered genesis (open offer or
    // agreement) goes to canPreview, which judges the caller. When it is not
    // offered, the publication's genesis record separates a draft it never saw
    // from an offer that has ended: a recorded id is refused before fetch; an
    // unrecorded one is a draft, and isCallerAuthor decides it: the caller's
    // own drafts log must record the genesis as theirs, and the proof must be
    // the author's. That is the case where an author previews a manuscript
    // before offering it.
    //
    // The individual collection items are not caller-gated again: their decrypt
    // admits an agreed genesis for everyone (GATES-3), and a preview item under
    // an open offer additionally needs the caller's own preview right
    // (GATES-2).
    let admitted: boolean;
    if (initJob) {
      // The homepage is gated as a publication add only; it has no genesis to
      // offer, draft, or revoke. If canPublish refuses, it can still be rebuilt
      // as a revoke refresh for the publication's recorded author of the first
      // rendered id; a bare init request has no such id and is refused.
      admitted = await canPublish(
        authorSafeAddress,
        publicationModule,
        proof,
        digest,
        verifyProof,
        rpcs?.L2,
      );
      if (!admitted) {
        const renderedId = (renderedContentIds ?? []).at(0);
        admitted =
          renderedId !== undefined &&
          (await canPublicationAuthor(
            renderedId,
            publicationModule,
            proof,
            digest,
            verifyProof,
            rpcs?.L2,
          ));
      }
    } else if (preview) {
      const admissionGenesis = toBytes32Id(admissionId);
      const offered = await isOffered(admissionGenesis, publicationModule, rpcs?.L2);
      if (offered) {
        admitted = await canPreview(
          admissionId,
          publicationModule,
          proof,
          digest,
          verifyProof,
          rpcs?.L2,
        );
      } else {
        const recorded = await hasPublicationRecord(
          admissionGenesis,
          publicationModule,
          rpcs?.L2,
        );
        admitted =
          !recorded &&
          (await isCallerAuthor(
            admissionId,
            authorSafeAddress,
            proof,
            digest,
            verifyProof,
            rpcs?.L2,
          ));
      }
    } else {
      admitted = await canPublish(
        authorSafeAddress,
        publicationModule,
        proof,
        digest,
        verifyProof,
        rpcs?.L2,
      );
      if (!admitted) {
        admitted = await canPublicationAuthor(
          admissionId,
          publicationModule,
          proof,
          digest,
          verifyProof,
          rpcs?.L2,
        );
      }
    }
    if (!admitted) throw 'render refused: signer may neither publish nor preview this content';

    let body: any | undefined | null;
    if (!initJob) {
      body = await fetchById(signerId, publicationModule, rpcs?.L2, gateway);
      if (body == undefined || body == null || body.id == undefined) throw 'Post content not found';
      trace.push(body);
    }

    let config: any;
    try {
      config = await getConfig(configCid, configModule, rpcs?.L2, gateway);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      availability.push({
        kind: 'config',
        cid: configCid,
        reason: `config fetch/parse failed: ${reason || 'unknown error'}`,
        fatal: true,
      });
      throw `config fetch failed: ${reason || 'unknown error'}`;
    }
    trace.push(config);

    let t1 = Date.now();
    trace.push(`got body & config: ${((t1 - t0) / 1000).toFixed(3)} seconds`);

    let templateData: any;
    if (initJob) {
      body = buildInitTemplateData(protocolInfo, job.templateConfig, publication);
      templateData = body;
    } else {
      templateData = await initTemplateData(
        protocolInfo,
        authorSafeAddress,
        auth,
        job.templateConfig,
        body,
        publicationModule,
        rpcs?.L2,
        config.localePaths,
        { preview, collectionKey: job.collectionKey },
      );
    }
    trace.push(templateData);

    // Revoke detection via on-chain agreement state: the decrypt-path
    // `revoked` flag only covers decrypt failures, not a takedown on chain —
    // the author's terminal `retract` or the publication's `reject`.
    // Check hasAgreement (publish) or the module's canRead (preview) so a
    // revoked plaintext item also renders
    // as revoked (empty html + preserved path for the orchestrator's
    // remove entry). The path is kept so the orchestrator can derive the
    // remove entry from the revoked job itself (no separate caller-supplied
    // remove entry required).
    //
    // Guard (reviewer C/G): hasAgreement=false (or canRead=false in a preview)
    // must only mark GENUINELY-revoked items as revoked, never a live page that
    // merely isn't under an agreement or a transient RPC failure. Three
    // conservative guards:
    //   a. RENDERED-CONTENT SCOPE: the check runs ONLY for the id(s) the
    //      caller rendered (input.renderedContentIds, threaded through by the
    //      orchestrator from its contentIds). A cascade/ripple destination
    //      (e.g. home) is re-rendered as a consequence of the render and is
    //      NEVER agreement-checked — a destination pinned via query.genesis
    //      may never have been under an agreement, so an agreement false there would falsely
    //      revoke-and-remove a live page (publish-path regression, acceptance
    //      4; breaks 1(b) in production). A revoke is always about the id the
    //      caller rendered, never a destination.
    //   b. Only run the check when the item has a known path — a genuinely
    //      revoked item was previously rendered, so it has a path to remove.
    //      A pathless job (never rendered, nothing to remove) is never
    //      misclassified as revoked.
    //   c. isRevokedByAgreementState wraps the evmRead calls defensively: on RPC
    //      failure it defaults to NOT revoked (treat as still active). A transport
    //      failure must never turn a live page into a revoked-and-removed one;
    //      the orchestrator's runRenderActionWithRetry handles transient RPC
    //      failures.
    const renderedIds: string[] = renderedContentIds ?? [];
    if (!initJob && renderedIds.includes(signerId) && !templateData.revoked && templateData.path) {
      if (await isRevokedByAgreementState(signerId, publicationModule, rpcs?.L2, preview)) {
        console.log(
          `${preview ? 'canRead' : 'hasAgreement'} false for ${signerId.slice(0, 12)}… — treating as revoked`,
        );
        templateData.revoked = true;
      }
    }

    if (!templateData.revoked) {
      job.revoked = false;

      // Slug-change detection lives in the render, not in prep: prep cannot
      // decrypt an encrypted old version, and the render already holds the PKP
      // and the caller's gate. Only the rendered content job reports its own
      // moved page; ripple and collection member jobs do not duplicate it.
      if (!initJob && renderedIds.includes(job.id) && job.id === signerId) {
        const currentSlug =
          (body.slug as string | undefined) || (templateData.slug as string | undefined);
        if (currentSlug) {
          try {
            const version = await getVersion(signerId, publicationModule, rpcs?.L2);
            if (version?.cid) {
              const latestEntry = await getLatestEntry(
                signerId,
                publicationModule,
                rpcs?.L2,
              );
              const oldEntry = {
                genesis: signerId,
                author: latestEntry.author,
                cid: version.cid,
                timestamp: version.timestamp,
              };
              const read = await readItemByEntry(oldEntry, gateway);
              if (!read.ok) {
                trace.push(
                  `slug change skipped for ${signerId.slice(0, 12)}…: old version ${read.kind}: ${read.reason}`,
                );
              } else {
                let oldBody: any = toBody(oldEntry, read.item);
                if (oldBody?.encryption) {
                  const decrypted = await decryptRaw(
                    protocolInfo.pkp,
                    oldBody,
                    authorSafeAddress,
                    publicationModule,
                    auth,
                    rpcs?.L2,
                    { preview },
                  );
                  if (!decrypted) {
                    trace.push(
                      `slug change skipped for ${signerId.slice(0, 12)}…: old version did not decrypt`,
                    );
                    oldBody = null;
                  } else {
                    const verdict = verifyDecryptedBody(read.item, decrypted.raw);
                    if (verdict === 'mismatch') {
                      trace.push(
                        `slug change skipped for ${signerId.slice(0, 12)}…: old plaintext hash mismatch`,
                      );
                      oldBody = null;
                    } else {
                      oldBody = mergeDecrypted(oldBody, decrypted.parsed);
                    }
                  }
                }
                if (oldBody?.slug && oldBody.slug !== currentSlug) {
                  const { templateConfig: oldTemplateConfig } = getTaskConfig(config, oldBody);
                  const oldPath = oldTemplateConfig
                    ? createPath(oldBody, oldTemplateConfig, config.localePaths)
                    : undefined;
                  if (
                    oldPath &&
                    oldPath !== '/' &&
                    !oldPath.includes('{') &&
                    oldPath !== templateData.path
                  ) {
                    remove = [{ path: oldPath, replacedBy: signerId }];
                    trace.push(
                      `slug change: ${oldBody.slug} → ${currentSlug} (${signerId.slice(0, 12)}…)`,
                    );
                  }
                }
              }
            }
          } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            console.log(
              `slug change lookup failed for ${signerId.slice(0, 12)}… — no removal: ${reason}`,
            );
            trace.push(`slug change skipped for ${signerId.slice(0, 12)}…: ${reason}`);
          }
        }
      }

      let t2 = Date.now();
      trace.push(`decrypted body: ${((t2 - t0) / 1000).toFixed(3)} seconds`);

      trace.push({
        cache: 'job',
        jobId: job.id,
        template: job.templateConfig?.reference ?? job.templateConfig?.file ?? '(unknown)',
        collections: (job.templateConfig?.collections || []).length,
        maintainCache,
        preview,
      });

      let collections: Record<string, any[]> = {};
      let drift: any = null;
      let skips: any[] = [];
      if (initJob) {
        collections = templateData.collections ?? {};
      } else {
        const fetched = await fetchCollections(
          job.templateConfig,
          publicationModule,
          rpcs?.L2,
          gateway,
          archiveCid,
          treeLoader,
        );
        collections = fetched.collections;
        drift = fetched.drift;
        skips = fetched.skips;
      }
      // Record each data-fetch skip as a structured availability entry.
      for (const s of skips) {
        availability.push({
          kind: 'data',
          genesis: s.genesis,
          cid: s.cid,
          reason: s.reason,
          fatal: false,
        });
      }

      let t3 = Date.now();
      trace.push(`fetched collections: ${((t3 - t0) / 1000).toFixed(3)} seconds`);
      trace.push({
        cache: 'drift',
        hasDrift: !!drift,
        deals: drift?.deals?.length,
        needsFetch: drift?.needsFetch?.length,
        fetchedItems: drift?.fetchedItems?.size,
        maintainCache,
      });

      // One decrypt per (genesis, cid) per run. The same body can be listed in
      // several collections (a bundle, a post appearing in two feeds), and the
      // decrypt, the integrity verdict and the availability error are the same
      // answer each time. The CID is part of the key: the same genesis at two
      // different CIDs is two different plaintexts, each with its own
      // plaintextHash, so they must be decrypted and verified separately. The
      // PROMISE is what is cached, so collections visited in parallel share one
      // in-flight decrypt and the availability entry is logged once. A failed
      // decrypt caches null: it is not retried. An item with neither id nor cid
      // has no key and is never cached.
      const decryptedByGenesis = new Map<string, Promise<any | null>>();

      const decryptCollectionItem = async (item: any): Promise<any | null> => {
        try {
          const d = await decryptRaw(
            protocolInfo.pkp,
            item,
            authorSafeAddress,
            publicationModule,
            auth,
            rpcs?.L2,
            { preview },
          );
          if (!d) {
            const errorMsg = `Failed to decrypt item ${item.id || 'unknown'}`;
            console.log(errorMsg);
            errors.push(errorMsg);
            availability.push({
              kind: 'data',
              genesis: item.id,
              cid: item.cid,
              reason: errorMsg,
              fatal: false,
            });
            return null;
          }
          // Integrity: the decrypted plaintext must hash to the
          // item's plaintextHash (the stored body is ciphertext, so
          // the check in readItemByEntry cannot apply). Hash the RAW bytes
          // the decryptor returned (d.raw) — never JSON.stringify(d.parsed),
          // which is not the string the digest commits to. A mismatch is
          // handled exactly like a decrypt failure — non-fatal to the page
          // (the item is dropped), because the remaining collections can
          // still render honestly. The unverified plaintext is NEVER used.
          const plaintextVerdict = verifyDecryptedBody(item, d.raw);
          if (plaintextVerdict === 'mismatch') {
            const errorMsg = `Plaintext hash mismatch for item ${item.id || 'unknown'}${item.cid ? ` (${item.cid})` : ''}: decrypted body does not match the item's plaintextHash`;
            console.log(errorMsg);
            errors.push(errorMsg);
            availability.push({
              kind: 'data',
              genesis: item.id,
              cid: item.cid,
              reason: errorMsg,
              fatal: false,
            });
            return null;
          }
          if (plaintextVerdict !== 'verified') {
            // Doubt, not tampering: 'weak' (the expected digest is not a
            // keccak hex — a third-party hash algorithm, which
            // inspectItemIntegrity also serves as 'unverifiable') or
            // 'uncheckable' (nothing to check against). Dropping these
            // would make the collection reader disagree with itself: the
            // archive path keeps such an item. Log once per verdict and
            // render.
            warnUnverifiedDecrypted(plaintextVerdict, String(item.id ?? 'unknown'));
          }
          const obj: any = mergeDecrypted(item, d.parsed);
          obj.path = pathsForCollections(obj, config);
          return obj;
        } catch (error) {
          const errorMsg = `Decryption error for item ${item.id || 'unknown'}: ${error instanceof Error ? error.message : String(error)}`;
          console.log(errorMsg);
          errors.push(errorMsg);
          availability.push({
            kind: 'data',
            genesis: item.id,
            cid: item.cid,
            reason: errorMsg,
            fatal: false,
          });
          return null;
        }
      };

      const decryptedCollections: Record<string, any[]> = {};
      for (const key of Object.keys(collections)) {
        const decrypted = await Promise.all(
          collections[key].map(async (item: any) => {
            if (item.encryption === true) {
              const genesisKey = item.id
                ? `${item.id}:${item.cid ?? ''}`
                : (item.cid ?? '');
              const cached = genesisKey ? decryptedByGenesis.get(genesisKey) : undefined;
              if (cached) return cached;
              const pending = decryptCollectionItem(item);
              if (genesisKey) decryptedByGenesis.set(genesisKey, pending);
              return pending;
            }
            item.path = pathsForCollections(item, config);
            return item;
          }),
        );
        decryptedCollections[key] = (() => {
          const items = decrypted.filter(Boolean);
          // A bundle is a box, not a member: expand it after the one decrypt,
          // then judge the members with this collection's own filter and order.
          // The container itself never enters the list.
          const expanded = items.flatMap((item) =>
            isCollectionContainer(item) ? expandCollection(item) : [item],
          );
          const cfg = (job.templateConfig.collections || []).find((c) => c.slug === key);
          return cfg ? sortCollection(filterCollection(expanded, cfg), cfg) : expanded;
        })();
        // Members carry no path of their own: give each expanded member the
        // page path its postType resolves to. Only an expanded member is
        // touched — a plain or encrypted item already set its path above and
        // keeps it; an expanded member carries no path of its own.
        for (const item of decryptedCollections[key]) {
          if ('collectionKey' in item) {
            item.path = item.path ?? pathsForCollections(item, config);
          }
        }
      }

      let t4 = Date.now();
      trace.push(`decrypted collections: ${((t4 - t0) / 1000).toFixed(3)} seconds`);

      templateData.collections = decryptedCollections;
      job.path = templateData.path;

      // Render with BUILT-IN helpers only. The Track-2 runtime publication-helper
      // injection path is DEAD (see brain/specs/RFC-content-transforms.md): the Lit
      // signing enclave cannot compile source→function at render time (CSP blocks
      // eval/new Function; the Lit bundler blocks dynamic import(); actions are
      // immutable + CID-pinned for PKP). Any `config.helpersCid` an old deployed
      // config still carries is IGNORED — graceful no-op, built-ins only. No
      // code-gen, no helper fetch, no eval is attempted here.
      try {
        html = await renderHTML(config, job.templateConfig, templateData, gateway);
        if (typeof html !== 'string' || html.trim() === '') {
          throw new Error('template render produced an empty page');
        }
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        availability.push({
          kind: 'template',
          genesis: signerId,
          reason: `template render failed: ${reason || 'unknown error'}`,
          fatal: true,
        });
        throw `template render failed: ${reason || 'unknown error'}`;
      }

      if (typeof html === 'string') {
        console.log('HTML', html.slice(0, 400));

        let t5 = Date.now();
        trace.push(`rendered: ${((t5 - t0) / 1000).toFixed(3)} seconds`);

        // Build content info from actual data — identity comes from the ITEM
        // that was fetched, never from guesswork. `body.cid` is the real deal
        // CID carried by toBody (the old `body.cid || body.id` fallback emitted
        // `ipfs://0x…` for the bytes32 genesis, which is not a CID).
        const metadata: S2SContentInfoWithDates = {
          // The init homepage has no manuscript and no author; omit the node
          // rather than emit `eip155:8453:` for an empty address.
          ...(body.author
            ? {
                author: {
                  // The item's own `public.author`, passed through as stored: an
                  // item pinned before the author became a bare address still
                  // carries the old form here, and addAndSignMetadata normalises
                  // the value it writes into the page.
                  address: body.author,
                  // Genesis record time: the author node's dateCreated does not
                  // move when the document is republished.
                  createdAt: body.creationDate || '',
                },
              }
            : {}),
          publisher: {
            // The publication's Safe, not the render signer. `multisig` is
            // non-null here: MODULES_UNRESOLVED already refused the render
            // above. The signer is the proof's verificationMethod; the
            // author's Safe is not the publisher.
            address: multisig,
            // The publication's ENS name — the publication node's `name`, and
            // the page's mainEntityOfPage @id.
            url: body.publication || '',
          },
          contentGenesis: signerId,
          // The page's two recorded dates: genesis record time and this
          // version's. On a v1 item both are the item's single createdAt.
          creationDate: body.creationDate || '',
          modifiedDate: body.modifiedDate || '',
          // The item's own EIP-712 digest (sibling of proof), NOT the genesis.
          objectId: typeof body.objectId === 'string' ? body.objectId : undefined,
          contentCid: body.cid,
          plaintextHash: body.plaintextHash,
          mediaType: body.mediaType,
          specVersion: body.specVersion,
          licenseContract: publicationModule,
          isBasedOn: body.parent
            ? {
                genesis: toBytes32Id(body.parent),
                contentHash: '',
                // NOT the parent's timestamp: the flat body carries this
                // document's genesis record time, and the parent's dates are
                // never read. Kept as-is so the emitted isBasedOn node does not
                // change shape.
                timestamp: body.creationDate || '',
              }
            : undefined,
        };

        // Provenance is the PKP signature. Only an unsigned run (dev or
        // preview) emits the signatureless colophon: it skips the key read and
        // inserts the colophon without a proofValue. A signed run does not
        // degrade to that page — a failed signature on a publish throws, so the
        // render fails rather than publishing a page with no provenance.
        html = await addAndSignMetadata(signerId, html, protocolInfo, metadata, { unsigned });

        if (unsigned) {
          trace.push('provenance unsigned: colophon kept, no signature');
        } else {
          let t6 = Date.now();
          trace.push(`signed: ${((t6 - t0) / 1000).toFixed(3)} seconds`);
        }

        const htmlCid = await uploadFile(gateway!, html);
        job.html = htmlCid;

        // Cache-drift signal: compute whether the maintain-cache action should
        // fire and surface it in the success envelope. The orchestrator uses
        // this to launch the dedicated maintain-cache action (PR #69) in its
        // own fresh session — the render no longer writes the pointer itself.
        const shouldFire = shouldWriteBackCache(maintainCache, preview, drift);
        maintainCachePending = shouldFire;
        trace.push({
          cache: 'gate',
          maintainCache,
          preview,
          drift: drift ? 'present' : 'null',
          fire: shouldFire,
        });
      }
    } else {
      // B1 (reviewer): a revoked render is a SUCCESSFUL-but-revoked result,
      // NOT a hard failure. Return ok:true carrying job.revoked=true, the
      // preserved path, and empty html so the orchestrator's `successful`
      // list includes it and the activeJobs/revokedRemove separation in
      // sequence.ts can derive the remove entry from the revoked job's path.
      // (Before this fix the revoked branch pushed into `errors` and returned
      // ok:false with no data.job, so the path was dropped, the job was
      // retried 3x then thrown, and the remove entry never auto-derived — the
      // revoked page lingered in the MFS tree.)
      const revokedMsg = 'Content was revoked or failed to decrypt';
      console.log(revokedMsg);
      job.revoked = true;
      // Keep the path so the orchestrator can derive a remove entry from the
      // revoked job — the update action deletes the path from the MFS tree.
      // An empty path would make the orchestrator unable to construct the
      // remove entry, requiring the caller (neutralpress) to supply it.
      //
      // A member job already carries its prep-assigned member path. The revoked
      // templateData was built from the bundle, whose path is the folder path;
      // overwriting with it would make every member report the same path and
      // leave the member pages in the tree. Only fill a path that is absent.
      if (!job.path) job.path = templateData.path || '';
      job.html = '';
      html = '';
    }

    // Data-fetch failures are NON-FATAL per the availability contract: a page
    // that rendered with some unavailable collection items still produces a
    // valid result. Classify any remaining errors as data availability entries
    // (non-fatal) and return ok:true. Only config/template failures (thrown
    // above) reach the catch block as ok:false.
    for (const err of errors) {
      // Avoid duplicating decrypt errors already recorded above.
      if (!availability.some((a) => a.reason === err)) {
        availability.push({
          kind: 'data',
          reason: err,
          fatal: false,
        });
      }
    }

    return {
      ok: true,
      action: 'render',
      trace,
      data: {
        job,
        html,
        timestamp: new Date().toISOString(),
        maintainCache: maintainCachePending,
        availability: availability.length > 0 ? availability : undefined,
        remove,
      },
    };
  } catch (e) {
    // On fatal failure, surface the availability entries collected so far in
    // trace so callers can inspect the classified failures.
    if (availability.length > 0) {
      trace.push({ availability });
    }
    return {
      ok: false,
      action: 'single',
      // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
      error:
        typeof e === 'string'
          ? e || 'render action failed'
          : (e as Error)?.message || String(e) || 'render action failed',
      trace,
    };
  }
}

export { main };
