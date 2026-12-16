// ============================================================================
// s2s publication publish — republish one or more agreements' manuscripts from
// chain.
//
// The argument is a comma-separated list of 1-based rows of the list
// `publication agreed` prints, read at call time. A number is a position, not an
// identifier: the agreement set is unordered and removal swap-pops, so a row can
// change between the read that printed it and this run.
//
// The read is cheap and the checks are ordered so a refusal sends nothing. The
// agreement list is read once, then every token is validated against it. A token
// that is not a positive integer, is zero, or is above the chain's count is
// `agreement_not_found`, naming the token and the count. A number inside the
// count but past the rows this run read (the 1000-row cap, or a walk that came
// up short) is the same code, naming the count and the rows read. Duplicate rows
// are collapsed, keeping the first occurrence. Every resolved genesis is checked
// with `hasAgreement`; false is `agreement_not_in_force`, naming the genesis and
// the publication.
//
// The write is one incremental render through the press action: no note, no
// offer, no removal. Every resolved genesis is passed as a content id in the
// same call, so prep resolves the bodies from chain and IPFS, derives each page
// and the listing pages their ripples touch, and the action renders the set and
// writes the new root CID to the name once. Nothing is reset and the rest of the
// tree is left as it stands. A render failure is `publish_failed`; a root-CID
// write that the trace does not report, or reports as failed, is a warning
// rather than a failed command.
//
// The page is added as the publication Safe, the identity the Safe App signs
// as: `canPublish` admits the publication itself, and a publication Safe owned
// by the author Safe needs no EOA on its owner list. The proof nests through
// the active author Safe when the publication Safe's owner is that contract.
// The agreement's author is reported, never signed for: an agreement outlives
// the key that made it.
//
// The new root can be identical to the old one. The command reports the root it
// produced and the write that carried it, never a difference.
// ============================================================================

import { getAddress, type Address, type Hex } from 'viem';

import { toBytes32Id } from '@s2s/soul2soul-shared';
import { S2SPublicationModuleV0_1 } from '@s2s/publication-contracts';

import type { ParsedArgs } from '../lib/args';
import type { CommandSpec } from '../lib/command';
import { CliError, UsageError } from '../lib/errors';
import type { CliContext } from '../core/context';
import { authorSafeState } from '../core/author-safe';
import {
  defaultRepublishSeams,
  republishManuscript,
  type RepublishOutcome,
  type RepublishSeams,
} from '../core/author';
import { PublicationService } from '../core/service';
import {
  defaultPublicationAgreementSeams,
  readPublicationAgreements,
  type PublicationAgreement,
  type PublicationAgreementSeams,
  type ResolvedAgreementTarget,
} from '../core/publication-agreements';
import { targetName } from './helpers';

/** The label column width in the human block. */
const LABEL_WIDTH = 11;

/** The chain, service and render work a run needs, exposed so tests never reach a network. */
export interface PublicationPublishSeams extends PublicationAgreementSeams, RepublishSeams {
  openService: (
    ctx: CliContext,
    target: ResolvedAgreementTarget,
  ) => Promise<PublicationService>;
  /** This machine's author Safe: the contract owner the proof nests through. */
  readAuthorSafe: (ctx: CliContext) => Promise<Address>;
}

const defaultSeams: PublicationPublishSeams = {
  ...defaultPublicationAgreementSeams,
  ...defaultRepublishSeams,
  readAuthorSafe: async (ctx) => (await authorSafeState(ctx)).address,
  openService: (ctx, target) =>
    PublicationService.init(
      {
        l1: ctx.l1,
        l2: ctx.l2,
        l2Runner: ctx.l2Runner,
        ensRegistry: ctx.ensRegistry,
        ipfs: ctx.ipfs,
      },
      target.name,
    ),
};

/** One key per line, labels aligned to `LABEL_WIDTH`. */
function block(lines: [string, string][]): string {
  return lines.map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)} : ${value}`).join('\n');
}

/** `0x1234…abcd` — enough to recognise a value, not enough to type it. */
function short(value: string): string {
  return value.length > 15 ? `${value.slice(0, 10)}…${value.slice(-4)}` : value;
}

/** The number past the list, said with the count the module answered. */
function agreementNotFound(raw: string, count: number): CliError {
  const named = /^\d+$/.test(raw) ? `agreement #${raw}` : `'${raw}' is not an agreement row`;
  return new CliError(
    `${named} — the publication has ${String(count)} agreement${count === 1 ? '' : 's'}`,
    1,
    'agreement_not_found',
  );
}

/** A number inside the count but past the rows this run read (the cap or a short walk). */
function agreementPastRead(value: number, count: number, read: number): CliError {
  return new CliError(
    `agreement #${String(value)} is past the rows this run read — the publication has ${String(count)} agreement${count === 1 ? '' : 's'} and this run read ${String(read)} rows`,
    1,
    'agreement_not_found',
  );
}

/** What the chain says when the genesis the row names is no longer in force. */
function notInForce(target: ResolvedAgreementTarget, genesis: Hex): CliError {
  return new CliError(
    `genesis ${genesis} is not an agreement in force of ${target.name}`,
    1,
    'agreement_not_in_force',
  );
}

/** `s2s publication publish <n>[,<n>...] [--name <ens>] [--json]` — one manuscript render. */
export async function runPublicationPublish(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationPublishSeams,
): Promise<void> {
  const raw = args.positionals[0];
  if (raw === undefined || raw.trim() === '') {
    throw new UsageError(
      'missing required argument: <n>[,<n>...] (the row numbers from `s2s publication agreed`, comma-separated)',
    );
  }
  const text = raw.trim();

  const { target, count, agreements, short: shortWalk } = await readPublicationAgreements(
    ctx,
    targetName(args),
    seams,
  );

  if (shortWalk) {
    ctx.out.warn(
      `the agreement list changed during the walk — this run read ${String(agreements.length)} of ${String(count)} rows; read again for the current list`,
    );
  }

  const tokens = text.split(',').map((token) => token.trim());
  const selected: PublicationAgreement[] = [];
  const seen = new Set<number>();
  for (const token of tokens) {
    const value = /^\d+$/.test(token) ? Number(token) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < 1 || value > count) {
      throw agreementNotFound(token, count);
    }
    const row: PublicationAgreement | undefined = agreements[value - 1];
    if (!row) throw agreementPastRead(value, count, agreements.length);
    if (seen.has(value)) continue;
    seen.add(value);
    selected.push(row);
  }

  const entries = selected.map((row) => ({
    row,
    genesis: toBytes32Id(row.genesis) as Hex,
  }));
  for (const entry of entries) {
    const inForce = await seams.readContract(ctx, {
      address: target.publicationModule,
      abi: S2SPublicationModuleV0_1,
      functionName: 'hasAgreement',
      args: [entry.genesis],
    });
    if (inForce !== true) throw notInForce(target, entry.genesis);
  }

  const service = await seams.openService(ctx, target);
  // The proof signs as the publication Safe, nested through this machine's
  // author Safe: the Safe App's shape, so the operator's key needs no entry on
  // the publication Safe's owner list.
  const owner = await seams.readAuthorSafe(ctx);
  const outcome: RepublishOutcome = await republishManuscript(
    ctx,
    service,
    target.name,
    entries.map((entry) => entry.genesis),
    getAddress(target.safe),
    { render: seams.render },
    owner,
  );

  const txHash =
    typeof outcome.rootTx?.hash === 'string' && outcome.rootTx.hash.trim() !== ''
      ? outcome.rootTx.hash
      : undefined;

  if (entries.length === 1) {
    const [only] = entries;
    if (only !== undefined) {
      const row = only.row;
      const lines: [string, string][] = [
        ['publication', target.name],
        ['safe', target.safe],
        ['agreement', `#${String(row.position)} ${short(row.genesis)}`],
        ['manuscript', short(row.cid)],
        ['root', outcome.cid],
      ];
      if (txHash !== undefined) lines.push(['tx', txHash]);

      ctx.out.result(
        {
          action: 'publication.publish',
          name: target.name,
          safe: target.safe,
          genesis: row.genesis,
          agreement: {
            position: row.position,
            author: row.author,
            cid: row.cid,
          },
          rootCid: outcome.cid,
          ...(txHash === undefined ? {} : { txHash }),
        },
        block(lines),
      );
      return;
    }
  }

  const lines = [
    block([
      ['publication', target.name],
      ['safe', target.safe],
      ['agreements', String(entries.length)],
    ]),
    ...entries.map(
      ({ row }) => `  #${String(row.position)}  ${short(row.genesis)}  ${short(row.cid)}`,
    ),
    block([
      ['root', outcome.cid],
      ...(txHash === undefined ? [] : ([['tx', txHash]] as [string, string][])),
    ]),
  ];

  ctx.out.result(
    {
      action: 'publication.publish',
      name: target.name,
      safe: target.safe,
      agreements: entries.map(({ row }) => ({
        position: row.position,
        genesis: row.genesis,
        author: row.author,
        cid: row.cid,
      })),
      rootCid: outcome.cid,
      ...(txHash === undefined ? {} : { txHash }),
    },
    lines.join('\n'),
  );
}

export const publicationPublish: CommandSpec = {
  name: 'publish',
  summary: "Republish the active publication's manuscript for one or more agreement rows.",
  params: '<n>[,<n>...]',
  detail:
    "Comma-separated row numbers `publication agreed` printed (e.g. 1,2,3,4). One incremental render through the press action for the whole set: each agreement's manuscript is rebuilt and the new root CID written to the name once. A single row also rebuilds the listing pages its ripples touch; multiple rows are a bulk render and ripples are not expanded.",
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'target publication (default: the single recorded publication)',
    },
  },
  async run(ctx, args) {
    await runPublicationPublish(ctx, args, defaultSeams);
  },
};
