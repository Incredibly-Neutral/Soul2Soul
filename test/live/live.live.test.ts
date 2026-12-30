// ============================================================================
// The paid, opt-in live suite.
//
// This is not part of `pnpm test`. The double gate is intentional:
//
//   * vitest.live.config.ts includes only `test/live/**/*.live.test.ts`, and
//     `pnpm test` uses each package's normal config with `test/**/*.test.ts`;
//   * the describe below skips unless S2S_LIVE=1, which only `pnpm test:live`
//     sets.
//
// A run spends real gas and real Lit/pinning budget. There is no build step:
// every command below spawns the installed `s2s` (S2S_BIN, else on PATH).
// ============================================================================

import { readFileSync, writeFileSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  assertPageGone,
  assertPagePresent,
  closeLiveContext,
  expectOk,
  formatRun,
  openLiveContext,
  redact,
  runCli,
  switchAuthor,
  writeLiveNote,
  type AgreedResult,
  type LiveContext,
  type OfferResult,
  type PublicationPublishResult,
  type PublishResult,
  type RevokeResult,
} from './harness';

const LIVE = process.env.S2S_LIVE === '1';
const FLOW = (process.env.S2S_LIVE_FLOW ?? 'both').trim().toLowerCase();
const RUN_LISTED = FLOW !== 'unlisted';
const RUN_UNLISTED = FLOW !== 'listed';

describe.skipIf(!LIVE)('live: publish, offer, accept, and revoke against a publication', () => {
  let ctx: LiveContext | undefined;

  beforeAll(async () => {
    if (FLOW !== 'both' && FLOW !== 'listed' && FLOW !== 'unlisted') {
      throw new Error(`S2S_LIVE_FLOW must be listed, unlisted or both; got '${FLOW}'`);
    }
    ctx = await openLiveContext();
  }, 300_000);

  afterAll(() => {
    if (ctx) closeLiveContext(ctx);
  });

  it.skipIf(!RUN_LISTED)(
    'listed author publishes; a foreign revoke is refused and leaves the page; the genesis revoke removes it',
    async () => {
      const live = liveContext(ctx);
      const note = writeLiveNote(live, 'listed');

      switchAuthor(live, live.listed.name);
      const publishRun = runCli(live, [
        'author',
        'publish',
        note.path,
        '--publication',
        live.publication,
      ]);
      const published = expectOk(publishRun, 'author publish (listed)') as PublishResult;
      const render = published.render;
      if (!render) {
        throw new Error(
          `author publish reported no render, so the page cannot be checked\n${formatRun(publishRun)}`,
        );
      }
      const genesis = published.objectId;
      const watched = await assertPagePresent(live, render.cid, note, [render.path]);

      switchAuthor(live, live.unlisted.name);
      const foreignRun = runCli(live, [
        'author',
        'revoke',
        note.path,
        '--publication',
        live.publication,
      ]);
      const foreignJson = foreignRun.json;
      if (foreignJson.ok) {
        throw new Error(
          `a revoke by ${live.unlisted.name}, which is not the genesis author, unexpectedly succeeded\n` +
            formatRun(foreignRun),
        );
      }
      expect(
        redact(foreignJson.error),
        `the foreign revoke failed for a reason other than the on-chain author rule; ` +
          `this is not evidence the rule held\n${formatRun(foreignRun)}`,
      ).toMatch(/NotAuthorized|not authorized|genesis author/i);

      expect(
        await live.readHasAgreement(genesis),
        `the refused revoke changed the agreement on chain\n${formatRun(foreignRun)}`,
      ).toBe(true);
      await assertPagePresent(live, render.cid, note, watched, { timeoutMs: 30_000 });

      // A slug rename appends a new version to the same genesis. The render
      // action returns the old page with `replacedBy` = genesis, and update
      // removes it in the same call that writes the new path.
      const renamedSlug = `live-renamed-listed-${live.runId}`;
      const noteText = readFileSync(note.path, 'utf8');
      writeFileSync(note.path, noteText.replace(/^slug: .*$/m, `slug: ${renamedSlug}`), 'utf8');
      const renamedNote = { ...note, slug: renamedSlug };

      switchAuthor(live, live.listed.name);
      const renameRun = runCli(live, [
        'author',
        'publish',
        note.path,
        '--publication',
        live.publication,
      ]);
      const renamed = expectOk(renameRun, 'author publish (slug rename)') as PublishResult;
      expect(renamed.objectId, formatRun(renameRun)).toBe(published.objectId);
      const renamedRender = renamed.render;
      if (!renamedRender) {
        throw new Error(
          `slug rename reported no render, so the old path cannot be checked\n${formatRun(renameRun)}`,
        );
      }
      const renamedWatched = await assertPagePresent(live, renamedRender.cid, renamedNote, watched);

      // Check the old path only: the title still appears on the home listing
      // under the new slug, and the new slug is not a prefix of the old one.
      await assertPageGone(
        live,
        renamedRender.cid,
        { ...note, title: `gone-title-${live.runId}` },
        watched,
      );

      switchAuthor(live, live.listed.name);
      const revokeRun = runCli(live, [
        'author',
        'revoke',
        note.path,
        '--publication',
        live.publication,
      ]);
      const revoked = expectOk(revokeRun, 'author revoke (genesis)') as RevokeResult;
      if (!revoked.txHash) {
        throw new Error(`the genesis revoke reported no transaction\n${formatRun(revokeRun)}`);
      }
      const newRoot = revoked.render?.cid;
      if (!newRoot) {
        throw new Error(
          `the genesis revoke reported no re-render, so absence cannot be checked\n${formatRun(revokeRun)}`,
        );
      }

      await assertPageGone(live, newRoot, renamedNote, renamedWatched);
    },
  );

  it.skipIf(!RUN_UNLISTED)(
    'unlisted author is refused, offers, is accepted, publishes through the publication Safe, then revokes',
    async () => {
      const live = liveContext(ctx);
      const note = writeLiveNote(live, 'unlisted');

      switchAuthor(live, live.unlisted.name);
      const refusedRun = runCli(live, [
        'author',
        'publish',
        note.path,
        '--publication',
        live.publication,
      ]);
      const refusedJson = refusedRun.json;
      if (refusedJson.ok) {
        throw new Error(
          `author publish by ${live.unlisted.name} unexpectedly succeeded; ` +
            `the preflight found this author unlisted\n${formatRun(refusedRun)}`,
        );
      }
      expect(refusedJson.code, formatRun(refusedRun)).toBe('author_not_listed');

      const offerRun = runCli(live, [
        'author',
        'offer',
        note.path,
        '--publication',
        live.publication,
      ]);
      const offer = expectOk(offerRun, 'author offer') as OfferResult;
      const genesis = offer.objectId;
      if (!genesis) {
        throw new Error(`author offer reported no genesis\n${formatRun(offerRun)}`);
      }

      switchAuthor(live, live.acceptAuthor.name);
      const acceptRun = runCli(live, [
        'publication',
        'accept',
        genesis,
        '--name',
        live.publication,
      ]);
      expectOk(acceptRun, 'publication accept');

      switchAuthor(live, live.unlisted.name);
      const agreedRun = runCli(live, ['publication', 'agreed', '--name', live.publication]);
      const agreed = expectOk(agreedRun, 'publication agreed') as AgreedResult;
      const row = agreed.agreements.find(
        (agreement) => agreement.genesis.toLowerCase() === genesis.toLowerCase(),
      );
      if (!row) {
        throw new Error(
          `publication agreed did not list genesis ${genesis} after accept\n${formatRun(agreedRun)}`,
        );
      }

      // The publish is signed as the publication Safe, whose owner set decides:
      // the unlisted author is not one of its owners. `accept` already proved the
      // accept author can sign for it, so the publish runs as that author.
      switchAuthor(live, live.acceptAuthor.name);
      const publishRun = runCli(live, [
        'publication',
        'publish',
        String(row.position),
        '--name',
        live.publication,
      ]);
      const republished = expectOk(publishRun, 'publication publish') as PublicationPublishResult;
      const rootCid = republished.rootCid;
      if (!rootCid) {
        throw new Error(`publication publish reported no rootCid\n${formatRun(publishRun)}`);
      }
      const watched = await assertPagePresent(live, rootCid, note);

      // Back to the unlisted author: the revoke is signed by the manuscript's
      // author, not by the publication's Safe.
      switchAuthor(live, live.unlisted.name);
      const revokeRun = runCli(live, [
        'author',
        'revoke',
        note.path,
        '--publication',
        live.publication,
      ]);
      const revoked = expectOk(revokeRun, 'author revoke (unlisted)') as RevokeResult;
      if (!revoked.txHash) {
        throw new Error(`the revoke reported no transaction\n${formatRun(revokeRun)}`);
      }
      const newRoot = revoked.render?.cid;
      if (!newRoot) {
        throw new Error(
          `the revoke reported no re-render, so absence cannot be checked\n${formatRun(revokeRun)}`,
        );
      }

      await assertPageGone(live, newRoot, note, watched);
    },
  );
});

function liveContext(ctx: LiveContext | undefined): LiveContext {
  if (!ctx) {
    throw new Error('the live suite context was not opened; beforeAll failed first');
  }
  return ctx;
}
