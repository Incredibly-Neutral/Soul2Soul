// ============================================================================
// s2s publication accept — match one pending offer.
//
// The publication Safe admits an offer with `admit(genesis)`, one userOp on
// Base through the same runner `manifest set` uses. The offer is named one of
// two ways: a positive integer, the Nth row of the list `publication pending`
// prints (read at call time, same order), or a 0x 32-byte genesis. The number is
// a position, not an identifier: the pending list can change between the read
// that printed it and this run.
//
// The checks and the send are ordered so a refusal is cheap. A number is
// resolved against the list this run reads; 0 and a number past the count are
// `offer_not_found`, naming the count. A number inside the count but past the
// rows this run read (the 1000-row cap, or a walk that came up short) is the
// same code, naming the count and the rows read. A short walk also prints one
// warning, because the number is then a position in the module's current
// order, not in the list printed earlier. A genesis is checked with `hasOffer`
// first and is `no_such_offer` when the module does not hold it. Only then is
// the userOp built. After it lands, the module is read back: `hasOffer` must be
// false and `hasAgreement` true, or the run is `offer_not_admitted` naming what
// the chain says. The transaction hash is reported only when `genericTx`
// answered one.
// ============================================================================

import type { Address, Hex } from 'viem';

import { toBytes32Id } from '@s2s/soul2soul-shared';
import { S2SPublicationModuleV0_1 } from '@s2s/publication-contracts';

import type { ParsedArgs } from '../lib/args';
import type { CommandSpec } from '../lib/command';
import { CliError, UsageError } from '../lib/errors';
import type { CliContext } from '../core/context';
import {
  defaultPublicationOffersSeams,
  readPublicationOffers,
  type PublicationOffer,
  type PublicationOffersSeams,
  type ResolvedOfferTarget,
} from '../core/publication-offers';
import {
  defaultPublicationRunnerSeams,
  openPublicationRunner,
  type PublicationRunnerSeams,
} from '../core/publication-runner';
import { targetName } from './helpers';

/** The label column width in the human block. */
const LABEL_WIDTH = 11;

/** A 0x 32-byte genesis, the only non-numeric offer this command takes. */
const GENESIS_RE = /^0x[0-9a-fA-F]{64}$/;

/** The chain and local work a run needs, exposed so tests never reach a network. */
export interface PublicationAcceptSeams extends PublicationOffersSeams, PublicationRunnerSeams {}

const defaultSeams: PublicationAcceptSeams = {
  ...defaultPublicationOffersSeams,
  ...defaultPublicationRunnerSeams,
};

/** One key per line, labels aligned to `LABEL_WIDTH`. */
function block(lines: [string, string][]): string {
  return lines.map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)} : ${value}`).join('\n');
}

/** The offer argument as its two forms, refused before any chain read otherwise. */
type OfferArgument =
  | { kind: 'number'; value: number }
  | { kind: 'genesis'; value: Hex };

function parseOffer(positionals: readonly string[]): OfferArgument {
  const raw = positionals[0];
  if (raw === undefined || raw.trim() === '') {
    throw new UsageError(
      'missing required argument: <offer> (the row number from `s2s publication pending`, or a 0x 32-byte genesis)',
    );
  }
  const text = raw.trim();
  if (GENESIS_RE.test(text)) return { kind: 'genesis', value: text as Hex };
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    if (!Number.isSafeInteger(value)) {
      throw new UsageError(`invalid offer '${raw}' — the row number is too large`);
    }
    return { kind: 'number', value };
  }
  throw new UsageError(
    `invalid offer '${raw}' — pass a positive row number from \`s2s publication pending\`, or a 0x 32-byte genesis`,
  );
}

/** One boolean read off the publication module. */
async function readFlag(
  ctx: CliContext,
  seams: PublicationAcceptSeams,
  publicationModule: Address,
  functionName: 'hasOffer' | 'hasAgreement' | 'authorOf',
  genesis: Hex,
): Promise<unknown> {
  return seams.readContract(ctx, {
    address: publicationModule,
    abi: S2SPublicationModuleV0_1,
    functionName,
    args: [toBytes32Id(genesis) as Hex],
  });
}

/** The number past the list, said with the count the module answered. */
function offerNotFound(value: number, count: number): CliError {
  return new CliError(
    `offer #${String(value)} is not in the pending list — the publication has ${String(count)} pending offer${count === 1 ? '' : 's'}`,
    1,
    'offer_not_found',
  );
}

/** A number inside the count but past the rows this run read (the cap or a short walk). */
function offerPastRead(value: number, count: number, read: number): CliError {
  return new CliError(
    `offer #${String(value)} is past the rows this run read — the publication has ${String(count)} pending offer${count === 1 ? '' : 's'} and this run read ${String(read)} rows`,
    1,
    'offer_not_found',
  );
}

/** What the chain says when the read-back is not the admitted shape. */
function notAdmitted(
  target: ResolvedOfferTarget,
  genesis: Hex,
  offered: unknown,
  agreed: unknown,
): CliError {
  return new CliError(
    `the admit did not land: ${target.publicationModule} says hasOffer=${String(offered)} and hasAgreement=${String(agreed)} for ${genesis}`,
    1,
    'offer_not_admitted',
  );
}

/** The row a genesis argument names, from the list when it is there. */
async function rowForGenesis(
  ctx: CliContext,
  seams: PublicationAcceptSeams,
  target: ResolvedOfferTarget,
  genesis: Hex,
  offers: readonly PublicationOffer[],
): Promise<PublicationOffer> {
  const listed = offers.find((offer) => offer.genesis.toLowerCase() === genesis.toLowerCase());
  if (listed) return listed;

  // An offer past the printed cap is still an offer. The module names its
  // author, and the author's pet name is local.
  const author = (await readFlag(
    ctx,
    seams,
    target.publicationModule,
    'authorOf',
    genesis,
  )) as string;
  const authorName = seams.authors().get(author.toLowerCase());
  return {
    number: 0,
    genesis,
    author,
    timestamp: 0,
    ...(authorName === undefined ? {} : { authorName }),
  };
}

/** `s2s publication accept <offer> [--name <ens>] [--json]` — the write. */
export async function runPublicationAccept(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationAcceptSeams,
): Promise<void> {
  const argument = parseOffer(args.positionals);
  const { target, count, offers, short } = await readPublicationOffers(
    ctx,
    targetName(args),
    seams,
  );

  let row: PublicationOffer;
  if (argument.kind === 'number') {
    if (argument.value < 1 || argument.value > count) {
      throw offerNotFound(argument.value, count);
    }
    const selected = offers[argument.value - 1];
    if (!selected) throw offerPastRead(argument.value, count, offers.length);
    row = selected;
    // A short walk means the list shifted under the read; the number still
    // names a position, but in the order the module holds now.
    if (short) {
      ctx.out.warn(
        `the offer list changed during the walk — #${String(argument.value)} is a position in the module's current order, chosen from the ${String(offers.length)} rows this run read`,
      );
    }
  } else {
    // A genesis is checked before anything is sent. A number came from the
    // list this run just read, so the list is its check.
    const id = toBytes32Id(argument.value) as Hex;
    const offered = await readFlag(ctx, seams, target.publicationModule, 'hasOffer', id);
    if (offered !== true) {
      throw new CliError(
        `genesis ${id} is not an offer of ${target.name}`,
        1,
        'no_such_offer',
      );
    }
    row = await rowForGenesis(ctx, seams, target, id, offers);
  }

  const genesis = toBytes32Id(row.genesis) as Hex;

  const runner = await openPublicationRunner(ctx, target.safe, seams, 'accept');
  const hash = (await runner.genericTx(
    target.publicationModule,
    JSON.stringify(S2SPublicationModuleV0_1),
    'admit',
    [genesis],
    false,
  )) as string | undefined;

  const [offered, agreed] = await Promise.all([
    readFlag(ctx, seams, target.publicationModule, 'hasOffer', genesis),
    readFlag(ctx, seams, target.publicationModule, 'hasAgreement', genesis),
  ]);
  if (offered !== false || agreed !== true) {
    throw notAdmitted(target, genesis, offered, agreed);
  }

  const label = row.label ?? row.genesis;
  const author = row.authorName ?? row.author;
  const shown = row.number > 0 ? `#${String(row.number)} ${label}` : label;
  const lines: [string, string][] = [
    ['publication', target.name],
    ['safe', target.safe],
    ['offer', shown],
    ['author', author],
  ];
  if (typeof hash === 'string' && hash.trim() !== '') lines.push(['tx', hash]);

  ctx.out.result(
    {
      action: 'publication.accept',
      name: target.name,
      safe: target.safe,
      publicationModule: target.publicationModule,
      genesis: row.genesis,
      author,
      ...(argument.kind === 'number' ? { number: argument.value } : {}),
      ...(typeof hash === 'string' && hash.trim() !== '' ? { txHash: hash } : {}),
    },
    block(lines),
  );
}

export const publicationAccept: CommandSpec = {
  name: 'accept',
  summary: "Admit one of the active publication's pending offers.",
  params: '<offer>',
  detail:
    'The offer is the row number `publication pending` printed, or a 0x 32-byte genesis. One userOp from the publication Safe; the chain is read back after it lands.',
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'target publication (default: the single recorded publication)',
    },
  },
  async run(ctx, args) {
    await runPublicationAccept(ctx, args, defaultSeams);
  },
};
