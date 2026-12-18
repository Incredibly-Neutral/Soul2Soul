// ============================================================================
// s2s publication owners — read the publication Safe's owner lists, and add
// one or more owners on both chains (or the one --chain names).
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
// `add` writes on L1 mainnet and L2 Base by default, a sequential
// `addOwnerWithThreshold(owner, threshold)` userOp per missing owner from the
// publication Safe through the runner `manifest set` uses, then reads each
// chain back so the command reports what landed rather than what it sent.
// `--chain l1|l2` targets one chain. The chains are independent: a failure
// names the chain it happened on, and no rollback crosses chains.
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

/** One chain's key and human label. */
type ChainKey = 'l1' | 'l2';
type ChainSelection = 'both' | ChainKey;

const CHAIN_LABEL: Record<ChainKey, string> = {
  l1: 'l1 (mainnet)',
  l2: 'l2 (Base)',
};

/** One chain's owner list. `threshold` is 0 when the Safe is undeployed. */
export interface ChainOwners {
  owners: string[];
  threshold: number;
  deployed: boolean;
}

/** One targeted chain's add result, as the JSON result carries it. */
interface ChainAddResult {
  changed: boolean;
  threshold: number;
  owners: string[];
  txHashes?: string[];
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

/** The client for one target chain. */
function chainClient(ctx: CliContext, chain: ChainKey): CliContext['l2'] {
  return chain === 'l1' ? ctx.l1 : ctx.l2;
}

/** `--chain`, defaulting to both chains. */
function chainArgument(args: ParsedArgs): ChainSelection {
  const raw = flagString(args.flags, 'chain')?.trim();
  if (raw === undefined || raw === '') return 'both';
  if (raw === 'both' || raw === 'l1' || raw === 'l2') return raw;
  throw new UsageError(`invalid --chain '${raw}' — expected both, l1, or l2`);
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
    [
      'l2',
      l2.deployed
        ? `threshold ${String(l2.threshold)}, owners [${l2.owners.join(', ')}]`
        : 'undeployed',
    ],
    [
      'l1',
      l1.deployed
        ? `threshold ${String(l1.threshold)}, owners [${l1.owners.join(', ')}]`
        : 'undeployed',
    ],
  ];
  if (drift && recorded) {
    lines.push(['recorded', `l1 [${recorded.l1.join(', ')}], l2 [${recorded.l2.join(', ')}]`]);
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

/** Keep the store's cached owners in step without making a local write fatal. */
function rememberOwners(
  ctx: CliContext,
  name: string,
  owners: Partial<Record<ChainKey, string[]>>,
): void {
  try {
    const row = findPublication(readPublications(), name);
    if (!row) return;
    upsertPublication({ ...row, owners: { ...row.owners, ...owners } });
  } catch (error) {
    ctx.out.warn(
      `the owner change landed on chain, but the publications store was not updated: ${errorText(error)}`,
    );
  }
}

/** Parse and validate the comma-separated owner list, deduped in first order. */
function ownerArguments(args: ParsedArgs): Address[] {
  if (args.positionals.length > 2) {
    throw new UsageError(
      `unexpected extra argument '${args.positionals.slice(2).join(' ')}' — separate multiple addresses with commas, e.g. <address>,<address>`,
    );
  }
  const raw = args.positionals[1];
  if (raw === undefined || raw.trim() === '') {
    throw new UsageError(
      'missing required argument: <address>[,<address>...] (the owner(s) to add)',
    );
  }
  const items = raw.split(',').map((item) => item.trim());
  if (items.some((item) => item === '')) {
    throw new UsageError(
      `invalid owner list '${raw}' — expected comma-separated 0x addresses with no empty items`,
    );
  }

  const seen = new Set<string>();
  const owners: Address[] = [];
  for (const item of items) {
    if (!isAddress(item)) {
      throw new UsageError(`invalid owner '${item}' — expected a 0x address`);
    }
    const owner = getAddress(item);
    if (owner.toLowerCase() === zeroAddress.toLowerCase()) {
      throw new UsageError('the zero address cannot own the publication Safe');
    }
    const key = owner.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    owners.push(owner);
  }
  return owners;
}

/** `--threshold` as given, or undefined when omitted. */
function thresholdRaw(args: ParsedArgs): string | undefined {
  const raw = flagString(args.flags, 'threshold')?.trim();
  return raw === undefined || raw === '' ? undefined : raw;
}

/** One chain's threshold: the current one when omitted, else validated in 1..owners+missing. */
function thresholdForChain(
  raw: string | undefined,
  current: ChainOwners,
  missingCount: number,
  chain: ChainKey,
): number {
  if (raw === undefined) return current.threshold;

  const upper = current.owners.length + missingCount;
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(
      `invalid --threshold '${raw}' on ${CHAIN_LABEL[chain]} — expected a whole number from 1 to ${String(upper)}`,
    );
  }
  const threshold = Number(raw);
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > upper) {
    throw new UsageError(
      `--threshold ${raw} is outside 1..${String(upper)} for a Safe with ${String(current.owners.length)} owners and ${String(missingCount)} missing on ${CHAIN_LABEL[chain]}`,
    );
  }
  return threshold;
}

/** Add the missing owners on one targeted chain sequentially, then read back once. */
async function addOnChain(
  ctx: CliContext,
  seams: PublicationOwnersSeams,
  target: ResolvedTarget,
  owners: Address[],
  missing: Address[],
  chain: ChainKey,
  current: ChainOwners,
  expectedThreshold: number,
): Promise<ChainAddResult> {
  if (missing.length === 0) {
    return { changed: false, threshold: current.threshold, owners: current.owners };
  }

  const label = CHAIN_LABEL[chain];
  const runner = await openPublicationRunner(
    ctx,
    target.safe,
    seams,
    'publication owners add',
    chain,
  );
  const txHashes: string[] = [];
  for (const [index, owner] of missing.entries()) {
    const isFinal = index === missing.length - 1;
    const threshold = isFinal ? expectedThreshold : current.threshold;
    const hash: unknown = await runner.genericTx(
      target.safe,
      JSON.stringify(safeAbi),
      'addOwnerWithThreshold',
      [owner, BigInt(threshold)],
      false,
    );
    if (typeof hash === 'string') txHashes.push(hash);
  }

  const after = await readChain(chainClient(ctx, chain), target.safe, label);
  const absent = owners.filter(
    (owner) => !after.owners.some((listed) => listed.toLowerCase() === owner.toLowerCase()),
  );
  if (absent.length > 0) {
    const noun = absent.length === 1 ? 'owner' : 'owners';
    const verb = absent.length === 1 ? 'was' : 'were';
    throw new CliError(
      `${noun} ${absent.join(', ')} ${verb} not added to publication Safe ${target.safe} on ${label} — the Safe reads back [${after.owners.join(', ')}]`,
      1,
      'owner_not_added',
    );
  }
  if (after.threshold !== expectedThreshold) {
    throw new CliError(
      `the threshold did not land on ${label}: publication Safe ${target.safe} reads ${String(after.threshold)}, not ${String(expectedThreshold)}`,
      1,
      'owner_threshold_not_written',
    );
  }

  return {
    changed: true,
    threshold: after.threshold,
    owners: after.owners,
    ...(txHashes.length > 0 ? { txHashes } : {}),
  };
}

/** `s2s publication owners add <address>[,<address>...]` — add owners on both chains or one. */
async function runAdd(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationOwnersSeams,
): Promise<void> {
  const owners = ownerArguments(args);
  const selection = chainArgument(args);
  const target = await resolveTarget(ctx, targetName(args), seams);
  for (const owner of owners) {
    if (owner.toLowerCase() === target.safe.toLowerCase()) {
      throw new UsageError(`the publication Safe ${target.safe} cannot own itself`);
    }
  }

  const targeted: ChainKey[] = selection === 'both' ? ['l2', 'l1'] : [selection];

  // Read every targeted chain before any transaction.
  const currents = await Promise.all(
    targeted.map(async (chain) => ({
      chain,
      current: await readChain(chainClient(ctx, chain), target.safe, CHAIN_LABEL[chain]),
    })),
  );

  // An undeployed targeted chain refuses before any tx.
  for (const { chain, current } of currents) {
    if (!current.deployed) {
      const hint =
        selection === 'both' && chain === 'l1' ? ' — pass --chain l2 to add on Base only' : '';
      throw new CliError(
        `publication Safe ${target.safe} is not deployed on ${CHAIN_LABEL[chain]} — there is no owner list to add to${hint}`,
        1,
        'safe_undeployed',
      );
    }
  }

  const plans = currents.map(({ chain, current }) => {
    const existing = new Set(current.owners.map((owner) => owner.toLowerCase()));
    const already = owners.filter((owner) => existing.has(owner.toLowerCase()));
    const missing = owners.filter((owner) => !existing.has(owner.toLowerCase()));
    return { chain, current, already, missing, expectedThreshold: current.threshold };
  });

  // Validate --threshold against every targeted chain before any transaction.
  const rawThreshold = thresholdRaw(args);
  for (const plan of plans) {
    plan.expectedThreshold = thresholdForChain(
      rawThreshold,
      plan.current,
      plan.missing.length,
      plan.chain,
    );
  }

  for (const plan of plans) {
    for (const owner of plan.already) {
      ctx.out.warn(
        `${owner} is already an owner of publication Safe ${target.safe} on ${CHAIN_LABEL[plan.chain]}; skipped`,
      );
    }
  }

  const settled = await Promise.allSettled(
    plans.map(async (plan) => ({
      chain: plan.chain,
      result: await addOnChain(
        ctx,
        seams,
        target,
        owners,
        plan.missing,
        plan.chain,
        plan.current,
        plan.expectedThreshold,
      ),
    })),
  );

  const byChain: Partial<Record<ChainKey, ChainAddResult>> = {};
  const updates: Partial<Record<ChainKey, string[]>> = {};
  const failures: { chain: ChainKey; error: unknown }[] = [];
  for (let index = 0; index < settled.length; index += 1) {
    const chain = targeted[index];
    const outcome = settled[index];
    if (!chain || !outcome) continue;
    if (outcome.status === 'fulfilled') {
      byChain[chain] = outcome.value.result;
      updates[chain] = outcome.value.result.owners;
    } else {
      failures.push({ chain, error: outcome.reason });
    }
  }

  if (Object.keys(updates).length > 0) rememberOwners(ctx, target.name, updates);

  if (failures.length > 0) {
    const reasons = failures
      .map(({ chain, error }) => `${CHAIN_LABEL[chain]}: ${errorText(error)}`)
      .join('; ');
    const landed = targeted.filter((chain) => byChain[chain]?.changed ?? false);
    const note =
      landed.length > 0
        ? `; the other chain may have changed (${landed.map((chain) => CHAIN_LABEL[chain]).join(', ')})`
        : '';
    const first = failures[0]?.error;
    const code = first instanceof CliError ? first.code : 'owner_add_failed';
    const who = owners.length === 1 ? `owner ${owners.join(', ')}` : `owners ${owners.join(', ')}`;
    throw new CliError(
      `could not add ${who} to publication Safe ${target.safe} on ${reasons}${note}`,
      1,
      code,
    );
  }

  const lines: [string, string][] = [
    ['publication', target.name],
    ['safe', target.safe],
  ];
  for (const chain of targeted) {
    const result = byChain[chain];
    if (!result) continue;
    lines.push([
      chain,
      `threshold ${String(result.threshold)}, owners [${result.owners.join(', ')}]`,
    ]);
  }
  for (const chain of targeted) {
    for (const hash of byChain[chain]?.txHashes ?? []) {
      lines.push([`tx (${chain})`, hash]);
    }
  }

  const data = {
    action: 'publication.owners',
    name: target.name,
    safe: target.safe,
    addresses: owners,
    chain: selection,
    changed: Object.values(byChain).some((result) => result.changed),
    ...(byChain.l1 === undefined ? {} : { l1: byChain.l1 }),
    ...(byChain.l2 === undefined ? {} : { l2: byChain.l2 }),
  };
  ctx.out.result(data, block(lines));
}

/** `s2s publication owners` — read the publication Safe's owner lists. */
export async function runPublicationOwners(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationOwnersSeams = defaultSeams,
): Promise<void> {
  const subverb = args.positionals[0];
  if (subverb === undefined) {
    if (flagString(args.flags, 'chain') !== undefined) {
      throw new UsageError('--chain applies only to `publication owners add`');
    }
    return runRead(ctx, args, seams);
  }
  if (subverb === 'add') return runAdd(ctx, args, seams);
  throw new UsageError(
    `unknown owners action '${subverb}' — expected no action to read the owner lists, or 'add <address>[,<address>...]'`,
  );
}

export const publicationOwners: CommandSpec = {
  name: 'owners',
  summary: "Read a publication Safe's owners and threshold, or add owners on both chains.",
  params: '[add <address>[,<address>...]]',
  detail:
    'With no action, reads getOwners and getThreshold for the same Safe address on Base and mainnet. A chain where the Safe has no code is reported as undeployed, and owners recorded in the store are compared and reported as drift, not repaired. add accepts one or more comma-separated addresses and sends addOwnerWithThreshold from the publication Safe on both L1 mainnet and L2 Base by default, or on the one chain --chain names, sequentially for each address not already an owner, and reads each chain result back.',
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'Publication to read or change; defaults to the single recorded one.',
    },
    chain: {
      type: 'string',
      value: '<both|l1|l2>',
      summary: 'Chain to add the owners on: both (default), l1 (mainnet), or l2 (Base).',
    },
    threshold: {
      type: 'string',
      value: '<n>',
      summary:
        'Threshold after adding all missing owners on each targeted chain; defaults to the current one, and must be 1..current owners + missing owners.',
    },
  },
  async run(ctx, args) {
    await runPublicationOwners(ctx, args);
  },
};
