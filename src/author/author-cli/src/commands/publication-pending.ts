// ============================================================================
// s2s publication pending — the offers this publication has not matched.
//
// A read, nothing signed: resolve the publication Safe on L1, find its
// publication module on L2, then walk `getOfferCount` / `getOffers` in pages.
// The module answers the offer list itself, so the rows are what the chain
// holds now, not what the store remembers.
//
// The walk is capped at 1000 offers. A publication with more prints the first
// 1000 and says how many the cap left out; the JSON keeps the on-chain count
// and adds `shown` only when the cap cut the list. The walk is a live read of a
// mutable list: it advances by the rows each page returns and stops on an empty
// page, so a list that shrinks mid-walk can end short. A short walk prints
// `read again` instead of a remainder it did not skip. An unreadable count or
// page is one `offers_read_failed`, carrying the RPC's own words.
// ============================================================================

import type { Address } from 'viem';

import {
  resolvePublicationModules,
  resolvePublicationSafe,
  subdomainOf,
} from '@s2s/soul2soul-shared';
import { S2SPublicationModuleV0_1 } from '@s2s/publication-contracts';

import type { ParsedArgs } from '../lib/args';
import type { CommandSpec } from '../lib/command';
import { CliError, errorText } from '../lib/errors';
import type { CliContext } from '../core/context';
import { targetName } from './helpers';

/** The label column width in the human block. */
const LABEL_WIDTH = 11;

/** Offers per `getOffers` call. */
const PAGE_SIZE = 100;

/** The most offers one run prints. */
const OFFER_CAP = 1000;

/** One offer as the module reports it. */
interface PendingOffer {
  genesis: string;
  author: string;
  cid: string;
  /** Unix seconds, as the module recorded it. */
  timestamp: number;
}

/** A publication resolved on chain, with the module the offers live on. */
interface ResolvedTarget {
  name: string;
  safe: Address;
  publicationModule: Address;
}

/** The chain work a run needs, exposed so tests never reach a network. */
export interface PublicationPendingSeams {
  resolveSafe: (
    l1: CliContext['l1'],
    ensRegistry: Address,
    subdomain: string,
  ) => Promise<{ address: Address }>;
  resolveModules: (
    l2: CliContext['l2'],
    safe: Address,
  ) => Promise<{ configModule: Address | undefined; publicationModule: Address | undefined }>;
}

const defaultSeams: PublicationPendingSeams = {
  resolveSafe: resolvePublicationSafe,
  resolveModules: resolvePublicationModules,
};

/** One key per line, labels aligned to `LABEL_WIDTH`. */
function block(lines: [string, string][]): string {
  return lines.map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)} : ${value}`).join('\n');
}

/** Resolve the name to the Safe and the module the offers live on. */
async function resolveTarget(
  ctx: CliContext,
  name: string,
  seams: PublicationPendingSeams,
): Promise<ResolvedTarget> {
  const { address } = await seams.resolveSafe(ctx.l1, ctx.ensRegistry, subdomainOf(name));
  const { publicationModule } = await seams.resolveModules(ctx.l2, address);
  if (!publicationModule) {
    throw new CliError(
      `no publication module found on Safe ${address} (${name}) — is the publication created and its modules enabled?`,
      1,
      'publication_module_missing',
    );
  }
  return { name, safe: address, publicationModule };
}

/**
 * The on-chain count and the offers the cap allows. The count is the module's
 * own answer; the rows are read in pages, each page clamped to the remaining
 * allowance, until the count is reached, an empty page stops the walk, or the
 * cap stops it. A genesis seen on an earlier page is kept once.
 */
async function readPendingOffers(
  ctx: CliContext,
  publicationModule: Address,
): Promise<{ count: number; offers: PendingOffer[]; short: boolean }> {
  try {
    const answer = await ctx.l2.readContract({
      address: publicationModule,
      abi: S2SPublicationModuleV0_1,
      functionName: 'getOfferCount',
    });
    const count = Number(answer);
    const target = Math.min(count, OFFER_CAP);
    const offers: PendingOffer[] = [];
    const seen = new Set<string>();
    let offset = 0;

    while (offers.length < target) {
      const limit = Math.min(PAGE_SIZE, target - offers.length);
      const page = (await ctx.l2.readContract({
        address: publicationModule,
        abi: S2SPublicationModuleV0_1,
        functionName: 'getOffers',
        args: [BigInt(offset), BigInt(limit)],
      })) as readonly {
        genesis: string;
        author: string;
        cid: string;
        timestamp: bigint | number;
      }[];

      if (page.length === 0) break;

      for (const entry of page) {
        if (offers.length >= target) break;
        if (seen.has(entry.genesis)) continue;
        seen.add(entry.genesis);
        offers.push({
          genesis: entry.genesis,
          author: entry.author,
          cid: entry.cid,
          timestamp: Number(entry.timestamp),
        });
      }

      offset += page.length;
    }

    return { count, offers, short: offers.length < target };
  } catch (error) {
    throw new CliError(
      `the pending offers could not be read: ${errorText(error)}`,
      1,
      'offers_read_failed',
    );
  }
}

/** The header block, then one line per offer, then the cap or short-walk line. */
function pendingLines(
  target: ResolvedTarget,
  count: number,
  offers: readonly PendingOffer[],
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
      `  ${offer.genesis} ${offer.author} ${offer.cid} ${new Date(offer.timestamp * 1000).toISOString()}`,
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
  const target = await resolveTarget(ctx, targetName(args), seams);
  const { count, offers, short } = await readPendingOffers(ctx, target.publicationModule);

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
    'Read-only: the publication module\'s offer list, first 1000 offers, each with its author, cid and offer time.',
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'target publication (default: the single recorded publication)',
    },
  },
  async run(ctx, args) {
    await runPublicationPending(ctx, args, defaultSeams);
  },
};
