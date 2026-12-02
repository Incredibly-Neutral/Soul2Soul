// ============================================================================
// s2s drafts label <genesis> <label> — name a draft after the fact
//
// The label is the manuscript's public title. A real upload writes it with the
// append; this command backfills one for a genesis that was appended before
// labels existed, or whose title has changed. It writes the same field through
// the same Safe seam, so the two paths cannot disagree about the module, the
// cap or the multisig behaviour.
//
// A V1 module has no `labelOf`/`setLabel` at all: the command says so and exits
// with the label unwritten, rather than pretending a string landed. An unknown
// genesis is refused by the module's own simulation, not by a second read that
// would only guess.
// ============================================================================

import type { Address } from 'viem';

import type { CliContext } from '../core/context';
import type { CommandSpec } from '../lib/command';
import { authorSafeState } from '../core/author-safe';
import {
  draftsFactory,
  normaliseDraftLabel,
  resolveDraftsModule,
  setDraftLabel,
  type DraftsSeam,
  type ResolvedDraftsModule,
  type SetDraftLabelDeps,
} from '../core/drafts';
import { CliError, UsageError, describeError } from '../lib/errors';

/** The result the Neovim contract reads. */
export interface DraftsLabelResult {
  action: 'drafts.label';
  author: string | null;
  safe: Address;
  module: Address;
  genesis: string;
  label: string;
  state: 'written' | 'pending-safe' | 'skipped';
  /** When the Safe sent it. */
  txHash?: string;
  /** The self-call a multisig's owners must propose. */
  safeTx?: { to: Address; data: string };
  /** Why nothing was written; `v1` is the module lacking the function. */
  note?: 'v1';
}

/** What the command needs; a test replaces the seam, the Safe read and the module. */
export interface DraftsLabelDeps {
  seam?: DraftsSeam;
  safeState?: (ctx: CliContext) => Promise<{ address: Address; deployed: boolean }>;
  module?: ResolvedDraftsModule;
  readOwners?: SetDraftLabelDeps['readOwners'];
  simulate?: SetDraftLabelDeps['simulate'];
  send?: SetDraftLabelDeps['send'];
}

export async function runDraftsLabel(
  ctx: CliContext,
  genesis: string,
  label: string,
  overrides: DraftsLabelDeps = {},
): Promise<DraftsLabelResult> {
  const normalised = normaliseDraftLabel(label);
  if (normalised === null) {
    throw new UsageError(
      label.trim() === ''
        ? 's2s drafts label <genesis> <label> — the label is empty; a draft needs a non-empty title'
        : `s2s drafts label <genesis> <label> — the label is over 128 bytes; shorten it`,
    );
  }

  const rpcUrl = ctx.rpcs.L2[0];
  if (!rpcUrl) {
    throw new UsageError('no L2 RPC endpoint configured — set S2S_RPC_L2 (or BASE_RPC_URL)');
  }

  const state = overrides.safeState ? await overrides.safeState(ctx) : await authorSafeState(ctx);
  if (!state.deployed) {
    throw new CliError(
      `the author Safe ${state.address} is not deployed yet, so it enables no module — run: s2s author init`,
      1,
      'author_safe_undeployed',
    );
  }

  let module: ResolvedDraftsModule;
  if (overrides.module) {
    module = overrides.module;
  } else {
    try {
      module = await resolveDraftsModule(
        { safe: state.address, rpcUrl, factory: draftsFactory(ctx.config) },
        overrides.seam,
      );
    } catch (err) {
      throw new CliError(describeError(err), 1, 'no_drafts_module');
    }
  }

  const written = await setDraftLabel(
    ctx,
    { module: module.address, safe: state.address, genesis, label: normalised },
    {
      ...(overrides.seam ? { seam: overrides.seam } : {}),
      ...(overrides.readOwners ? { readOwners: overrides.readOwners } : {}),
      ...(overrides.simulate ? { simulate: overrides.simulate } : {}),
      ...(overrides.send ? { send: overrides.send } : {}),
    },
  );

  if (written.state === 'skipped') {
    // The only skip left after the cap check is the V1 module.
    ctx.out.warn(
      'the drafts module needs the V2 upgrade before labels are recorded; the label was not written',
    );
  }

  const result: DraftsLabelResult = {
    action: 'drafts.label',
    author: ctx.config.author?.name ?? null,
    safe: state.address,
    module: module.address,
    genesis,
    label: written.state === 'skipped' ? normalised : written.label,
    state: written.state,
    ...(written.state === 'written' ? { txHash: written.txHash } : {}),
    ...(written.state === 'pending-safe' ? { safeTx: written.safeTx } : {}),
    ...(written.state === 'skipped' ? { note: 'v1' as const } : {}),
  };

  ctx.out.result(result, humanLabel(result));
  return result;
}

function humanLabel(result: DraftsLabelResult): string {
  const lines = [
    `Labelled ${result.genesis}`,
    `  label    : ${result.label}`,
    `  module   : ${result.module}`,
  ];
  if (result.state === 'written' && result.txHash) {
    lines.push(`  tx       : ${result.txHash}`);
  } else if (result.state === 'pending-safe' && result.safeTx) {
    lines.push('  state    : pending-safe — the Safe needs more than this one key');
    lines.push(`  to       : ${result.safeTx.to}`);
    lines.push(`  data     : ${result.safeTx.data}`);
  } else {
    lines.push('  state    : skipped — the drafts module needs the V2 upgrade');
  }
  return lines.join('\n');
}

export const draftsLabel: CommandSpec = {
  name: 'label',
  summary: "Write the public title of a draft in the active author Safe's log.",
  params: '<genesis> <label>',
  detail:
    'The label is the manuscript title `s2s drafts list` prints. A real upload writes it; this backfills one.',
  flags: {},
  async run(ctx, args) {
    const genesis = args.positionals[0];
    const label = args.positionals.slice(1).join(' ');
    if (!genesis) {
      throw new UsageError('s2s drafts label <genesis> <label> — the genesis id is missing');
    }
    if (!label) {
      throw new UsageError('s2s drafts label <genesis> <label> — the label is missing');
    }
    await runDraftsLabel(ctx, genesis, label);
  },
};
