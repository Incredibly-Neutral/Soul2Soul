// ============================================================================
// The agreements a publication holds — the chain walk.
//
// The publication module answers the agreement set itself, so the rows are what
// the chain holds now, not what the store remembers. The walk is capped at 1000
// agreements. A publication with more reports the first 1000 and says how many
// the cap left out; the JSON keeps the on-chain count and adds `shown` only when
// the cap cut the list. The walk is a live read of a mutable list: removal
// swap-pops, so a page can double-count a genesis after a removal. A genesis
// already seen is kept once. The walk advances by the rows each page returns and
// stops on an empty page, so a list that shrinks mid-walk can end short. A short
// walk reports `short: true` and one warning. An unreadable count or page is one
// `agreements_read_failed`, carrying the RPC's own words.
// ============================================================================

import type { Address } from 'viem';

import { resolvePublicationModules, resolvePublicationSafe, subdomainOf } from '@s2s/soul2soul-shared';
import { S2SPublicationModuleV0_1 } from '@s2s/publication-contracts';

import { CliError, errorText } from '../lib/errors';
import type { CliContext } from './context';

/** Agreements per `getAgreements` call. */
const PAGE_SIZE = 100;

/** The most agreements one run reads. */
export const AGREEMENT_CAP = 1000;

/** One contract read, as the seam sees it. */
export interface PublicationContractCall {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
}

/** A publication resolved on chain, with the module the agreements live on. */
export interface ResolvedAgreementTarget {
  name: string;
  safe: Address;
  publicationModule: Address;
}

/** One agreement as the list names it, with any local facts resolved. */
export interface PublicationAgreement {
  /** 1-based position in the printed list, the same order `getAgreements` returns. */
  position: number;
  genesis: string;
  author: string;
  cid: string;
  /** Unix seconds, as the module recorded it. */
  since: number;
  /** The genesis's label from the author's drafts log, when one exists. */
  label?: string;
  /** The author Safe's pet name from `authors.json`, when one is filed. */
  authorName?: string;
}

/** The chain work a run needs, exposed so tests never reach a network. */
export interface PublicationAgreementSeams {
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
}

export const defaultPublicationAgreementSeams: PublicationAgreementSeams = {
  readContract: (ctx, call) => ctx.l2.readContract(call as never) as Promise<unknown>,
  resolveSafe: resolvePublicationSafe,
  resolveModules: resolvePublicationModules,
};

/** Resolve the name to the Safe and the module the agreements live on. */
export async function resolveAgreementTarget(
  ctx: CliContext,
  name: string,
  seams: PublicationAgreementSeams,
): Promise<ResolvedAgreementTarget> {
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

/** One agreement as the module reports it, before the position is added. */
interface ChainAgreement {
  genesis: string;
  author: string;
  cid: string;
  /** Unix seconds, as the module recorded it. */
  since: number;
}

/**
 * The on-chain count and the agreements the cap allows. The count is the
 * module's own answer; the rows are read in pages, each page clamped to the
 * remaining allowance, until the count is reached, an empty page stops the walk,
 * or the cap stops it. A genesis seen on an earlier page is kept once.
 */
async function readChainAgreements(
  ctx: CliContext,
  publicationModule: Address,
  seams: PublicationAgreementSeams,
): Promise<{ count: number; agreements: ChainAgreement[]; short: boolean }> {
  const read = (functionName: string, args?: readonly unknown[]): Promise<unknown> =>
    seams.readContract(ctx, {
      address: publicationModule,
      abi: S2SPublicationModuleV0_1,
      functionName,
      ...(args === undefined ? {} : { args }),
    });

  try {
    const answer = await read('getAgreementCount');
    const count = Number(answer);
    const target = Math.min(count, AGREEMENT_CAP);
    const agreements: ChainAgreement[] = [];
    const seen = new Set<string>();
    let offset = 0;

    while (agreements.length < target) {
      const limit = Math.min(PAGE_SIZE, target - agreements.length);
      const page = (await read('getAgreements', [BigInt(offset), BigInt(limit)])) as readonly {
        genesis: string;
        author: string;
        cid: string;
        timestamp: bigint | number;
      }[];

      if (page.length === 0) break;

      for (const entry of page) {
        if (agreements.length >= target) break;
        if (seen.has(entry.genesis)) continue;
        seen.add(entry.genesis);
        agreements.push({
          genesis: entry.genesis,
          author: entry.author,
          cid: entry.cid,
          since: Number(entry.timestamp),
        });
      }

      offset += page.length;
    }

    return { count, agreements, short: agreements.length < target };
  } catch (error) {
    throw new CliError(
      `the agreements could not be read: ${errorText(error)}`,
      1,
      'agreements_read_failed',
    );
  }
}

/**
 * The publication, its on-chain count, and the rows the cap allows, numbered.
 * The one list `agreed` prints and `publish` reads, so a number the user saw is
 * the row the republish names.
 */
export async function readPublicationAgreements(
  ctx: CliContext,
  name: string,
  seams: PublicationAgreementSeams,
): Promise<{
  target: ResolvedAgreementTarget;
  count: number;
  agreements: PublicationAgreement[];
  short: boolean;
}> {
  const target = await resolveAgreementTarget(ctx, name, seams);
  const { count, agreements, short } = await readChainAgreements(
    ctx,
    target.publicationModule,
    seams,
  );
  return {
    target,
    count,
    agreements: agreements.map((agreement, index) => ({
      position: index + 1,
      ...agreement,
    })),
    short,
  };
}
