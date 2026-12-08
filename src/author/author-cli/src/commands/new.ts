// ============================================================================
// s2s publication new <name> — create a twin L1+L2 publication Safe + ENS.
//
// Runs one kind-factory flow (core/publication-create): register the ENS
// subdomain on L1, create the records and publication modules on L2 through
// the one V0_1 factory, enable both, build the content, write the records, add
// the extra owners, then file the row in the publications store.
//
// Two blank-slate host differences remain:
//   1. The Safe is an ERC-4337 smart account (permissionless + Pimlico
//      bundler/paymaster, all HTTP) — AD-1.
//   2. createFeed is a stub returning a zero address (Lens is not wired into
//      the headless CLI; documented follow-up).
// Requires a dev repository: --repo <owner/repo>, or the answer on a TTY
// (enter takes the website-starter). The render branch is asked next,
// defaulting to the repo's own branch (demo for the starter). A bundler URL
// (S2S_BUNDLER_URL) is required as well.
// ============================================================================

import { mainnet, base } from 'viem/chains';
import type { Hex } from 'viem';

import { createSafeRunner } from '../adapters/tx-runner';
import { flagList, flagString, type ParsedArgs } from '../lib/args';
import { UsageError } from '../lib/errors';
import { isInteractive, prompt } from '../lib/prompt';
import { resolveBranchAnswer, resolveRepoAnswer, validateRepoFlag } from '../lib/publication-prompt';
import type { CommandSpec } from '../lib/command';
import type { CliContext } from '../core/context';
import { authorSafeState } from '../core/author-safe';
import { bundlerEndpoints } from '../core/config';
import { createPublication } from '../core/publication-create';
import {
  upsertPublication,
  findPublication,
  readPublications,
  type PublicationRecord,
} from '../core/publications';

const ENS_SUFFIX = '.soul2soul.eth';

export const newPublication: CommandSpec = {
  name: 'new',
  summary: 'Create a new publication (twin L1+L2 Safes + ENS subdomain + modules).',
  params: '<name>',
  flags: {
    repo: {
      type: 'string',
      value: '<owner/repo>',
      summary: 'GitHub repo the publication renders from',
    },
    branch: { type: 'string', value: '<branch>', summary: 'branch to render from' },
    author: {
      type: 'string',
      value: '<addr>',
      repeatable: true,
      summary: 'author Safe address (repeatable, or comma-separated)',
    },
    owner: {
      type: 'string',
      value: '<addr>',
      repeatable: true,
      summary: 'publication Safe owner (repeatable; defaults to the author Safe)',
    },
  },
  validate(args) {
    validateRepoFlag(flagString(args.flags, 'repo'));
  },
  async run(ctx, args) {
    const name = requireName(args);
    const answers = {
      ask: (question: string) => prompt(question),
      interactive: isInteractive(),
    };
    const resolvedRepo = await resolveRepoAnswer({
      flag: flagString(args.flags, 'repo'),
      ...answers,
    });
    const branch = await resolveBranchAnswer(resolvedRepo, {
      flag: flagString(args.flags, 'branch'),
      ...answers,
    });
    const repo = resolvedRepo.repo;
    const authors = flagList(args.flags, 'author');
    const owners = flagList(args.flags, 'owner');
    // The EntryPoint version picks the Safe4337Module inside each Safe's
    // initializer — i.e. it is part of the Safe's address. 0.6 is only sane
    // for a bundler that cannot speak 0.7, and the plugin would then get a
    // different publication Safe, so say so out loud.
    if (ctx.config.entryPoint !== '0.7') {
      ctx.out.warn(
        `entryPoint ${ctx.config.entryPoint} — the publication Safes will not match the plugin (which pins 0.7)`,
      );
    }

    // Endpoints are per-chain and come from bundler.url / paymaster.url or the
    // live gateway session.
    const l1Endpoints = bundlerEndpoints(ctx.config, mainnet.id);
    const l2Endpoints = bundlerEndpoints(ctx.config, base.id);
    if (!l1Endpoints || !l2Endpoints) {
      throw new Error(
        '`new` needs an ERC-4337 bundler — set bundler.url (S2S_BUNDLER_URL) or run `s2s support request`.',
      );
    }

    const l1Rpc = ctx.rpcs.L1[0];
    const l2Rpc = ctx.rpcs.L2[0];
    if (!l1Rpc || !l2Rpc) throw new Error('missing L1/L2 RPC endpoints');

    // The author id is the author Safe (mirrors 0xobsidian's `user.safe`, which
    // neutralpress' new-publication modal pre-fills as the default author).
    const author = await authorSafeState(ctx);
    ctx.out.log(`creating publication ${name} (author ${author.address})…`);

    const safeVersion: '1.4.1' | '1.5.0' = '1.4.1';
    const l1Runner = await createSafeRunner({
      chain: mainnet,
      rpcUrl: l1Rpc,
      privateKey: requirePrivateKey(ctx),
      bundlerUrl: l1Endpoints.bundlerUrl,
      paymasterUrl: l1Endpoints.paymasterUrl,
      entryPointVersion: ctx.config.entryPoint,
      safeVersion,
    });
    const l2Runner = await createSafeRunner({
      chain: base,
      rpcUrl: l2Rpc,
      privateKey: requirePrivateKey(ctx),
      bundlerUrl: l2Endpoints.bundlerUrl,
      paymasterUrl: l2Endpoints.paymasterUrl,
      entryPointVersion: ctx.config.entryPoint,
      safeVersion,
    });

    // No --owner means the author Safe owns the publication Safe: the default
    // shape is EOA -> author Safe -> publication Safe.
    const extraOwners = owners.length > 0 ? owners : [author.address];

    const created = await createPublication(
      {
        runners: { l1: l1Runner, l2: l2Runner },
        privateKey: requirePrivateKey(ctx),
        factory: ctx.protocolInfo.publicationFactory as `0x${string}`,
        ensRegistry: ctx.protocolInfo.ensRegistry as `0x${string}`,
        ipfs: ctx.ipfs,
        githubToken: ctx.config.github.token ?? '',
        createFeed: createFeedStub,
      },
      {
        name,
        authors: authors.length > 0 ? authors : [author.address],
        repo,
        branch,
        owners: extraOwners,
      },
    );

    const existing = findPublication(readPublications(), name);
    if (existing) {
      ctx.out.warn(`publications store already has a row for ${existing.name} — replacing it`);
    }

    const record: PublicationRecord = {
      name: created.name,
      safe: created.safe,
      recordsModule: created.recordsModule,
      publicationModule: created.publicationModule,
      authors: created.authors,
      owners: created.owners,
      repo: created.repo,
      branch: created.branch,
      configCid: created.configCid,
      feed: created.feed,
      createdAt: new Date().toISOString(),
    };
    const storePath = upsertPublication(record);

    ctx.out.result(
      {
        action: 'new',
        name,
        safeAddress: created.safe,
        configCid: created.configCid,
        owners: created.owners.l2,
        authors: created.authors,
        devRepository: created.repo,
        branch: created.branch,
        feed: created.feed,
      },
      [
        `Created publication ${name}`,
        `  safe (L1=L2) : ${created.safe}`,
        `  config       : ${created.configCid}`,
        `  feed         : ${created.feed}`,
        `  store        : ${storePath}`,
      ].join('\n'),
    );
  },
};

// ===========================================================================
// Helpers
// ===========================================================================

function requireName(args: ParsedArgs): string {
  const raw = args.positionals[0];
  if (!raw) throw new UsageError('missing required argument: <name> (publication name)');
  const name = raw.includes('.') ? raw : `${raw}${ENS_SUFFIX}`;
  if (!name.endsWith(ENS_SUFFIX)) {
    throw new UsageError(`publication name must be under ${ENS_SUFFIX}`);
  }
  return name;
}

function requirePrivateKey(ctx: CliContext): Hex {
  if (!ctx.config.privateKey) {
    throw new Error('missing required setting S2S_PRIVATE_KEY');
  }
  return ctx.config.privateKey as Hex;
}

/**
 * Lens feed creation is not wired into the headless CLI (the browser/obsidian
 * hosts talk to a Lens-compatible API with the owner session). The Safe is
 * created without a feed record; the zero address marks it explicitly.
 */
async function createFeedStub(_name: string, _desc: string, _safeAddr: string): Promise<string> {
  return await Promise.resolve('0x0000000000000000000000000000000000000000');
}
