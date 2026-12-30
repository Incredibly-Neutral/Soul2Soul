// ============================================================================
// s2s publication list commands — the publication module's author whitelist,
// dev whitelist and reviewer list.
//
// Each list is a chain read on the publication module (L2): the authors and
// devs are address arrays behind `getWhitelistedAuthors` / `getWhitelistedDevs`,
// the reviewers an address array behind `getReviewers`. The writes are onlySafe
// userOps from the publication Safe:
//
//   authorList  add    whitelistAuthor(address)
//               remove removeWhitelistedAuthor(address)
//   devList     add    whitelistDev(address)
//               remove removeWhitelistedDev(address)
//   reviewerList add/remove setReviewer(address, true|false)
//
// One comma-separated positional names the addresses. Every address is
// validated before any chain call, duplicates are deduped case-insensitively in
// first order, and addresses already in the target state are warned and skipped
// with no transaction. An add reads the list and its cap before sending; an
// add that would exceed the cap fails before any transaction. The addresses are
// then sent sequentially through one runner in requested order and the list is
// read back to verify the write landed. A read failure is
// `publication_list_read_failed`, a send failure `publication_list_write_failed`
// naming any earlier sends, and a read-back that does not match
// `publication_list_not_written`.
//
// Only the author list has a cache in the publications store (`authors`). A
// successful author-list write updates that cache to the read-back list; a store
// failure is a warning, never a failed command.
// ============================================================================

import { getAddress, isAddress, zeroAddress } from 'viem';
import type { Address } from 'viem';

import {
  resolvePublicationModules,
  resolvePublicationSafe,
  subdomainOf,
} from '@s2s/soul2soul-shared';
import { S2SPublicationModuleV0_1 } from '@s2s/publication-contracts';

import type { ParsedArgs } from '../lib/args';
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

/** The three lists these commands manage. */
export type PublicationListKind = 'authorList' | 'devList' | 'reviewerList';

/** The operation a sub-action names. */
type ListOperation = 'add' | 'remove';

/** A publication resolved on chain, with the module the lists live on. */
interface ResolvedTarget {
  name: string;
  safe: Address;
  publicationModule: Address;
}

/** One contract read, as the seam sees it. */
export interface PublicationListCall {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
}

/** The chain work a run needs, exposed so tests never reach a network. */
export interface PublicationListSeams extends PublicationRunnerSeams {
  readContract: (ctx: CliContext, call: PublicationListCall) => Promise<unknown>;
  resolveSafe: (
    l1: CliContext['l1'],
    ensRegistry: Address,
    subdomain: string,
  ) => Promise<{ address: Address }>;
  resolveModules: (
    l2: CliContext['l2'],
    safe: Address,
  ) => Promise<{ configModule: Address | undefined; publicationModule: Address | undefined }>;
}

const defaultSeams: PublicationListSeams = {
  readContract: (ctx, call) => ctx.l2.readContract(call as never) as Promise<unknown>,
  resolveSafe: resolvePublicationSafe,
  resolveModules: resolvePublicationModules,
  ...defaultPublicationRunnerSeams,
};

/** One list's on-chain names, role words and ABI methods. */
interface ListDefinition {
  kind: PublicationListKind;
  action: string;
  noun: 'author' | 'dev' | 'reviewer';
  label: 'authors' | 'devs' | 'reviewers';
  getter: 'getWhitelistedAuthors' | 'getWhitelistedDevs' | 'getReviewers';
  capConstant: 'MAX_WHITELISTED_AUTHORS' | 'MAX_WHITELISTED_DEVS' | 'MAX_REVIEWERS';
  writeMethod: (
    operation: ListOperation,
  ) =>
    | 'whitelistAuthor'
    | 'removeWhitelistedAuthor'
    | 'whitelistDev'
    | 'removeWhitelistedDev'
    | 'setReviewer';
  writeArgs: (address: Address, operation: ListOperation) => unknown[];
  /** Only the author whitelist has a cached list in the publications store. */
  updatesStoreAuthors: boolean;
}

const LISTS: Record<PublicationListKind, ListDefinition> = {
  authorList: {
    kind: 'authorList',
    action: 'publication.authorList',
    noun: 'author',
    label: 'authors',
    getter: 'getWhitelistedAuthors',
    capConstant: 'MAX_WHITELISTED_AUTHORS',
    writeMethod: (operation) =>
      operation === 'add' ? 'whitelistAuthor' : 'removeWhitelistedAuthor',
    writeArgs: (address) => [address],
    updatesStoreAuthors: true,
  },
  devList: {
    kind: 'devList',
    action: 'publication.devList',
    noun: 'dev',
    label: 'devs',
    getter: 'getWhitelistedDevs',
    capConstant: 'MAX_WHITELISTED_DEVS',
    writeMethod: (operation) => (operation === 'add' ? 'whitelistDev' : 'removeWhitelistedDev'),
    writeArgs: (address) => [address],
    updatesStoreAuthors: false,
  },
  reviewerList: {
    kind: 'reviewerList',
    action: 'publication.reviewerList',
    noun: 'reviewer',
    label: 'reviewers',
    getter: 'getReviewers',
    capConstant: 'MAX_REVIEWERS',
    writeMethod: () => 'setReviewer',
    writeArgs: (address, operation) => [address, operation === 'add'],
    updatesStoreAuthors: false,
  },
};

/** One key per line, labels aligned to `LABEL_WIDTH`. */
function block(lines: [string, string][]): string {
  return lines.map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)} : ${value}`).join('\n');
}

/** `[a, b]` or `(none)` for a human line. */
function listText(addresses: readonly string[]): string {
  return addresses.length === 0 ? '(none)' : `[${addresses.join(', ')}]`;
}

/** Resolve the name to the Safe and the module the lists live on. */
async function resolveTarget(
  ctx: CliContext,
  name: string,
  seams: PublicationListSeams,
): Promise<ResolvedTarget> {
  const { address } = await seams.resolveSafe(ctx.l1, ctx.ensRegistry, subdomainOf(name));
  const { publicationModule } = await seams.resolveModules(ctx.l2, address);
  if (!publicationModule) {
    throw new CliError(
      `no publication module found on Safe ${address} (${name}) — is the publication created and its modules enabled?`,
      1,
      'publication_module_missing',
    );
  }
  return { name, safe: address, publicationModule };
}

/** Parse the sub-action and validate the comma-separated address list. */
function listArguments(
  args: ParsedArgs,
  definition: ListDefinition,
): { operation: ListOperation; addresses: Address[] } {
  const subverb = args.positionals[0];
  if (subverb === undefined || subverb.trim() === '') {
    throw new UsageError('missing required argument: <add|remove> <address>[,<address>...]');
  }
  if (subverb !== 'add' && subverb !== 'remove') {
    throw new UsageError(
      `unknown ${definition.kind} action '${subverb}' — expected 'add' or 'remove'`,
    );
  }
  if (args.positionals.length > 2) {
    throw new UsageError(
      `unexpected extra argument '${args.positionals.slice(2).join(' ')}' — separate multiple addresses with commas, e.g. <address>,<address>`,
    );
  }

  const raw = args.positionals[1];
  if (raw === undefined || raw.trim() === '') {
    throw new UsageError(
      `missing required argument: <address>[,<address>...] (the ${definition.noun}(s) to ${subverb})`,
    );
  }
  const items = raw.split(',').map((item) => item.trim());
  if (items.some((item) => item === '')) {
    throw new UsageError(
      `invalid ${definition.noun} list '${raw}' — expected comma-separated 0x addresses with no empty items`,
    );
  }

  const seen = new Set<string>();
  const addresses: Address[] = [];
  for (const item of items) {
    if (!isAddress(item)) {
      throw new UsageError(`invalid ${definition.noun} '${item}' — expected a 0x address`);
    }
    const address = getAddress(item);
    if (address.toLowerCase() === zeroAddress.toLowerCase()) {
      throw new UsageError(`the zero address cannot be a ${definition.noun} of the publication`);
    }
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    addresses.push(address);
  }
  return { operation: subverb, addresses };
}

/** One contract read from the publication module, wrapped as a read failure. */
async function readList(
  ctx: CliContext,
  seams: PublicationListSeams,
  definition: ListDefinition,
  target: ResolvedTarget,
): Promise<string[]> {
  try {
    const answer = await seams.readContract(ctx, {
      address: target.publicationModule,
      abi: S2SPublicationModuleV0_1,
      functionName: definition.getter,
    });
    return Array.isArray(answer) ? answer.map(String) : [];
  } catch (error) {
    throw new CliError(
      `the publication ${definition.label} list (${definition.kind}) could not be read from module ${target.publicationModule}: ${errorText(error)}`,
      1,
      'publication_list_read_failed',
    );
  }
}

/** The module's cap for this list, as a number. */
async function readCap(
  ctx: CliContext,
  seams: PublicationListSeams,
  definition: ListDefinition,
  target: ResolvedTarget,
): Promise<number> {
  try {
    const answer = await seams.readContract(ctx, {
      address: target.publicationModule,
      abi: S2SPublicationModuleV0_1,
      functionName: definition.capConstant,
    });
    return Number(answer);
  } catch (error) {
    throw new CliError(
      `the publication ${definition.label} cap (${definition.kind} ${definition.capConstant}) could not be read from module ${target.publicationModule}: ${errorText(error)}`,
      1,
      'publication_list_read_failed',
    );
  }
}

/** Keep the store's cached author list in step without making a local write fatal. */
function rememberAuthors(ctx: CliContext, name: string, authors: string[]): void {
  try {
    const row = findPublication(readPublications(), name);
    if (!row) return;
    upsertPublication({ ...row, authors });
  } catch (error) {
    ctx.out.warn(
      `the author list changed on chain, but the publications store was not updated: ${errorText(error)}`,
    );
  }
}

/** `s2s publication <kind> <add|remove> <address>[,<address>...]` — edit one list. */
export async function runPublicationList(
  ctx: CliContext,
  args: ParsedArgs,
  kind: PublicationListKind,
  seams: PublicationListSeams = defaultSeams,
): Promise<void> {
  const definition = LISTS[kind];
  const { operation, addresses } = listArguments(args, definition);
  const target = await resolveTarget(ctx, targetName(args), seams);

  const current = await readList(ctx, seams, definition, target);
  const existing = new Set(current.map((address) => address.toLowerCase()));

  const skipped = addresses.filter((address) =>
    operation === 'add'
      ? existing.has(address.toLowerCase())
      : !existing.has(address.toLowerCase()),
  );
  const toSend = addresses.filter((address) =>
    operation === 'add'
      ? !existing.has(address.toLowerCase())
      : existing.has(address.toLowerCase()),
  );

  for (const address of skipped) {
    ctx.out.warn(
      operation === 'add'
        ? `${address} is already in the publication ${definition.label} list; skipped`
        : `${address} is not in the publication ${definition.label} list; skipped`,
    );
  }

  let entries = current;
  let changed = false;
  const txHashes: string[] = [];

  if (toSend.length > 0) {
    if (operation === 'add') {
      const cap = await readCap(ctx, seams, definition, target);
      if (current.length + toSend.length > cap) {
        throw new CliError(
          `adding ${String(toSend.length)} ${definition.noun}${toSend.length === 1 ? '' : 's'} to the publication ${definition.label} list (${definition.kind}) would exceed its cap of ${String(cap)} (current ${String(current.length)}, requested ${String(toSend.length)})`,
          1,
          'publication_list_cap_reached',
        );
      }
    }

    const runner = await openPublicationRunner(
      ctx,
      target.safe,
      seams,
      `publication ${definition.kind}`,
    );
    const sent: Address[] = [];
    for (const address of toSend) {
      const method = definition.writeMethod(operation);
      const callArgs = definition.writeArgs(address, operation);
      let hash: unknown;
      try {
        hash = await runner.genericTx(
          target.publicationModule,
          JSON.stringify(S2SPublicationModuleV0_1),
          method,
          callArgs,
          false,
        );
      } catch (error) {
        const progress =
          sent.length > 0 ? `; earlier addresses were already sent (${sent.join(', ')})` : '';
        throw new CliError(
          `could not ${operation} ${address} ${operation === 'add' ? 'to' : 'from'} the publication ${definition.label} list (${definition.kind}) on module ${target.publicationModule}: ${errorText(error)}${progress}`,
          1,
          'publication_list_write_failed',
        );
      }
      sent.push(address);
      if (typeof hash === 'string' && hash.trim() !== '') txHashes.push(hash);
    }

    const after = await readList(ctx, seams, definition, target);
    const present = new Set(after.map((address) => address.toLowerCase()));
    if (operation === 'add') {
      const absent = addresses.filter((address) => !present.has(address.toLowerCase()));
      if (absent.length > 0) {
        throw new CliError(
          `the publication ${definition.label} list (${definition.kind}) on module ${target.publicationModule} reads back without ${absent.join(', ')}`,
          1,
          'publication_list_not_written',
        );
      }
    } else {
      const still = addresses.filter((address) => present.has(address.toLowerCase()));
      if (still.length > 0) {
        throw new CliError(
          `the publication ${definition.label} list (${definition.kind}) on module ${target.publicationModule} still contains ${still.join(', ')} after remove`,
          1,
          'publication_list_not_written',
        );
      }
    }
    entries = after;
    changed = true;

    if (definition.updatesStoreAuthors) rememberAuthors(ctx, target.name, after);
  }

  const lines: [string, string][] = [
    ['publication', target.name],
    ['safe', target.safe],
    ['module', target.publicationModule],
    [definition.label, listText(entries)],
    [operation === 'add' ? 'added' : 'removed', listText(toSend)],
  ];
  for (const hash of txHashes) lines.push(['tx', hash]);

  const data = {
    action: definition.action,
    name: target.name,
    safe: target.safe,
    publicationModule: target.publicationModule,
    operation,
    addresses,
    [operation === 'add' ? 'added' : 'removed']: toSend,
    skipped,
    entries,
    changed,
    ...(txHashes.length > 0 ? { txHashes } : {}),
  };
  ctx.out.result(data, block(lines));
}

/** The shared command spec shape for the three list commands. */
function listCommand(kind: PublicationListKind, summary: string, detail: string): CommandSpec {
  return {
    name: kind,
    summary,
    params: '<add|remove> <address>[,<address>...]',
    detail,
    flags: {
      name: {
        type: 'string',
        value: '<ens>',
        summary: 'target publication (default: the single recorded publication)',
      },
    },
    async run(ctx, args) {
      await runPublicationList(ctx, args, kind);
    },
  };
}

export const publicationAuthorList: CommandSpec = listCommand(
  'authorList',
  "Read or change a publication's whitelisted authors.",
  'add sends whitelistAuthor and remove sends removeWhitelistedAuthor from the publication Safe, one userOp per comma-separated address, then reads the list back.',
);

export const publicationDevList: CommandSpec = listCommand(
  'devList',
  "Read or change a publication's whitelisted devs.",
  'add sends whitelistDev and remove sends removeWhitelistedDev from the publication Safe, one userOp per comma-separated address, then reads the list back.',
);

export const publicationReviewerList: CommandSpec = listCommand(
  'reviewerList',
  "Read or change a publication's reviewers.",
  'add and remove send setReviewer(address, true|false) from the publication Safe, one userOp per comma-separated address, then reads the list back.',
);
