// ============================================================================
// s2s publication update — repin the config of the active publication.
//
// The publication's content config names its templates, assets and mapping.
// Rebuilding it from the GitHub repo and writing the new CID into the `config`
// record is a config-only refresh: no manifest pin is moved and no note is
// published. The record lives on the publication's records module, which is
// onlySafe, so the write is one userOp from the publication Safe through the
// base runner — the same runner `manifest set` uses.
//
// The existing config is loaded before the build, so a config edited by hand
// survives the refresh: the builders merge onto it rather than replacing it.
// An empty record is legal — a publication created without a rendered config
// has none yet — and a fresh config is built, with a warning so the run says
// which case it is. When the rebuilt CID equals the one already on chain the
// run sends nothing and reports `changed: false`.
//
// The store's `configCid` is kept in step after the chain write, but a store
// failure is a warning, never a failed command: the chain is the truth, and
// the row is a cache of it.
//
// Build and pinning are seamed, so a test never reaches GitHub, IPFS or a
// bundler.
// ============================================================================

import type { Address } from 'viem';

import {
  AssetsBuilder,
  ConfigBuilder,
  parseGitHubUrl,
  resolvePublicationModules,
  resolvePublicationSafe,
  subdomainOf,
} from '@s2s/soul2soul-shared';
import { S2SRecordsModuleV0_1 } from '@s2s/publication-contracts';

import { flagString, type ParsedArgs } from '../lib/args';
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

/** The records key that names the publication's content config. */
const CONFIG_KEY = 'config';

/** A publication resolved on chain, with the module the config lives on. */
interface ResolvedTarget {
  name: string;
  safe: Address;
  records: Address;
}

/** What the asset build is asked for. */
export interface UpdateAssetsInput {
  owner: string;
  repo: string;
  branch: string;
  name: string;
  safe: Address;
  currentConfig?: string;
}

/** What the config build is asked for. */
export interface UpdateConfigInput extends UpdateAssetsInput {
  assetsCid: string;
  commitSha: string;
}

/** The chain and build work a run needs, exposed so tests reach no network. */
export interface PublicationUpdateSeams extends PublicationRunnerSeams {
  resolveSafe: (
    l1: CliContext['l1'],
    ensRegistry: Address,
    subdomain: string,
  ) => Promise<{ address: Address }>;
  resolveModules: (
    l2: CliContext['l2'],
    safe: Address,
  ) => Promise<{ configModule: Address | undefined; publicationModule: Address | undefined }>;
  buildAssets: (
    ctx: CliContext,
    input: UpdateAssetsInput,
  ) => Promise<{ cid: string; commitSha: string }>;
  buildConfig: (ctx: CliContext, input: UpdateConfigInput) => Promise<{ cid: string }>;
}

const defaultSeams: PublicationUpdateSeams = {
  resolveSafe: resolvePublicationSafe,
  resolveModules: resolvePublicationModules,
  buildAssets: (ctx, input) =>
    new AssetsBuilder(ctx.ipfs, ctx.config.github.token ?? '').buildAssets(
      input.owner,
      input.repo,
      input.branch,
      input.name,
      input.safe,
      input.currentConfig,
    ),
  buildConfig: (ctx, input) =>
    new ConfigBuilder(ctx.ipfs, ctx.config.github.token ?? '').buildConfig(
      input.owner,
      input.repo,
      input.branch,
      input.name,
      input.safe,
      input.assetsCid,
      input.currentConfig,
      undefined,
      undefined,
      input.commitSha,
    ),
  ...defaultPublicationRunnerSeams,
};

/** One key per line, labels aligned to `LABEL_WIDTH`. */
function block(lines: [string, string][]): string {
  return lines.map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)} : ${value}`).join('\n');
}

/** Resolve the name to the Safe and the records module the config lives on. */
async function resolveTarget(
  ctx: CliContext,
  name: string,
  seams: PublicationUpdateSeams,
): Promise<ResolvedTarget> {
  const { address } = await seams.resolveSafe(ctx.l1, ctx.ensRegistry, subdomainOf(name));
  const { configModule } = await seams.resolveModules(ctx.l2, address);
  if (!configModule) {
    throw new CliError(
      `no records module found on Safe ${address} (${name}) — is the publication created and its modules enabled?`,
      1,
      'records_module_missing',
    );
  }
  return { name, safe: address, records: configModule };
}

/**
 * Read one record off the records module. The value itself is returned, but an
 * array wrapper is tolerated for the same reason `manifest get` tolerates it:
 * destructuring a bare string yields its first character.
 */
async function readRecord(
  ctx: CliContext,
  records: Address,
  key: string,
): Promise<string | undefined> {
  const answer = (await ctx.l2.readContract({
    address: records,
    abi: S2SRecordsModuleV0_1,
    functionName: 'getRecord',
    args: [key],
  })) as unknown;
  const value = (Array.isArray(answer) ? answer[0] : answer) as unknown;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** A repo/branch record is a fallback, never a reason to fail: unreadable is empty. */
async function readFallback(ctx: CliContext, records: Address, key: string): Promise<string | undefined> {
  try {
    return await readRecord(ctx, records, key);
  } catch {
    return undefined;
  }
}

/** Keep the store's cached CID in step without making a local write fatal. */
function rememberConfig(ctx: CliContext, name: string, configCid: string): void {
  try {
    const row = findPublication(readPublications(), name);
    if (!row || row.configCid === configCid) return;
    upsertPublication({ ...row, configCid });
  } catch (error) {
    ctx.out.warn(
      `the config was updated on chain, but the publications store was not: ${errorText(error)}`,
    );
  }
}

/** `s2s publication update` — rebuild and repin the content config. */
async function runUpdate(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationUpdateSeams,
): Promise<void> {
  const target = await resolveTarget(ctx, targetName(args), seams);

  let currentConfig: string | undefined;
  try {
    currentConfig = await readRecord(ctx, target.records, CONFIG_KEY);
  } catch (error) {
    throw new CliError(
      `could not read the config record from records module ${target.records} (${target.name}): ${errorText(error)}`,
      1,
      'config_unreadable',
    );
  }
  if (currentConfig === undefined) {
    ctx.out.warn(
      `publication ${target.name} has no config record on ${target.records} — building a fresh one`,
    );
  }

  const row = findPublication(readPublications(), target.name);

  const flagRepo = flagString(args.flags, 'repo')?.trim();
  const repoSource = flagRepo || row?.repo?.trim() || (await readFallback(ctx, target.records, 'repo'));
  if (!repoSource) {
    throw new UsageError(
      'cannot determine the source repo — pass --repo <owner/repo> or record the repo on the publication',
    );
  }

  const repoUrl = repoSource.includes('github.com/')
    ? repoSource
    : `https://github.com/${repoSource}`;
  let parsed: { owner: string; repo: string; branch: string };
  try {
    parsed = parseGitHubUrl(repoUrl);
  } catch {
    throw new UsageError(
      `invalid source repo '${repoSource}': expected <owner/repo> or a github.com/<owner>/<repo> URL`,
    );
  }

  const flagBranch = flagString(args.flags, 'branch')?.trim();
  let branch = flagBranch;
  if (branch === undefined) {
    branch = row ? row.branch.trim() : await readFallback(ctx, target.records, 'branch');
  }
  // An empty stored branch is the repo default, recorded as such at creation.
  if (!branch) branch = parsed.branch;

  const assets = await seams.buildAssets(ctx, {
    owner: parsed.owner,
    repo: parsed.repo,
    branch,
    name: target.name,
    safe: target.safe,
    ...(currentConfig === undefined ? {} : { currentConfig }),
  });
  const config = await seams.buildConfig(ctx, {
    owner: parsed.owner,
    repo: parsed.repo,
    branch,
    name: target.name,
    safe: target.safe,
    assetsCid: assets.cid,
    commitSha: assets.commitSha,
    ...(currentConfig === undefined ? {} : { currentConfig }),
  });
  const configCid = config.cid;

  const payload = {
    action: 'publication.update',
    name: target.name,
    safe: target.safe,
    recordsModule: target.records,
    repo: repoSource,
    branch,
    configCid,
    previousConfigCid: currentConfig ?? null,
  };

  if (configCid === currentConfig) {
    rememberConfig(ctx, target.name, configCid);
    out(ctx, { ...payload, changed: false }, [
      ['publication', target.name],
      ['repo', repoSource],
      ['branch', branch],
      ['config', `${configCid} (unchanged)`],
    ]);
    return;
  }

  // One userOp from the publication Safe, through the same runner `manifest
  // set` uses. The hash is reported only when the runner answered one.
  const runner = await openPublicationRunner(ctx, target.safe, seams, 'publication update');
  const hash = (await runner.genericTx(
    target.records,
    JSON.stringify(S2SRecordsModuleV0_1),
    'setRecord',
    [CONFIG_KEY, configCid],
    false,
  )) as string | undefined;

  let written: string | undefined;
  try {
    written = await readRecord(ctx, target.records, CONFIG_KEY);
  } catch {
    written = undefined;
  }
  if (written !== configCid) {
    throw new CliError(
      `the config did not land: records module ${target.records} reads ${written === undefined ? 'no config' : `'${written}'`}, not '${configCid}'`,
      1,
      'config_not_written',
    );
  }

  rememberConfig(ctx, target.name, configCid);

  const lines: [string, string][] = [
    ['publication', target.name],
    ['repo', repoSource],
    ['branch', branch],
    ['config', `${configCid} (was ${currentConfig ?? 'none'})`],
  ];
  if (typeof hash === 'string' && hash.trim() !== '') lines.push(['tx', hash]);
  out(ctx, { ...payload, changed: true, ...(hash ? { txHash: hash } : {}) }, lines);
}

/** Emit the result, human block prepended by one indented header line. */
function out(
  ctx: CliContext,
  data: Record<string, unknown>,
  lines: [string, string][],
): void {
  ctx.out.result(data, block(lines));
}

export const publicationUpdate: CommandSpec = {
  name: 'update',
  summary: 'Rebuild the publication content config and repin its `config` record.',
  params: '',
  detail:
    'Templates, assets and mapping are rebuilt from the repo; the config CID is written on the records module by the publication Safe.',
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'target publication (default: the single recorded publication)',
    },
    repo: {
      type: 'string',
      value: '<owner/repo>',
      summary: 'GitHub repo to rebuild from (default: the recorded repo)',
    },
    branch: { type: 'string', value: '<branch>', summary: 'branch to rebuild from' },
  },
  async run(ctx, args) {
    await runPublicationUpdate(ctx, args, defaultSeams);
  },
};

/** The test seam: the same run, with the chain and build work supplied. */
export function runPublicationUpdate(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationUpdateSeams,
): Promise<void> {
  return runUpdate(ctx, args, seams);
}
