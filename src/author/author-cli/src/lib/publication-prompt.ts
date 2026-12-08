// ============================================================================
// Answers for `s2s publication new` when the flags are absent.
//
// The command needs a dev repository before it can build anything: the records
// module stores the repo and the render branch. On a terminal it asks for
// both, in that order, using the same stderr prompting style as `setup`. Off a
// terminal it asks nothing: the repo is a usage error and the branch resolves
// from the repo exactly as the answer would.
//
// This module deliberately carries no Safe or runner imports — the answers are
// a canonical repo plus its branch, so the tests can drive them with a fake
// `ask`.
// ============================================================================

import { UsageError } from './errors';

export const MISSING_REPO = 'missing required flag: --repo <owner/repo> (dev repository)';

/** The publication the command offers when the repo question is entered bare. */
export const STARTER_REPO = 'https://github.com/Joera/website-starter';
export const STARTER_BRANCH = 'demo';

/** ctrl-c or a closed stream is not an answer to "which repo?". */
export const ABORTED = 'publication not created';

const STARTER_QUESTION = `  dev repository [${STARTER_REPO}]: `;
const RETRY_QUESTION = `  not a GitHub repository — dev repository [${STARTER_REPO}]: `;
const MAX_BAD_REPO_ANSWERS = 3;

/** A canonical repository URL and the branch its input named, if any. */
export interface RepoAnswer {
  /** `https://github.com/<owner>/<repo>`, never a `/tree/<branch>` suffix. */
  repo: string;
  /** The branch a `/tree/<branch>` input named; seeds the branch question. */
  branch?: string;
}

export interface PublicationAnswerOptions {
  /** The flag, when the caller already has one. A flag always wins. */
  flag?: string;
  /** One question on stderr; `undefined` means no answer (closed, ctrl-c). */
  ask: (question: string) => Promise<string | undefined>;
  /** Both stdin and stderr are a terminal. */
  interactive: boolean;
}

interface ParsedRepo {
  owner: string;
  repo: string;
  branch?: string;
}

const SCP_URL = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i;
const GITHUB_URL =
  /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?(?:\/tree\/([^/\s]+))?$/i;
const BARE_REPO = /^([^/\s]+)\/([^/\s]+?)(?:\.git)?$/;

function usable(owner: string, repo: string): boolean {
  return Boolean(owner && repo) && !/[@:]/.test(owner);
}

/** `owner/repo`, its `.git` form, a scp remote, or a github URL, any host case. */
function parseRepo(value: string): ParsedRepo | undefined {
  const trimmed = value.trim().replace(/\/+$/, '');
  const scp = SCP_URL.exec(trimmed);
  if (scp) {
    const [, owner, repo] = scp;
    if (!owner || !repo || !usable(owner, repo)) return undefined;
    return { owner, repo };
  }
  const url = GITHUB_URL.exec(trimmed);
  if (url) {
    const [, owner, repo, branch] = url;
    if (!owner || !repo || !usable(owner, repo)) return undefined;
    return branch ? { owner, repo, branch } : { owner, repo };
  }
  const bare = BARE_REPO.exec(trimmed);
  if (!bare) return undefined;
  const [, owner, repo] = bare;
  if (!owner || !repo || !usable(owner, repo)) return undefined;
  return { owner, repo };
}

/** One scheme, canonical host; the owner/repo keeps its case, no tree suffix. */
function canonicalRepo(parsed: ParsedRepo): string {
  return `https://github.com/${parsed.owner}/${parsed.repo}`;
}

function asAnswer(parsed: ParsedRepo): RepoAnswer {
  return parsed.branch
    ? { repo: canonicalRepo(parsed), branch: parsed.branch }
    : { repo: canonicalRepo(parsed) };
}

function isStarter(parsed: ParsedRepo): boolean {
  return parsed.owner.toLowerCase() === 'joera' && parsed.repo.toLowerCase() === 'website-starter';
}

/**
 * Validate a `--repo` flag before the context is built. It must parse with the
 * same grammar as an answer, otherwise the Safes and modules would deploy
 * before the failure. `resolveRepoAnswer` then normalizes it.
 */
function invalidRepo(value: string): UsageError {
  return new UsageError(
    `invalid --repo '${value}': expected <owner/repo> or a github.com/<owner>/<repo> URL`,
  );
}

export function validateRepoFlag(flag: string | undefined): void {
  if (flag === undefined) return;
  if (!parseRepo(flag)) throw invalidRepo(flag);
}

/** The branch named in the repo string, else `main`; the starter names `demo`. */
export function repoBranch(repo: string): string {
  const parsed = parseRepo(repo);
  if (!parsed) return 'main';
  if (parsed.branch) return parsed.branch;
  return isStarter(parsed) ? STARTER_BRANCH : 'main';
}

async function askRepo(options: PublicationAnswerOptions): Promise<RepoAnswer> {
  let bad = 0;
  while (bad < MAX_BAD_REPO_ANSWERS) {
    const raw = await options.ask(bad === 0 ? STARTER_QUESTION : RETRY_QUESTION);
    if (raw === undefined) throw new UsageError(ABORTED);
    const answer = raw.trim();
    if (answer.length === 0) return { repo: STARTER_REPO };
    const parsed = parseRepo(answer);
    if (parsed) return asAnswer(parsed);
    bad += 1;
  }
  throw new UsageError('no usable dev repository given (three answers did not parse)');
}

/**
 * The dev repository: the flag when given, otherwise asked on a TTY, with
 * the starter shown as the suggested answer (enter takes it). Three answers
 * that do not parse is its own usage error. Non-TTY has nobody to ask, so it
 * raises the missing-flag error immediately.
 */
export async function resolveRepoAnswer(
  options: PublicationAnswerOptions,
): Promise<RepoAnswer> {
  if (options.flag) {
    const parsed = parseRepo(options.flag);
    if (!parsed) throw invalidRepo(options.flag);
    return asAnswer(parsed);
  }
  if (!options.interactive) throw new UsageError(MISSING_REPO);
  return askRepo(options);
}

/**
 * The render branch: the flag when given, else asked on a TTY with the repo's
 * own branch as the shown default (the starter shows `demo`; enter keeps it).
 * Without a TTY the same default is returned, so a script and a human render
 * the same branch.
 */
export async function resolveBranchAnswer(
  resolved: RepoAnswer,
  options: PublicationAnswerOptions,
): Promise<string> {
  if (options.flag !== undefined) return options.flag;
  const fallback = resolved.branch ?? repoBranch(resolved.repo);
  if (!options.interactive) return fallback;
  const raw = await options.ask(`  render branch [${fallback}]: `);
  if (raw === undefined) throw new UsageError(ABORTED);
  const answer = raw.trim();
  return answer.length > 0 ? answer : fallback;
}
