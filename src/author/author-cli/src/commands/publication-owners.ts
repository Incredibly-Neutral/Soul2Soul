// ============================================================================
// s2s publication owners — read the publication Safe's owner lists.
//
// A publication Safe lives on Base, but the same address may carry code on
// mainnet too: the L1 Safe is a separate deployment, and either chain's owner
// list can drift from the other. The read is therefore two reads per chain,
// `getOwners()` and `getThreshold()`, for the same address. A chain where the
// Safe has no code is reported as undeployed rather than as a failure; the L1
// Safe may simply not exist.
//
// The publications store caches the owners it saw when the row was written.
// That cache is compared and reported, never repaired: the chain is the truth,
// and a stale local copy is what drift means.
//
// The read runs through the context, like the other publication reads, and
// writes nothing.
// ============================================================================

import type { Address } from 'viem';

import { resolvePublicationSafe, safeAbi, subdomainOf } from '@s2s/soul2soul-shared';

import type { ParsedArgs } from '../lib/args';
import type { CommandSpec } from '../lib/command';
import { CliError, UsageError, errorText } from '../lib/errors';
import type { CliContext } from '../core/context';
import { findPublication, readPublications } from '../core/publications';
import {
  defaultPublicationRunnerSeams,
  type PublicationRunnerSeams,
} from '../core/publication-runner';
import { targetName } from './helpers';

/** The label column width in the human block. */
const LABEL_WIDTH = 11;

/** A publication resolved on chain. */
interface ResolvedTarget {
  name: string;
  safe: Address;
}

/** One chain's owner list. `threshold` is 0 when the Safe is undeployed. */
export interface ChainOwners {
  owners: string[];
  threshold: number;
  deployed: boolean;
}

/** What the read is asked for. */
export interface PublicationOwnersSeams extends PublicationRunnerSeams {
  resolveSafe: (
    l1: CliContext['l1'],
    ensRegistry: Address,
    subdomain: string,
  ) => Promise<{ address: Address }>;
}

const defaultSeams: PublicationOwnersSeams = {
  resolveSafe: resolvePublicationSafe,
  ...defaultPublicationRunnerSeams,
};

/** One key per line, labels aligned to `LABEL_WIDTH`. */
function block(lines: [string, string][]): string {
  return lines.map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)} : ${value}`).join('\n');
}

/** Resolve the name to the publication Safe. */
async function resolveTarget(
  ctx: CliContext,
  name: string,
  seams: PublicationOwnersSeams,
): Promise<ResolvedTarget> {
  const { address } = await seams.resolveSafe(ctx.l1, ctx.ensRegistry, subdomainOf(name));
  return { name, safe: address };
}

/**
 * Read one chain's owners and threshold. A chain with no code at the Safe is
 * `deployed: false`, not an error: the L1 Safe may not exist.
 */
async function readChain(
  client: CliContext['l2'],
  safe: Address,
  chain: string,
): Promise<ChainOwners> {
  let code: string | undefined;
  try {
    code = await client.getCode({ address: safe });
  } catch (error) {
    throw new CliError(
      `could not read the code of publication Safe ${safe} on ${chain}: ${errorText(error)}`,
      1,
      'owners_read_failed',
    );
  }
  if (code === undefined || code === '0x') return { owners: [], threshold: 0, deployed: false };

  try {
    const [owners, threshold] = await Promise.all([
      client.readContract({
        address: safe,
        abi: safeAbi,
        functionName: 'getOwners',
      }) as Promise<readonly Address[]>,
      client.readContract({
        address: safe,
        abi: safeAbi,
        functionName: 'getThreshold',
      }) as Promise<bigint>,
    ]);
    return { owners: owners.map(String), threshold: Number(threshold), deployed: true };
  } catch (error) {
    throw new CliError(
      `could not read the owners of publication Safe ${safe} on ${chain}: ${errorText(error)}`,
      1,
      'owners_read_failed',
    );
  }
}

/** Addresses compare case-insensitively and as a set: order is not drift. */
function sameOwners(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const seen = new Set(left.map((owner) => owner.toLowerCase()));
  return right.every((owner) => seen.has(owner.toLowerCase()));
}

/** `s2s publication owners` — read the Safe's owner lists on both chains. */
async function runRead(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationOwnersSeams,
): Promise<void> {
  const target = await resolveTarget(ctx, targetName(args), seams);
  const [l2, l1] = await Promise.all([
    readChain(ctx.l2, target.safe, 'Base (L2)'),
    readChain(ctx.l1, target.safe, 'mainnet (L1)'),
  ]);

  const row = findPublication(readPublications(), target.name);
  const recorded = row ? { l1: row.owners.l1, l2: row.owners.l2 } : null;
  const drift = recorded
    ? !sameOwners(recorded.l1, l1.owners) || !sameOwners(recorded.l2, l2.owners)
    : false;

  const lines: [string, string][] = [
    ['publication', target.name],
    ['safe', target.safe],
    ['l2', l2.deployed ? `threshold ${String(l2.threshold)}, owners [${l2.owners.join(', ')}]` : 'undeployed'],
    ['l1', l1.deployed ? `threshold ${String(l1.threshold)}, owners [${l1.owners.join(', ')}]` : 'undeployed'],
  ];
  if (drift && recorded) {
    lines.push([
      'recorded',
      `l1 [${recorded.l1.join(', ')}], l2 [${recorded.l2.join(', ')}]`,
    ]);
  }

  ctx.out.result(
    {
      action: 'publication.owners',
      name: target.name,
      safe: target.safe,
      l2,
      l1,
      recorded,
      drift,
    },
    block(lines),
  );
}

/** `s2s publication owners` — read the publication Safe's owner lists. */
export async function runPublicationOwners(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationOwnersSeams = defaultSeams,
): Promise<void> {
  const subverb = args.positionals[0];
  if (subverb === undefined) return runRead(ctx, args, seams);
  throw new UsageError(
    `unknown owners action '${subverb}' — expected no action, to read the owner lists`,
  );
}

export const publicationOwners: CommandSpec = {
  name: 'owners',
  summary: "Read a publication Safe's owners and threshold on Base and mainnet.",
  params: '',
  detail:
    'Reads getOwners and getThreshold for the same Safe address on both chains. A chain where the Safe has no code is reported as undeployed, and owners recorded in the store are compared and reported as drift, not repaired.',
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'Publication to read; defaults to the single recorded one.',
    },
  },
  async run(ctx, args) {
    await runPublicationOwners(ctx, args);
  },
};
