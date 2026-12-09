// ============================================================================
// s2s publication pending — the offers this publication has not matched.
//
// A read, nothing signed: resolve the publication Safe on L1, find its
// publication module on L2, then walk `getOfferCount` / `getOffers` in pages.
// The chain walk and the local lookups live in `core/publication-offers.ts`,
// because `publication accept` reads the same list in the same order. This
// command only prints it: one line per offer with its position, its genesis
// label (or the genesis), its author's pet name (or the address), and the
// offer time.
// ============================================================================

import type { ParsedArgs } from '../lib/args';
import type { CommandSpec } from '../lib/command';
import type { CliContext } from '../core/context';
import {
  defaultPublicationOffersSeams,
  readPublicationOffers,
  type PublicationOffer,
  type PublicationOffersSeams,
  type ResolvedOfferTarget,
} from '../core/publication-offers';
import { targetName } from './helpers';

/** The label column width in the human block. */
const LABEL_WIDTH = 11;

/** The most offers one run prints. Kept here for the cap line only. */
const OFFER_CAP = 1000;

export type PublicationPendingSeams = PublicationOffersSeams;

/** One key per line, labels aligned to `LABEL_WIDTH`. */
function block(lines: [string, string][]): string {
  return lines.map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)} : ${value}`).join('\n');
}

/**
 * What a reader knows about a genesis: its label when the author's log has one,
 * else the genesis itself.
 */
function labelOf(offer: PublicationOffer): string {
  return offer.label ?? offer.genesis;
}

/** What a reader knows about the author: the pet name, else the address. */
function authorOf(offer: PublicationOffer): string {
  return offer.authorName ?? offer.author;
}

/** The header block, then one line per offer, then the cap or short-walk line. */
function pendingLines(
  target: ResolvedOfferTarget,
  count: number,
  offers: readonly PublicationOffer[],
  short: boolean,
): string {
  const lines = [
    block([
      ['publication', target.name],
      ['safe', target.safe],
      ['module', target.publicationModule],
      ['pending offers', count === 0 ? 'none' : String(count)],
    ]),
  ];

  for (const offer of offers) {
    lines.push(
      `  ${offer.number}  ${labelOf(offer)}  ${authorOf(offer)}  ${new Date(offer.timestamp * 1000).toISOString()}`,
    );
  }

  if (short) {
    lines.push(block([['read again', 'the offer list changed during the walk']]));
  } else if (count > OFFER_CAP) {
    lines.push(
      `  not shown   : ${count - offers.length} more offers (showing the first ${offers.length})`,
    );
  }

  return lines.join('\n');
}

/** `s2s publication pending [--name <ens>] [--json]` — the read. */
export async function runPublicationPending(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationPendingSeams,
): Promise<void> {
  const { target, count, offers, short } = await readPublicationOffers(
    ctx,
    targetName(args),
    seams,
  );

  ctx.out.result(
    {
      action: 'publication.pending',
      name: target.name,
      safe: target.safe,
      publicationModule: target.publicationModule,
      count,
      offers,
      ...(count > OFFER_CAP && !short ? { shown: offers.length } : {}),
    },
    pendingLines(target, count, offers, short),
  );
}

export const publicationPending: CommandSpec = {
  name: 'pending',
  summary: "List the active publication's pending offers.",
  detail:
    "Read-only: the publication module's offer list, first 1000 offers, each with its position, genesis label or genesis, author name or address, and offer time.",
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'target publication (default: the single recorded publication)',
    },
  },
  async run(ctx, args) {
    await runPublicationPending(ctx, args, defaultPublicationOffersSeams);
  },
};
