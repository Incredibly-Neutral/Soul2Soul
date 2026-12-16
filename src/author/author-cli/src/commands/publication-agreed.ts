// ============================================================================
// s2s publication agreed — the agreements in force.
//
// A read, nothing signed: resolve the publication Safe on L1, find its
// publication module on L2, then walk `getAgreementCount` / `getAgreements` in
// pages. The chain walk lives in `core/publication-agreements.ts`, because
// `publication publish` reads the same list in the same order. This command
// prints it: one line per agreement with its position, its genesis label (or the
// short genesis), its author's pet name (or the short address), and the
// agreement time as ISO UTC, with the columns padded to line up. The local lookups live in
// `core/publication-enrichment.ts`, shared with `publication pending`.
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
import {
  defaultPublicationLocalSeams,
  resolvePublicationLocalFacts,
  type PublicationLocalSeams,
} from '../core/publication-enrichment';
import { targetName } from './helpers';

/** The label column width in the human block. */
const LABEL_WIDTH = 11;

export interface PublicationAgreedSeams extends PublicationAgreementSeams, PublicationLocalSeams {}

const defaultSeams: PublicationAgreedSeams = {
  ...defaultPublicationAgreementSeams,
  ...defaultPublicationLocalSeams,
};

/** One key per line, labels aligned to `LABEL_WIDTH`. */
function block(lines: [string, string][]): string {
  return lines.map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)} : ${value}`).join('\n');
}

/** `0x1234…abcd` — enough to recognise a value, not enough to type it. */
function short(value: string): string {
  return value.length > 15 ? `${value.slice(0, 10)}…${value.slice(-4)}` : value;
}

/** The genesis label when the author's log has one, else the short genesis. */
function labelOf(agreement: PublicationAgreement): string {
  return agreement.label ?? short(agreement.genesis);
}

/** The author's pet name when `authors.json` has one, else the short address. */
function authorOf(agreement: PublicationAgreement): string {
  return agreement.authorName ?? short(agreement.author);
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

  const rows = agreements.map((agreement) => ({
    position: String(agreement.position),
    label: labelOf(agreement),
    author: authorOf(agreement),
    time: new Date(agreement.since * 1000).toISOString(),
  }));
  const positionWidth = Math.max(0, ...rows.map((row) => row.position.length));
  const labelWidth = Math.max(0, ...rows.map((row) => row.label.length));
  const authorWidth = Math.max(0, ...rows.map((row) => row.author.length));
  for (const row of rows) {
    lines.push(
      `  ${row.position.padStart(positionWidth)}  ${row.label.padEnd(labelWidth)}  ${row.author.padEnd(authorWidth)}  ${row.time}`,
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

  const facts = await resolvePublicationLocalFacts(ctx, agreements, seams);
  const rows = agreements.map((agreement, index) => ({
    ...agreement,
    ...facts[index],
  }));

  ctx.out.result(
    {
      action: 'publication.agreed',
      name: target.name,
      safe: target.safe,
      publicationModule: target.publicationModule,
      count,
      agreements: rows,
      ...(count > AGREEMENT_CAP && !short ? { shown: rows.length } : {}),
      ...(short ? { short: true } : {}),
    },
    agreedLines(target, count, rows),
  );
}

export const publicationAgreed: CommandSpec = {
  name: 'agreed',
  summary: "List the active publication's agreements in force.",
  detail:
    "Read-only: the publication module's agreement list, first 1000 agreements, each with its position, genesis label or short genesis, author name or short address, and agreement time as ISO UTC.",
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'target publication (default: the single recorded publication)',
    },
  },
  async run(ctx, args) {
    await runPublicationAgreed(ctx, args, defaultSeams);
  },
};
