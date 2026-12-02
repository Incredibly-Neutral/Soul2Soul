// ============================================================================
// s2s author upgrade — move the Safe's installed modules to the factory's
// current implementations.
//
// The Safe address is the author's identity, so a newer module generation is an
// in-place upgrade on the proxies the Safe already enabled, never a new install.
// `author migrate` is the other path: a fresh generation created for the Safe.
// This command reads what the Safe carries, compares each proxy's EIP-1967 slot
// with the factory's target, and for each difference sends
// `upgradeTo(target)` from the Safe, re-reading the slot as proof.
//
// Nothing is sent for a module already at its target, for an unapproved records
// target, on a multisig Safe, or under `--dry-run`. A module the Safe has not
// enabled is refused when named with `--module`; the command upgrades only what
// the Safe carries.
// ============================================================================

import type { CommandSpec } from '../lib/command';
import { authorSafeState } from '../core/author-safe';
import {
  UPGRADE_ORDER,
  upgradeAuthorModules,
  type UpgradeModuleKind,
  type UpgradeResult,
} from '../core/author-upgrade';
import { UsageError } from '../lib/errors';
import type { SafeCall } from '../core/author-contracts';

const KINDS: readonly UpgradeModuleKind[] = UPGRADE_ORDER;

function requestedModule(value: string | boolean | undefined): UpgradeModuleKind | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean' || !KINDS.includes(value as UpgradeModuleKind)) {
    throw new UsageError(`--module must be one of ${KINDS.join(', ')} (got '${String(value)}')`);
  }
  return value as UpgradeModuleKind;
}

/** One line per module: what it runs now, what it moves to, and the state. */
function moduleLines(result: UpgradeResult): string[] {
  return result.modules.map((module) => {
    const from = module.from ?? '(none)';
    if (module.state === 'current') {
      return `${module.kind.padEnd(13)} : ${module.address} (current)`;
    }
    const verdict =
      module.state === 'upgraded'
        ? 'upgraded'
        : module.state === 'dry-run'
          ? 'would upgrade'
          : module.state === 'pending-safe'
            ? 'pending owner signatures'
            : `skipped${module.note ? ` — ${module.note}` : ''}`;
    return `${module.kind.padEnd(13)} : ${from} -> ${module.to} (${verdict})`;
  });
}

function proposalLines(calls: SafeCall[]): string[] {
  const lines = ['              propose these Safe calls, in this order:'];
  for (const [index, call] of calls.entries()) {
    lines.push(`              ${String(index + 1)}. to   ${call.to}`);
    lines.push(`                 data ${call.data}`);
  }
  return lines;
}

export const authorUpgrade: CommandSpec = {
  name: 'upgrade',
  summary: "Upgrade the enabled author modules to the author factory's current implementations.",
  flags: {
    'dry-run': {
      type: 'boolean',
      summary: 'print the plan and send nothing',
    },
    module: {
      type: 'string',
      value: '<drafts|owner-history|records>',
      summary: 'upgrade one module and leave the rest as they are',
    },
  },
  async run(ctx, args) {
    const module = requestedModule(args.flags.module);
    const safe = await authorSafeState(ctx);
    const rpcUrl = ctx.rpcs.L2[0];
    if (!rpcUrl) {
      throw new UsageError('no L2 RPC endpoint configured — set S2S_RPC_L2 (or BASE_RPC_URL)');
    }

    const result = await upgradeAuthorModules({
      config: ctx.config,
      safe: safe.address,
      rpcUrl,
      privateKey: ctx.config.privateKey as `0x${string}`,
      out: ctx.out,
      ...(args.flags['dry-run'] === true ? { dryRun: true } : {}),
      ...(module ? { module } : {}),
    });

    const data = {
      action: 'author.upgrade',
      safe: result.safe,
      modules: result.modules,
      txs: result.txs,
      ...(result.safeTxs ? { safeTxs: result.safeTxs } : {}),
    };

    if (result.modules.length === 0) {
      ctx.out.result(data, `author Safe ${result.safe} carries no author modules — nothing sent`);
      return;
    }

    const allCurrent = result.modules.every((entry) => entry.state === 'current');
    if (allCurrent) {
      ctx.out.result(
        data,
        `author Safe ${result.safe} already runs the current author modules — nothing sent`,
      );
      return;
    }

    const lines = [`author safe : ${result.safe}`, ...moduleLines(result)];
    if (args.flags['dry-run'] === true) {
      lines.push('dry run     : nothing sent');
    }
    if (result.txs.length > 0) {
      lines.push(`txs         : ${result.txs.join(', ')}`);
    }
    if (result.safeTxs && result.safeTxs.length > 0) {
      lines.push(...proposalLines(result.safeTxs));
    }
    ctx.out.result(data, lines.join('\n'));
  },
};
