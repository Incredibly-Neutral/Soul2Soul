// ============================================================================
// s2s author info — the author's on-chain identity, and the pet name it runs
// under.
//
// The author id is the Safe (the manuscript owner neutralpress writes), not the
// EOA. Its address is counterfactual, so it exists before deployment: this
// prints it (plus the EOA that owns it) without sending anything. A stored
// address is what this command reports and is never replaced by a fresh
// prediction; only a row that stores none is written back. The EOA line says
// whether that key is one of the Safe's owners, since a shared Safe can outlive
// any single key.
//
// `s2s author address` is the same report under its old name. The VS Code
// extension and the Neovim plugin call it and read `action: 'author.address'`,
// so both names stay and neither prints a deprecation note.
// ============================================================================

import type { CliContext } from '../core/context';
import type { CommandSpec } from '../lib/command';
import { describeError } from '../lib/errors';
import { authorSafeSalt, authorSafeState, type AuthorSafeState } from '../core/author-safe';
import { authorContractsFactory, defaultAuthorContractsSeam } from '../core/author-contracts';
import { defaultRecordsSeam, resolveRecords, type RecordsResolution } from '../core/author-records';
import { rememberAuthorSafe } from '../core/authors';
import { parseTreeRecord, TREE_KEY } from '../core/tree';

/** The two actions this module answers; the JSON reports which one ran. */
export type AuthorIdentityAction = 'author.info' | 'author.address';

/** The result both actions return: the address result plus the pet name and tree root. */
export interface AuthorIdentityResult extends AuthorSafeState {
  /** Which action produced this report: `author.info` or its `address` alias. */
  action: AuthorIdentityAction;
  /** The active author's pet name; null when the key did not come from the store. */
  author: string | null;
  /** Root CID of the author Safe's `tree` record; null when absent or unreadable. */
  tree: string | null;
}

/** The reads and the store write; a test replaces them whole. */
export interface AuthorIdentityDeps {
  safeState(ctx: CliContext): Promise<AuthorSafeState>;
  remember(
    author: { readonly name: string | undefined; readonly source: string } | undefined,
    safe: string,
    warn: (message: string) => void,
  ): void;
  /** Read the author Safe's raw `tree` record; null when absent or not installed. */
  readTreeRecord(ctx: CliContext, state: AuthorSafeState): Promise<string | null>;
}

/**
 * Read the `tree` record from the Safe's installed records module. Absent
 * installs answer null; transport/read failures throw so the command can warn.
 */
async function defaultReadTreeRecord(
  ctx: CliContext,
  state: AuthorSafeState,
): Promise<string | null> {
  const rpcUrl = ctx.rpcs.L2[0];
  if (!rpcUrl) return null;
  const factory = authorContractsFactory(ctx.config);
  const resolution: RecordsResolution = await resolveRecords(
    { safe: state.address, rpcUrl, factory },
    defaultRecordsSeam,
  );
  if (!resolution.deployed || resolution.implementation === null || resolution.address === null) {
    return null;
  }
  const module = resolution.address;
  const { modules } = await defaultAuthorContractsSeam.readEnabled({
    safe: state.address,
    rpcUrl,
  });
  if (!modules.some((entry) => entry.toLowerCase() === module.toLowerCase())) return null;
  return defaultRecordsSeam.record({ module, key: TREE_KEY, rpcUrl });
}

export function authorIdentityDeps(
  overrides: Partial<AuthorIdentityDeps> = {},
): AuthorIdentityDeps {
  return {
    safeState: overrides.safeState ?? authorSafeState,
    remember: overrides.remember ?? rememberAuthorSafe,
    readTreeRecord: overrides.readTreeRecord ?? defaultReadTreeRecord,
  };
}

/** The human block. `info` leads with the pet name; `address` predates it. */
export function authorIdentityLines(
  state: AuthorSafeState,
  author: string | null,
  action: AuthorIdentityAction,
  tree: string | null = null,
): string {
  return [
    ...(action === 'author.info'
      ? [`${'author'.padEnd(11)} : ${author ?? '(none — key not in the author store)'}`]
      : []),
    `${'author safe'.padEnd(11)} : ${state.address}`,
    `${'eoa (owner)'.padEnd(11)} : ${state.eoa}${
      state.signerIsOwner === false ? '  — not an owner of this Safe (s2s signer queue)' : ''
    }`,
    `${'salt'.padEnd(11)} : ${state.salt ?? '(none, the Safe was given, not derived)'}`,
    `${'chain'.padEnd(11)} : ${state.chain}`,
    `${'deployed'.padEnd(11)} : ${
      state.deployed
        ? 'yes'
        : state.safeSource === 'given'
          ? 'no — this CLI never deploys a given Safe; its owners have to'
          : 'no — run: s2s author init'
    }`,
    `${'tree'.padEnd(11)} : ${tree ?? '(none)'}`,
  ].join('\n');
}

/** Both specs run this: one report, with the action only naming the caller. */
export async function runAuthorIdentity(
  ctx: CliContext,
  action: AuthorIdentityAction,
  deps: AuthorIdentityDeps = authorIdentityDeps(),
): Promise<void> {
  const state = await deps.safeState(ctx);
  // Keep the store current: `author list` / `switch` report the Safe offline.
  // Only a row that stores no Safe is written; a stored address is the identity
  // and a fresh prediction never replaces it.
  deps.remember(ctx.config.author, state.address, (message) => {
    ctx.out.warn(message);
  });
  let tree: string | null = null;
  try {
    const raw = await deps.readTreeRecord(ctx, state);
    tree = parseTreeRecord(raw)?.root ?? null;
  } catch (err) {
    ctx.out.warn(`could not read the author tree record: ${describeError(err)}`);
  }
  const author = ctx.config.author?.name ?? null;
  ctx.out.result(
    { action, ...state, author, tree } satisfies AuthorIdentityResult,
    authorIdentityLines(state, author, action, tree),
  );
}

/** `s2s author info` — the identity report under its own name. */
export const authorInfo: CommandSpec = {
  name: 'info',
  summary: "Print the author identity: pet name, Safe address (author id), owner EOA.",
  flags: {},
  run: (ctx) => runAuthorIdentity(ctx, 'author.info'),
};

/**
 * `s2s author address` — the same report under its old name. The VS Code
 * extension and Neovim plugin call it and read `action: 'author.address'`.
 */
export const authorAddress: CommandSpec = {
  name: 'address',
  summary: 'Alias of info — the name the VS Code extension and Neovim plugin call.',
  flags: {},
  run: (ctx) => runAuthorIdentity(ctx, 'author.address'),
};

export { authorSafeSalt };
