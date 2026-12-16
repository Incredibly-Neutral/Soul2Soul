// ============================================================================
// The local facts a publication row names: a genesis label from the author
// Safe's drafts log, and the author Safe's pet name from `authors.json`.
//
// Both lookups degrade: a drafts log that cannot be read costs that author its
// labels and one warning naming the Safe, never the listing. An author Safe with
// no code has no module and no log, so it is skipped silently. The author name
// is local, so it never reaches a network.
// ============================================================================

import type { Address } from 'viem';

import { CliError, errorText } from '../lib/errors';
import type { CliContext } from './context';
import { draftsFactory, readDrafts, resolveDraftsModule } from './drafts';
import { readAuthors } from './authors';

/** The local work a run needs, exposed so tests never reach a network. */
export interface PublicationLocalSeams {
  /** The labels a Safe's drafts log holds, keyed by `genesis.toLowerCase()`. */
  draftsFor: (ctx: CliContext, safe: Address) => Promise<Map<string, string>>;
  /** The pet names, keyed by `safe.toLowerCase()`. */
  authors: () => Map<string, string>;
}

/** The label and pet name resolved for one row, when each exists. */
export interface PublicationLocalFacts {
  label?: string;
  authorName?: string;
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

export const defaultPublicationLocalSeams: PublicationLocalSeams = {
  draftsFor: draftsForSafe,
  authors: authorNames,
};

/**
 * Resolve the label and pet name for each row. Distinct authors are read once.
 * A drafts log that fails costs that author every label and prints one warning
 * naming the Safe; the listing still stands, and the author's name still comes
 * from the local store.
 */
export async function resolvePublicationLocalFacts(
  ctx: CliContext,
  rows: readonly { genesis: string; author: string }[],
  seams: PublicationLocalSeams,
): Promise<PublicationLocalFacts[]> {
  const authors = [...new Set(rows.map((row) => row.author.toLowerCase()))];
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

  return rows.map((row) => {
    const label = labels.get(row.author.toLowerCase())?.get(row.genesis.toLowerCase());
    const authorName = names.get(row.author.toLowerCase());
    return {
      ...(label === undefined ? {} : { label }),
      ...(authorName === undefined ? {} : { authorName }),
    };
  });
}
