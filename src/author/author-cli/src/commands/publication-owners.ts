// ============================================================================
// s2s publication owners — read the publication Safe's owner lists, and add
// one owner on Base.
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
// `add` writes on Base only. The same address on mainnet is a separate Safe
// deployment and is not changed here. The write is one
// `addOwnerWithThreshold(owner, threshold)` userOp from the publication Safe
// through the runner `manifest set` uses, followed by a read-back so the
// command reports what landed rather than what it sent.
// ============================================================================

import { getAddress, isAddress, zeroAddress } from 'viem';
import type { Address } from 'viem';

import { resolvePublicationSafe, safeAbi, subdomainOf } from '@s2s/soul2soul-shared';

import { flagString, type ParsedArgs } from '../lib/args';
import type { CommandSpec } from '../lib/command';
import { CliError, UsageError, errorText } from '../lib/errors';
import type { CliContext } from '../core/context';
import { findPublication, readPublications, upsertPublication } from '../core/publications';
import {
  defaultPublicationRunnerSeams,
  openPublicationRunner,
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

/** Keep the store's cached L2 owners in step without making a local write fatal. */
function rememberOwners(ctx: CliContext, name: string, owners: string[]): void {
  try {
    const row = findPublication(readPublications(), name);
    if (!row) return;
    upsertPublication({ ...row, owners: { ...row.owners, l2: owners } });
  } catch (error) {
    ctx.out.warn(
      `the owner was added on chain, but the publications store was not updated: ${errorText(error)}`,
    );
  }
}

/** The owner argument, or a usage error naming what is wrong. */
function ownerArgument(args: ParsedArgs): Address {
  const raw = args.positionals[1];
  if (raw === undefined || raw.trim() === '') {
    throw new UsageError('missing required argument: <address> (the owner to add)');
  }
  const text = raw.trim();
  if (!isAddress(text)) {
    throw new UsageError(`invalid owner '${raw}' — expected a 0x address`);
  }
  const owner = getAddress(text);
  if (owner.toLowerCase() === zeroAddress.toLowerCase()) {
    throw new UsageError('the zero address cannot own the publication Safe');
  }
  return owner;
}

/** `--threshold`, clamped to the range adding one owner allows. */
function thresholdArgument(args: ParsedArgs, current: ChainOwners): number {
  const raw = flagString(args.flags, 'threshold')?.trim();
  if (raw === undefined || raw === '') return current.threshold;

  const upper = current.owners.length + 1;
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(`invalid --threshold '${raw}' — expected a whole number from 1 to ${String(upper)}`);
  }
  const threshold = Number(raw);
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > upper) {
    throw new UsageError(
      `--threshold ${raw} is outside 1..${String(upper)} for a Safe with ${String(current.owners.length)} owners`,
    );
  }
  return threshold;
}

/** `s2s publication owners add <address>` — add one owner on Base. */
async function runAdd(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationOwnersSeams,
): Promise<void> {
  const owner = ownerArgument(args);
  const target = await resolveTarget(ctx, targetName(args), seams);
  if (owner.toLowerCase() === target.safe.toLowerCase()) {
    throw new UsageError(`the publication Safe ${target.safe} cannot own itself`);
  }

  const current = await readChain(ctx.l2, target.safe, 'Base (L2)');
  if (!current.deployed) {
    throw new CliError(
      `publication Safe ${target.safe} is not deployed on Base — there is no owner list to add to`,
      1,
      'safe_undeployed',
    );
  }

  const threshold = thresholdArgument(args, current);
  const existing = current.owners.some((listed) => listed.toLowerCase() === owner.toLowerCase());
  if (existing) {
    ctx.out.warn(`${owner} is already an owner of publication Safe ${target.safe}; nothing was sent`);
    ctx.out.result(
      {
        action: 'publication.owners',
        name: target.name,
        safe: target.safe,
        owner,
        threshold: current.threshold,
        changed: false,
        owners: current.owners,
      },
      block([
        ['publication', target.name],
        ['safe', target.safe],
        ['owners', `[${current.owners.join(', ')}]`],
        ['threshold', String(current.threshold)],
      ]),
    );
    return;
  }

  // One userOp from the publication Safe, through the runner `manifest set`
  // uses. The hash is reported only when the runner answered one.
  const runner = await openPublicationRunner(ctx, target.safe, seams, 'publication owners add');
  const hash = (await runner.genericTx(
    target.safe,
    JSON.stringify(safeAbi),
    'addOwnerWithThreshold',
    [owner, BigInt(threshold)],
    false,
  )) as string | undefined;

  const after = await readChain(ctx.l2, target.safe, 'Base (L2)');
  if (!after.owners.some((listed) => listed.toLowerCase() === owner.toLowerCase())) {
    throw new CliError(
      `owner ${owner} was not added to publication Safe ${target.safe} — the Safe reads back [${after.owners.join(', ')}]`,
      1,
      'owner_not_added',
    );
  }
  if (after.threshold !== threshold) {
    throw new CliError(
      `the threshold did not land: publication Safe ${target.safe} reads ${String(after.threshold)}, not ${String(threshold)}`,
      1,
      'owner_threshold_not_written',
    );
  }

  rememberOwners(ctx, target.name, after.owners);

  const lines: [string, string][] = [
    ['publication', target.name],
    ['safe', target.safe],
    ['owners', `[${after.owners.join(', ')}]`],
    ['threshold', String(after.threshold)],
  ];
  if (hash) lines.push(['tx', hash]);

  ctx.out.result(
    {
      action: 'publication.owners',
      name: target.name,
      safe: target.safe,
      owner,
      threshold: after.threshold,
      changed: true,
      owners: after.owners,
      ...(hash === undefined ? {} : { txHash: hash }),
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
  if (subverb === 'add') return runAdd(ctx, args, seams);
  throw new UsageError(
    `unknown owners action '${subverb}' — expected no action to read the owner lists, or 'add <address>'`,
  );
}

export const publicationOwners: CommandSpec = {
  name: 'owners',
  summary: "Read a publication Safe's owners and threshold, or add one on Base.",
  params: '[add <address>]',
  detail:
    'With no action, reads getOwners and getThreshold for the same Safe address on Base and mainnet. A chain where the Safe has no code is reported as undeployed, and owners recorded in the store are compared and reported as drift, not repaired. add sends addOwnerWithThreshold from the publication Safe on Base and reads the result back.',
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'Publication to read or change; defaults to the single recorded one.',
    },
    threshold: {
      type: 'string',
      value: '<n>',
      summary: 'Threshold after the add; defaults to the current one, and must be 1..owners+1.',
    },
  },
  async run(ctx, args) {
    await runPublicationOwners(ctx, args);
  },
};
