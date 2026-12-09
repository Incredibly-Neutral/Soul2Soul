// ============================================================================
// The offers a publication has not matched — the chain walk, the labels and the
// author names.
//
// The publication module answers the offer list itself, so the rows are what the
// chain holds now, not what the store remembers. The walk is capped at 1000
// offers. A publication with more reports the first 1000 and says how many the
// cap left out; the JSON keeps the on-chain count and adds `shown` only when the
// cap cut the list. The walk is a live read of a mutable list: it advances by the
// rows each page returns and stops on an empty page, so a list that shrinks
// mid-walk can end short. A short walk reports `read again` instead of a
// remainder it did not skip. An unreadable count or page is one
// `offers_read_failed`, carrying the RPC's own words.
//
// A row names what a reader knows: the offer's own position, the genesis's label
// from the author Safe's drafts log, and the author's pet name from `authors.json`.
// Both are reads, and both degrade: a drafts log that cannot be read costs that
// author its labels and one warning naming the Safe, never the listing. The
// author name is local, so it never reaches a network.
// ============================================================================

import type { Address } from 'viem';

import {
  resolvePublicationModules,
  resolvePublicationSafe,
  subdomainOf,
} from '@s2s/soul2soul-shared';
import { S2SPublicationModuleV0_1 } from '@s2s/publication-contracts';

import { CliError, errorText } from '../lib/errors';
import type { CliContext } from './context';
import { draftsFactory, readDrafts, resolveDraftsModule } from './drafts';
import { readAuthors } from './authors';

/** Offers per `getOffers` call. */
const PAGE_SIZE = 100;

/** The most offers one run reads. */
const OFFER_CAP = 1000;

/** One contract read, as the seam sees it. */
export interface PublicationContractCall {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
}

/** A publication resolved on chain, with the module the offers live on. */
export interface ResolvedOfferTarget {
  name: string;
  safe: Address;
  publicationModule: Address;
}

/** One offer as a row names it, with every local fact resolved. */
export interface PublicationOffer {
  /** 1-based position in the printed list, the same order `getOffers` returns. */
  number: number;
  genesis: string;
  author: string;
  /** Unix seconds, as the module recorded it. */
  timestamp: number;
  /** The genesis's label from the author's drafts log, when one exists. */
  label?: string;
  /** The author Safe's pet name from `authors.json`, when one is filed. */
  authorName?: string;
}

/** The chain and local work a run needs, exposed so tests never reach a network. */
export interface PublicationOffersSeams {
  readContract: (ctx: CliContext, call: PublicationContractCall) => Promise<unknown>;
  resolveSafe: (
    l1: CliContext['l1'],
    ensRegistry: Address,
    subdomain: string,
  ) => Promise<{ address: Address }>;
  resolveModules: (
    l2: CliContext['l2'],
    safe: Address,
  ) => Promise<{ configModule: Address | undefined; publicationModule: Address | undefined }>;
  /** The labels a Safe's drafts log holds, keyed by `genesis.toLowerCase()`. */
  draftsFor: (ctx: CliContext, safe: Address) => Promise<Map<string, string>>;
  /** The pet names, keyed by `safe.toLowerCase()`. */
  authors: () => Map<string, string>;
}

/**
 * One author Safe's labels. A Safe with no code has no module and no log, so the
 * read is skipped rather than sent: viem reports its empty returns as raw errors.
 */
async function draftsForSafe(ctx: CliContext, safe: Address): Promise<Map<string, string>> {
  const rpcUrl = ctx.rpcs.L2[0];
  if (!rpcUrl) throw new CliError('missing L2 RPC endpoint', 1, 'rpc_missing');
  const code = await ctx.l2.getCode({ address: safe });
  if (code === undefined || code === '0x') return new Map();

  const module = await resolveDraftsModule({ safe, rpcUrl, factory: draftsFactory(ctx.config) });
  const drafts = await readDrafts({ address: module.address, rpcUrl });
  const labels = new Map<string, string>();
  for (const draft of drafts) {
    if (draft.label) labels.set(draft.genesis.toLowerCase(), draft.label);
  }
  return labels;
}

/** Every stored author Safe and its pet name. A row with no Safe maps nothing. */
function authorNames(): Map<string, string> {
  const names = new Map<string, string>();
  for (const [name, record] of Object.entries(readAuthors().authors)) {
    if (typeof record.safe === 'string' && record.safe.trim() !== '') {
      names.set(record.safe.toLowerCase(), name);
    }
  }
  return names;
}

export const defaultPublicationOffersSeams: PublicationOffersSeams = {
  readContract: (ctx, call) => ctx.l2.readContract(call as never) as Promise<unknown>,
  resolveSafe: resolvePublicationSafe,
  resolveModules: resolvePublicationModules,
  draftsFor: draftsForSafe,
  authors: authorNames,
};

/** Resolve the name to the Safe and the module the offers live on. */
export async function resolveOfferTarget(
  ctx: CliContext,
  name: string,
  seams: PublicationOffersSeams,
): Promise<ResolvedOfferTarget> {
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

/** One offer as the module reports it, before the local facts are resolved. */
interface ChainOffer {
  genesis: string;
  author: string;
  /** Unix seconds, as the module recorded it. */
  timestamp: number;
}

/**
 * The on-chain count and the offers the cap allows. The count is the module's
 * own answer; the rows are read in pages, each page clamped to the remaining
 * allowance, until the count is reached, an empty page stops the walk, or the
 * cap stops it. A genesis seen on an earlier page is kept once.
 */
async function readChainOffers(
  ctx: CliContext,
  publicationModule: Address,
  seams: PublicationOffersSeams,
): Promise<{ count: number; offers: ChainOffer[]; short: boolean }> {
  const read = (functionName: string, args?: readonly unknown[]): Promise<unknown> =>
    seams.readContract(ctx, {
      address: publicationModule,
      abi: S2SPublicationModuleV0_1,
      functionName,
      ...(args === undefined ? {} : { args }),
    });

  try {
    const answer = await read('getOfferCount');
    const count = Number(answer);
    const target = Math.min(count, OFFER_CAP);
    const offers: ChainOffer[] = [];
    const seen = new Set<string>();
    let offset = 0;

    while (offers.length < target) {
      const limit = Math.min(PAGE_SIZE, target - offers.length);
      const page = (await read('getOffers', [BigInt(offset), BigInt(limit)])) as readonly {
        genesis: string;
        author: string;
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

/**
 * Add the position, the genesis label and the author name to every row.
 *
 * Distinct authors are read once. A drafts log that fails costs that author
 * every label and prints one warning naming the Safe; the listing is still the
 * chain's answer, and the author's name still comes from the local store.
 */
async function enrich(
  ctx: CliContext,
  offers: readonly ChainOffer[],
  seams: PublicationOffersSeams,
): Promise<PublicationOffer[]> {
  const authors = [...new Set(offers.map((offer) => offer.author.toLowerCase()))];
  const labels = new Map<string, Map<string, string>>();
  for (const author of authors) {
    try {
      labels.set(author, await seams.draftsFor(ctx, author as Address));
    } catch (error) {
      ctx.out.warn(`could not read the drafts log of Safe ${author}: ${errorText(error)}`);
      labels.set(author, new Map());
    }
  }
  const names = seams.authors();

  return offers.map((offer, index) => {
    const label = labels.get(offer.author.toLowerCase())?.get(offer.genesis.toLowerCase());
    const authorName = names.get(offer.author.toLowerCase());
    return {
      number: index + 1,
      genesis: offer.genesis,
      author: offer.author,
      timestamp: offer.timestamp,
      ...(label === undefined ? {} : { label }),
      ...(authorName === undefined ? {} : { authorName }),
    };
  });
}

/**
 * The publication, its on-chain count, and the rows the cap allows — numbered,
 * labelled and named. The one list `pending` prints and `accept` reads, so a
 * number the user saw is the row the accept sends.
 */
export async function readPublicationOffers(
  ctx: CliContext,
  name: string,
  seams: PublicationOffersSeams,
): Promise<{
  target: ResolvedOfferTarget;
  count: number;
  offers: PublicationOffer[];
  short: boolean;
}> {
  const target = await resolveOfferTarget(ctx, name, seams);
  const { count, offers, short } = await readChainOffers(ctx, target.publicationModule, seams);
  return { target, count, offers: await enrich(ctx, offers, seams), short };
}
