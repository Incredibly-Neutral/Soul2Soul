// ============================================================================
// Command registries: `s2s author <action>`, `s2s publication <action>`,
// `s2s drafts <action>` and `s2s signer <action>`.
//
// `author` has two kinds of action. The author-store actions (new / switch /
// list / rm) run without a `CliContext` — `cli.ts` dispatches them before
// `buildContext`, so they work with no private key, no RPC and no bundler. The
// content actions (upload, publish, …) need the full context.
//
// `signer` is a group of its own, for a key that is one owner of a Safe it did
// not create. Every action is a store command (no context, no bundler): they
// file a key, swap it for another, read a queue, sign a hash and — at most —
// send one plain transaction from the EOA.
// ============================================================================

import type { CommandSpec, StoreCommandSpec } from '../lib/command';
import { upload } from './upload';
import { offer } from './offer';
import { preview } from './preview';
import { publish } from './publish';
import { revoke } from './revoke';
import { newPublication } from './new';
import { publicationManifest } from './publication-manifest';
import { publicationUpdate } from './publication-update';
import { publicationOwners } from './publication-owners';
import {
  publicationAuthorList,
  publicationDevList,
  publicationReviewerList,
} from './publication-lists';
import { publicationAgreed } from './publication-agreed';
// The publication-store table lives in its own module so `cli.ts` (and tests)
// can reach it without the content-command graph.
import { publicationStoreCommands } from './publication-store';
import { publicationPending } from './publication-pending';
import { publicationAccept } from './publication-accept';
import { publicationPublish } from './publication-publish';
import { draftsList } from './drafts-list';
import { draftsAppend } from './drafts-append';
import { draftsLabel } from './drafts-label';
import { draftsFetch } from './drafts-fetch';
import { draftsPull } from './drafts-pull';
import { authorAddress, authorInfo } from './address';
import { authorInit } from './init';
import { authorMigrate } from './migrate';
import { authorUpgrade } from './upgrade';
// The store table lives in its own module so `cli.ts` (and tests) can reach it
// without the content-command graph.
export { authorStoreCommands, findAuthorStoreCommand } from './author-store';
import { authorStoreCommands } from './author-store';
import { signerAdd } from './signer-add';
import { signerRotate } from './signer-rotate';
import { signerQueue } from './signer-queue';
import { signerConfirm } from './signer-confirm';
import { signerPropose } from './signer-propose';
import { worksAppend, worksRead, worksRemove } from './works';
import { treeAdd, treeShow } from './tree';
export { treeAdd, treeShow };

export { worksRead };

/** `s2s author` — content actions on an existing publication. */
export const authorCommands: CommandSpec[] = [
  upload,
  offer,
  preview,
  publish,
  revoke,
  authorInfo,
  // The alias sits beside the command it aliases, so `--help` reads as one
  // identity report with a second name, not two commands.
  authorAddress,
  authorInit,
  authorMigrate,
  authorUpgrade,
];

/**
 * The content verbs that also answer without the `author` prefix:
 * `s2s upload <note>` is the same command as `s2s author upload <note>`.
 * The list sits beside the registry it selects from, so the alias, the top
 * level help and the dispatch cannot drift apart.
 */
export const TOP_LEVEL_CONTENT_VERBS: readonly string[] = [
  'upload',
  'offer',
  'preview',
  'publish',
  'revoke',
];

/** `s2s publication` — publication lifecycle actions that need a context. */
export const publicationCommands: CommandSpec[] = [
  newPublication,
  publicationManifest,
  publicationUpdate,
  publicationOwners,
  publicationAuthorList,
  publicationDevList,
  publicationReviewerList,
  publicationAgreed,
  publicationPending,
  publicationAccept,
  publicationPublish,
];

/**
 * Help order for `s2s publication --help`: the read of what was recorded first,
 * then the create, then the manifest pin, the config update, the owners, the
 * author, dev and reviewer lists, the agreements in force, the pending offers
 * and the accept, then the republish.
 * `list` is a store command, dispatched before `buildContext`.
 */
export const publicationHelpEntries: readonly { name: string; summary: string; params?: string }[] =
  [...publicationStoreCommands, ...publicationCommands];

/**
 * `s2s drafts` — the drafts log on the author Safe: what it holds, the append,
 * and the two reads that turn a row back into a note. `list` first because it is
 * what prints the refs the other three take.
 */
export const draftsCommands: CommandSpec[] = [
  draftsList,
  draftsAppend,
  draftsLabel,
  draftsFetch,
  draftsPull,
];

export function findDraftsCommand(name: string): CommandSpec | undefined {
  return draftsCommands.find((command) => command.name === name);
}

/** Help order for `s2s drafts --help`. */
export const draftsHelpEntries: readonly { name: string; summary: string; params?: string }[] =
  draftsCommands;

/** `s2s signer` — keys filed as owners of a Safe that already exists. */
export const signerCommands: readonly StoreCommandSpec[] = [
  signerAdd,
  signerPropose,
  signerRotate,
  signerQueue,
  signerConfirm,
];

export function findSignerCommand(name: string): StoreCommandSpec | undefined {
  return signerCommands.find((command) => command.name === name);
}

/** Help order for `s2s signer --help`: the actions as a signer meets them. */
export const signerHelpEntries: readonly { name: string; summary: string; params?: string }[] =
  signerCommands;

/** `s2s works` — the author's curated list of published works. */
export const worksCommands: readonly StoreCommandSpec[] = [worksRead, worksRemove];

/** The one works action that needs a `CliContext`, because it renders a note. */
export const worksContentCommands: readonly CommandSpec[] = [worksAppend];

/** Help order for `s2s works --help`: the read first, then the writes. */
export const worksHelpEntries: readonly { name: string; summary: string; params?: string }[] = [
  worksRead,
  worksAppend,
  worksRemove,
];

export function findWorksCommand(name: string): CommandSpec | undefined {
  return worksContentCommands.find((command) => command.name === name);
}

export function findWorksStoreCommand(name: string): StoreCommandSpec | undefined {
  return worksCommands.find((command) => command.name === name);
}

/**
 * Resolve the token after `s2s works`: `list` is the read, and no token is the
 * same read. `append` needs a context; `remove` does not.
 */
export function resolveWorksAction(
  action: string | undefined,
):
  | { kind: 'store'; command: StoreCommandSpec }
  | { kind: 'content'; command: CommandSpec }
  | undefined {
  if (action === undefined || action === 'list') {
    return { kind: 'store', command: worksRead };
  }
  const store = findWorksStoreCommand(action);
  if (store) return { kind: 'store', command: store };
  const content = findWorksCommand(action);
  if (content) return { kind: 'content', command: content };
  return undefined;
}

/** The usage error for a token after `s2s works` that names no action. */
export function worksUnknownActionMessage(action: string): string {
  return `unknown works action '${action}' — expected 'list', 'append' or 'remove'`;
}

/** `s2s tree` — the author tree: `add` uploads/merges leaves, `show` reads it. */
export const treeCommands: readonly StoreCommandSpec[] = [treeShow];

export const treeContentCommands: readonly CommandSpec[] = [treeAdd];

export const treeHelpEntries: readonly { name: string; summary: string; params?: string }[] = [
  treeAdd,
  treeShow,
];

export function findTreeCommand(name: string): CommandSpec | undefined {
  return treeContentCommands.find((command) => command.name === name);
}

export function findTreeStoreCommand(name: string): StoreCommandSpec | undefined {
  return treeCommands.find((command) => command.name === name);
}

/** Resolve the action after `s2s tree`: `show` needs no context, `add` does. */
export function resolveTreeAction(
  action: string | undefined,
):
  | { kind: 'store'; command: StoreCommandSpec }
  | { kind: 'content'; command: CommandSpec }
  | undefined {
  const store = action === undefined ? undefined : findTreeStoreCommand(action);
  if (store) return { kind: 'store', command: store };
  const content = action === undefined ? undefined : findTreeCommand(action);
  if (content) return { kind: 'content', command: content };
  return undefined;
}

/** The usage error for a token after `s2s tree` that names no action. */
export function treeUnknownActionMessage(action: string): string {
  return `unknown tree action '${action}' — expected 'add' or 'show'`;
}

/** Help order for `s2s author --help`: identity first, then content. */
export const authorHelpEntries: readonly { name: string; summary: string; params?: string }[] = [
  ...authorStoreCommands,
  ...authorCommands,
];

export function findAuthorCommand(name: string): CommandSpec | undefined {
  return authorCommands.find((command) => command.name === name);
}

export function findPublicationCommand(name: string): CommandSpec | undefined {
  return publicationCommands.find((command) => command.name === name);
}

// `list` is dispatched before `buildContext`, so its table is exported beside
// the content lookup and not folded into it.
export { publicationStoreCommands, findPublicationStoreCommand } from './publication-store';
