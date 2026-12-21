// ============================================================================
// s2s publication new <name> — create a twin L1+L2 publication Safe + ENS.
//
// Runs one kind-factory flow (core/publication-create): register the ENS
// subdomain on L1, create the records and publication modules on L2 through
// the one V0_1 factory, enable both, build the content, write the records, add
// the extra owners, file the row in the publications store, and render the
// starter homepage (`init`) so the publication ends with a site root.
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
//
// `--supported` inverts that last requirement: the gateway is asked for a
// paymaster session for the new publication Safe on each chain, and the create
// runs through those sessions. The author's stored session is not reused (it is
// bound to the author Safe, not this one) and not overwritten: these sessions
// are minted, used through the runners, and discarded. A refused signup is
// fatal before the first userOp, because a create that silently fell back to an
// unsponsored endpoint would fail later as `sender mismatch`.
// ============================================================================

import { mainnet, base } from 'viem/chains';
import type { Hex } from 'viem';

import { createSafeRunner } from '../adapters/tx-runner';
import { flagBool, flagList, flagString, type ParsedArgs } from '../lib/args';
import { CliError, UsageError, describeError } from '../lib/errors';
import { isInteractive, prompt } from '../lib/prompt';
import {
  resolveBranchAnswer,
  resolveRepoAnswer,
  validateRepoFlag,
} from '../lib/publication-prompt';
import type { CommandSpec } from '../lib/command';
import type { CliContext } from '../core/context';
import { authorSafeState } from '../core/author-safe';
import { bundlerEndpoints } from '../core/config';
import { gatewayPimlicoUrlFrom } from '../core/gateway';
import { normalizeSupportOrigin, requestSupport } from '../core/support';
import { createPublication } from '../core/publication-create';
import { renderStarterHome } from '../core/starter-home';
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
    supported: {
      type: 'boolean',
      summary: 'ask the gateway for a session for the new publication Safe, then create through it',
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
    // initializer — i.e. it is part of the Safe's address. Safe 1.5.0 ships a
    // 0.7 module only, so a 0.6 bundler cannot host a new publication Safe at
    // all: refuse before any address is predicted or sent.
    if (ctx.config.entryPoint !== '0.7') {
      throw new UsageError(
        `entryPoint ${ctx.config.entryPoint} cannot host a Safe 1.5.0 publication Safe (it has a 0.7 Safe4337Module only) — set entryPoint 0.7 [safe_version_entry_point]`,
      );
    }

    // Endpoints are per-chain and come from bundler.url / paymaster.url or the
    // live gateway session. `--supported` is the opposite shape: it mints a
    // session for the publication Safe itself, which does not exist until the
    // twin Safes are predicted, so both roles come from the gateway origin and
    // explicit endpoints are overridden — a create that mixed the author's
    // session with the publication Safe is the `sender mismatch` this flag
    // exists to avoid.
    const supported = flagBool(args.flags, 'supported');
    const gatewayOrigin = supported ? supportOrigin(ctx) : undefined;
    const l1Endpoints = gatewayOrigin
      ? pimlicoOnly(gatewayOrigin, mainnet.id)
      : bundlerEndpoints(ctx.config, mainnet.id);
    const l2Endpoints = gatewayOrigin
      ? pimlicoOnly(gatewayOrigin, base.id)
      : bundlerEndpoints(ctx.config, base.id);
    if (!l1Endpoints || !l2Endpoints) {
      throw new Error(
        '`new` needs an ERC-4337 bundler — set bundler.url (S2S_BUNDLER_URL) or run `s2s support request` (or pass `--supported` with a gateway.url).',
      );
    }

    const l1Rpc = ctx.rpcs.L1[0];
    const l2Rpc = ctx.rpcs.L2[0];
    if (!l1Rpc || !l2Rpc) throw new Error('missing L1/L2 RPC endpoints');

    // The author id is the author Safe (mirrors 0xobsidian's `user.safe`, which
    // neutralpress' new-publication modal pre-fills as the default author).
    const author = await authorSafeState(ctx);
    ctx.out.log(`creating publication ${name} (author ${author.address})…`);

    const safeVersion: '1.5.0' = '1.5.0';
    const privateKey = requirePrivateKey(ctx);
    const l1Runner = await createSafeRunner({
      chain: mainnet,
      rpcUrl: l1Rpc,
      privateKey,
      bundlerUrl: l1Endpoints.bundlerUrl,
      paymasterUrl: l1Endpoints.paymasterUrl,
      entryPointVersion: ctx.config.entryPoint,
      safeVersion,
    });
    const l2Runner = await createSafeRunner({
      chain: base,
      rpcUrl: l2Rpc,
      privateKey,
      bundlerUrl: l2Endpoints.bundlerUrl,
      paymasterUrl: l2Endpoints.paymasterUrl,
      entryPointVersion: ctx.config.entryPoint,
      safeVersion,
    });

    if (supported && gatewayOrigin !== undefined) {
      // The signup needs the address, so predict first — and both twins must
      // agree before a session is minted, or the create would be signed by a
      // Safe that only one chain knows.
      const salt = 'publication_safe_' + name;
      const safeL1 = await l1Runner.connectToFreshSafe(salt);
      const safeL2 = await l2Runner.connectToFreshSafe(salt);
      if (safeL1.toLowerCase() !== safeL2.toLowerCase()) {
        throw new CliError(
          `twin Safes differ for ${name}: L1 ${safeL1}, L2 ${safeL2}`,
          1,
          'twin_safe_mismatch',
        );
      }
      // One session per chain, minted for the publication Safe. The author's
      // stored session stays untouched: nothing here is stored, and the bearer
      // is set on these runners only, where an explicit header beats the
      // process-wide author token.
      const l1Session = await signupForChain(
        privateKey,
        safeL1 as `0x${string}`,
        gatewayOrigin,
        mainnet.id,
      );
      const l2Session = await signupForChain(
        privateKey,
        safeL2 as `0x${string}`,
        gatewayOrigin,
        base.id,
      );
      l1Runner.setAuthorization(l1Session.token);
      l2Runner.setAuthorization(l2Session.token);
    }

    // No --owner means the author Safe owns the publication Safe: the default
    // shape is EOA -> author Safe -> publication Safe.
    const extraOwners = owners.length > 0 ? owners : [author.address];

    const created = await createPublication(
      {
        runners: { l1: l1Runner, l2: l2Runner },
        privateKey,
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

    let starterHome: Awaited<ReturnType<typeof renderStarterHome>>;
    try {
      starterHome = await renderStarterHome(
        ctx,
        {
          name: created.name,
          safe: created.safe,
          owners: created.owners,
        },
        author,
      );
      if (starterHome.rootTx?.success !== true) {
        throw new CliError(
          'the starter homepage render did not confirm a successful root-CID write',
          1,
          'starter_home_failed',
        );
      }
    } catch (err) {
      const reason = err instanceof CliError ? err.message : describeError(err);
      throw new CliError(
        `publication ${created.name} was created and stored at ${storePath}, but its starter homepage failed: ${reason}`,
        1,
        'starter_home_failed',
      );
    }

    ctx.out.result(
      {
        action: 'new',
        name,
        safeAddress: created.safe,
        configCid: created.configCid,
        rootCid: starterHome.cid,
        owners: created.owners.l2,
        authors: created.authors,
        devRepository: created.repo,
        branch: created.branch,
        feed: created.feed,
        supported,
      },
      [
        `Created publication ${name}`,
        `  safe (L1=L2) : ${created.safe}`,
        ...(supported
          ? [`  support      : session for ${created.safe} on chains ${mainnet.id}, ${base.id}`]
          : []),
        `  config       : ${created.configCid}`,
        `  contenthash  : ${starterHome.cid}`,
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

/** The gateway origin `--supported` mints against; a usage error when absent. */
function supportOrigin(ctx: CliContext): string {
  const raw = ctx.config.gateway.url?.trim() ?? '';
  if (raw === '') {
    throw new UsageError(
      '`--supported` needs gateway.url — run `s2s support request` or `s2s config set gateway.url <origin>`',
    );
  }
  return normalizeSupportOrigin(raw);
}

/** Both ERC-4337 roles on the gateway, for one chain. */
function pimlicoOnly(
  origin: string,
  chainId: number,
): {
  bundlerUrl: string;
  paymasterUrl: string;
} {
  const url = gatewayPimlicoUrlFrom(origin, chainId);
  return { bundlerUrl: url, paymasterUrl: url };
}

/**
 * One paymaster session for the publication Safe on one chain, or a fatal error
 * naming the chain and the gateway's words. Nothing has been written when this
 * throws, so the create has not started.
 */
async function signupForChain(
  privateKey: Hex,
  safe: `0x${string}`,
  origin: string,
  chainId: number,
): Promise<{ token: string }> {
  try {
    return await requestSupport({ privateKey, safe, origin, chainId });
  } catch (err) {
    const reason = err instanceof CliError ? err.message : describeError(err);
    throw new CliError(
      `paymaster signup for ${safe} failed on chain ${String(chainId)}: ${reason}`,
      1,
      'gateway_signup_failed',
    );
  }
}

/**
 * Lens feed creation is not wired into the headless CLI (the browser/obsidian
 * hosts talk to a Lens-compatible API with the owner session). The Safe is
 * created without a feed record; the zero address marks it explicitly.
 */
async function createFeedStub(_name: string, _desc: string, _safeAddr: string): Promise<string> {
  return await Promise.resolve('0x0000000000000000000000000000000000000000');
}
