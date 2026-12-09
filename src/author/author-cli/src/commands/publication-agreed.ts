// ============================================================================
// s2s publication agreed — the agreements in force.
//
// A read, nothing signed: resolve the publication Safe on L1, find its
// publication module on L2, then walk `getAgreementCount` / `getAgreements` in
// pages. The chain walk lives in `core/publication-agreements.ts`, because
// `publication publish` reads the same list in the same order. This command only
// prints it: one line per agreement with its position, a short genesis, a short
// author, a short cid and the agreement time in unix seconds.
//
// The set is unordered and removal swap-pops, so a page walk can double-count
// after a removal. A genesis already seen is kept once, and a walk that ends
// short says so once.
// ============================================================================

import type { ParsedArgs } from '../lib/args';
import type { CommandSpec } from '../lib/command';
import type { CliContext } from '../core/context';
import {
  AGREEMENT_CAP,
  defaultPublicationAgreementSeams,
  readPublicationAgreements,
  type PublicationAgreement,
  type PublicationAgreementSeams,
  type ResolvedAgreementTarget,
} from '../core/publication-agreements';
import { targetName } from './helpers';

/** The label column width in the human block. */
const LABEL_WIDTH = 11;

export type PublicationAgreedSeams = PublicationAgreementSeams;

/** One key per line, labels aligned to `LABEL_WIDTH`. */
function block(lines: [string, string][]): string {
  return lines.map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)} : ${value}`).join('\n');
}

/** `0x1234…abcd` — enough to recognise a value, not enough to type it. */
function short(value: string): string {
  return value.length > 15 ? `${value.slice(0, 10)}…${value.slice(-4)}` : value;
}

/** The header block, then one line per agreement. */
function agreedLines(
  target: ResolvedAgreementTarget,
  count: number,
  agreements: readonly PublicationAgreement[],
): string {
  const lines = [
    block([
      ['publication', target.name],
      ['safe', target.safe],
      ['module', target.publicationModule],
      ['agreements', count === 0 ? 'none' : String(count)],
    ]),
  ];

  for (const agreement of agreements) {
    lines.push(
      `  ${agreement.position}  ${short(agreement.genesis)}  ${short(agreement.author)}  ${short(agreement.cid)}  ${agreement.since}`,
    );
  }

  return lines.join('\n');
}

/** `s2s publication agreed [--name <ens>] [--json]` — the read. */
export async function runPublicationAgreed(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationAgreedSeams,
): Promise<void> {
  const { target, count, agreements, short } = await readPublicationAgreements(
    ctx,
    targetName(args),
    seams,
  );

  if (short) {
    ctx.out.warn(
      `the agreement list changed during the walk — this run read ${String(agreements.length)} of ${String(count)} rows; read again for the current list`,
    );
  }

  ctx.out.result(
    {
      action: 'publication.agreed',
      name: target.name,
      safe: target.safe,
      publicationModule: target.publicationModule,
      count,
      agreements,
      ...(count > AGREEMENT_CAP && !short ? { shown: agreements.length } : {}),
      ...(short ? { short: true } : {}),
    },
    agreedLines(target, count, agreements),
  );
}

export const publicationAgreed: CommandSpec = {
  name: 'agreed',
  summary: "List the active publication's agreements in force.",
  detail:
    "Read-only: the publication module's agreement list, first 1000 agreements, each with its position, short genesis, short author, short cid and agreement time in unix seconds.",
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'target publication (default: the single recorded publication)',
    },
  },
  async run(ctx, args) {
    await runPublicationAgreed(ctx, args, defaultPublicationAgreementSeams);
  },
};
