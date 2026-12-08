// ============================================================================
// s2s publication manifest — read and move a publication's manifest pin.
//
// A release reaches a publication only when that publication's own
// `manifest_version` record moves. Every render reads the record, and a
// publication that pins nothing runs the protocol's live document — so 0.1.4,
// or a dev build like d.0.24, is invisible to a publication until its pin names
// it. The record lives on the publication's records module, which is onlySafe:
// the sender must be the publication Safe, and the author Safe cannot move the
// pin of a Safe it does not own.
//
// `get` is a read: resolve the Safe and its modules, say which version the pin
// names, and ask the manifest module whether it carries that version. A
// publication that pins nothing runs the live document, and `--manifest-version`
// forces a different one for this run, so `document` reads the live version
// from the module rather than reusing the forced snapshot. `set` is the write,
// one userOp from the publication Safe through the base runner. The pin is never
// copied into the publications store: the chain is the truth, and a local copy
// would go stale the moment another owner moved it.
//
// On a gateway-routed setup `set` mints its own session for the publication
// Safe, transient like `new --supported`'s: the stored author session is bound
// to the author Safe, and a userOp from the publication Safe through it is
// refused by the paymaster as a sender mismatch.
//
// A pin naming a version the manifest module does not carry is allowed but
// warns at use time, so `set` refuses one unless `--force`: the publication
// would fall back to the live document, and the run says so rather than
// silently pinning a version nothing will ever read.
// ============================================================================

import { base } from 'viem/chains';
import type { Address, Hex } from 'viem';

import {
  getManifest,
  MANIFEST_VERSION_KEY,
  resolvePublicationModules,
  resolvePublicationSafe,
  subdomainOf,
} from '@s2s/soul2soul-shared';
import { S2SRecordsModuleV0_1 } from '@s2s/publication-contracts';

import { createSafeRunner, type SafeRunnerHandle } from '../adapters/tx-runner';
import { flagBool, flagString, type ParsedArgs } from '../lib/args';
import type { CommandSpec } from '../lib/command';
import { CliError, UsageError, errorText } from '../lib/errors';
import type { CliContext } from '../core/context';
import { gatewayPimlicoUrlFrom } from '../core/gateway';
import { normalizeSupportOrigin, requestSupport, type SupportSignupInput } from '../core/support';
import { readPublications } from '../core/publications';

/** The label column width in both human blocks. */
const LABEL_WIDTH = 11;

/** A publication resolved on chain, with the one module the pin lives on. */
interface ResolvedTarget {
  name: string;
  safe: Address;
  records: Address;
}

/** The chain work a run needs, exposed so tests never reach a network. */
export interface PublicationManifestSeams {
  resolveSafe: (
    l1: CliContext['l1'],
    ensRegistry: Address,
    subdomain: string,
  ) => Promise<{ address: Address }>;
  resolveModules: (
    l2: CliContext['l2'],
    safe: Address,
  ) => Promise<{ configModule: Address | undefined; publicationModule: Address | undefined }>;
  /** With no version, the manifest module's live document. */
  getManifest: (l1: CliContext['l1'], l2: CliContext['l2'], version?: string) => Promise<unknown>;
  createRunner: (options: {
    chain: typeof base;
    rpcUrl: string;
    privateKey: Hex;
    bundlerUrl: string;
    paymasterUrl: string | undefined;
    entryPointVersion: '0.6' | '0.7';
    safeVersion: '1.4.1';
    authToken?: string;
  }) => Promise<SafeRunnerHandle>;
  requestSupport: (input: SupportSignupInput) => Promise<{ token: string }>;
}

const defaultSeams: PublicationManifestSeams = {
  resolveSafe: resolvePublicationSafe,
  resolveModules: resolvePublicationModules,
  getManifest,
  createRunner: createSafeRunner,
  requestSupport,
};

/** One key per line, labels aligned to `LABEL_WIDTH`. */
function block(lines: [string, string][]): string {
  return lines.map(([label, value]) => `  ${label.padEnd(LABEL_WIDTH)} : ${value}`).join('\n');
}

/** The publication name: the flag, or the store's single row. */
function targetName(args: ParsedArgs): string {
  const given = flagString(args.flags, 'name')?.trim();
  if (given) return given;

  const rows = Object.values(readPublications().publications);
  if (rows.length === 1) {
    const only = rows[0];
    if (only) return only.name;
  }
  if (rows.length === 0) {
    throw new UsageError(
      'no publications recorded — pass --name <ens> (or create one with `s2s publication new`)',
    );
  }
  throw new UsageError(
    `several publications recorded (${rows.map((row) => row.name).join(', ')}) — pass --name <ens>`,
  );
}

/** Resolve the name to the Safe and the records module the pin lives on. */
async function resolveTarget(
  ctx: CliContext,
  name: string,
  seams: PublicationManifestSeams,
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
 * Read `manifest_version` off the records module. `getRecord` answers the value
 * itself, but an array wrapper is tolerated: destructuring a bare string yields
 * its first character, which is how a pin of `d.0.4` once became `d`.
 */
async function readPin(ctx: CliContext, records: Address): Promise<string | undefined> {
  const answer = (await ctx.l2.readContract({
    address: records,
    abi: S2SRecordsModuleV0_1,
    functionName: 'getRecord',
    args: [MANIFEST_VERSION_KEY],
  })) as unknown;
  const value = (Array.isArray(answer) ? answer[0] : answer) as unknown;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** Whether the manifest module carries `version`; the reason when it does not. */
async function carries(
  ctx: CliContext,
  version: string,
  seams: PublicationManifestSeams,
): Promise<{ readable: boolean; reason?: string }> {
  try {
    await seams.getManifest(ctx.l1, ctx.l2, version);
    return { readable: true };
  } catch (error) {
    return { readable: false, reason: errorText(error) };
  }
}

/**
 * The manifest module's live document, read with no version argument. A read
 * that answers nothing is not a version to print: refuse rather than name the
 * run's forced document as the live one.
 */
async function liveVersion(ctx: CliContext, seams: PublicationManifestSeams): Promise<string> {
  const manifest = (await seams.getManifest(ctx.l1, ctx.l2)) as { version?: unknown } | undefined;
  const version = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  if (version === '') {
    throw new CliError(
      'the manifest module answered no live version — cannot say which document the publication runs',
      1,
      'manifest_unreadable',
    );
  }
  return version;
}

/** `s2s publication manifest get` — the pin and whether it resolves. */
async function runGet(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationManifestSeams,
): Promise<void> {
  const target = await resolveTarget(ctx, targetName(args), seams);

  let pin: string | undefined;
  try {
    pin = await readPin(ctx, target.records);
  } catch {
    // An unreadable record is the same answer as no pin: the publication runs
    // the live document, and nothing downstream needs the record to resolve.
    pin = undefined;
  }

  // `document` is what the publication runs, never what this run was forced
  // to: `--manifest-version` replaces `protocolInfo`, so an unpinned
  // publication under `-v` must read the live document from the module.
  const document =
    pin ??
    (ctx.manifestVersion === undefined
      ? ctx.protocolInfo.version
      : await liveVersion(ctx, seams));
  const { readable } = pin ? await carries(ctx, pin, seams) : { readable: true };

  out(ctx, {
    action: 'publication.manifest',
    name: target.name,
    safe: target.safe,
    recordsModule: target.records,
    version: pin ?? null,
    document,
    readable,
  }, [
    ['publication', target.name],
    ['safe', target.safe],
    ['records', target.records],
    ['manifest', pin ?? '(none — runs the live document)'],
    [
      'document',
      pin === undefined
        ? `${document} — live document`
        : `${document} — ${readable ? 'readable' : 'not carried by the manifest module'}`,
    ],
  ]);
}

/** The version a `set` names, refused before any chain call when unusable. */
function requireVersion(positionals: readonly string[]): string {
  const raw = positionals[1];
  if (raw === undefined || raw.trim() === '') {
    throw new UsageError('missing required argument: <version> (the manifest version to pin)');
  }
  const version = raw.trim();
  if (version.startsWith('-')) {
    throw new UsageError(`invalid manifest version '${raw}' — a version does not start with '-'`);
  }
  return version;
}

/** `s2s publication manifest set <version>` — move the pin. */
async function runSet(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationManifestSeams,
): Promise<void> {
  const version = requireVersion(args.positionals);
  const name = targetName(args);
  const force = flagBool(args.flags, 'force');

  // The pin is allowed even when nothing carries it (a publication warns and
  // falls back at use time), but a run that says nothing about it would look
  // like a working release. Refuse, and let --force take the pin anyway.
  const check = await carries(ctx, version, seams);
  if (!check.readable && !force) {
    throw new CliError(
      `manifest version '${version}' is not carried by the manifest module (${check.reason ?? 'unknown reason'}) — pass --force to pin it anyway; the publication will warn and run the live document`,
      1,
      'manifest_version_unknown',
    );
  }

  const target = await resolveTarget(ctx, name, seams);
  let previous: string | undefined;
  try {
    previous = await readPin(ctx, target.records);
  } catch {
    previous = undefined;
  }

  const payload = {
    action: 'publication.manifest',
    name: target.name,
    safe: target.safe,
    recordsModule: target.records,
    version,
    document: version,
    readable: check.readable,
  };

  if (previous === version) {
    out(ctx, { ...payload, changed: false }, [
      ['publication', target.name],
      ['manifest', `${version} (unchanged)`],
    ]);
    return;
  }

  // Resolve each role on its own: the explicit URL if given, else the
  // configured gateway's Pimlico route. One role's setting never moves the
  // other, and an explicit URL is never overwritten by a fallback. A session
  // is needed only when a resolved role is that route. The stored author bearer
  // is bound to the author Safe, so a userOp from the publication Safe through
  // it is refused as a sender mismatch — the failure `new --supported` avoids.
  const configuredGateway = ctx.config.gateway.url?.trim() ?? '';
  const gatewayOrigin =
    configuredGateway === '' ? undefined : normalizeSupportOrigin(configuredGateway);
  const routedUrl =
    gatewayOrigin === undefined ? undefined : gatewayPimlicoUrlFrom(gatewayOrigin, base.id);
  const bundlerUrl = ctx.config.bundler.url ?? routedUrl;
  const paymasterUrl = ctx.config.paymaster.url ?? routedUrl;
  if (bundlerUrl === undefined) {
    throw new CliError(
      '`manifest set` needs an ERC-4337 bundler — set bundler.url (S2S_BUNDLER_URL) or run `s2s support request`',
      1,
      'bundler_missing',
    );
  }
  const routed =
    routedUrl !== undefined && (bundlerUrl === routedUrl || paymasterUrl === routedUrl);
  const rpcUrl = ctx.rpcs.L2[0];
  if (!rpcUrl) throw new CliError('missing L2 RPC endpoint', 1, 'rpc_missing');
  if (!ctx.config.privateKey) {
    throw new CliError('missing required setting S2S_PRIVATE_KEY', 1, 'private_key_missing');
  }

  // The publication Safe, not the author Safe: minted here and set on this
  // runner only. Nothing is stored, so a later run mints its own.
  const authToken =
    routed && gatewayOrigin !== undefined
      ? await signupForPublication(ctx, target.safe, gatewayOrigin, seams)
      : undefined;

  const runner = await seams.createRunner({
    chain: base,
    rpcUrl,
    privateKey: ctx.config.privateKey as Hex,
    bundlerUrl,
    paymasterUrl,
    entryPointVersion: ctx.config.entryPoint,
    safeVersion: '1.4.1',
    ...(authToken === undefined ? {} : { authToken }),
  });
  await runner.connectToExistingSafe(target.safe);

  // genericTx resolves with the on-chain transaction hash for the Safe runner,
  // but a runner is allowed to answer nothing; the hash is reported, never
  // invented.
  const hash = (await runner.genericTx(
    target.records,
    JSON.stringify(S2SRecordsModuleV0_1),
    'setRecord',
    [MANIFEST_VERSION_KEY, version],
    false,
  )) as string | undefined;

  const written = await readPin(ctx, target.records);
  if (written !== version) {
    throw new CliError(
      `the pin did not land: records module ${target.records} reads ${written === undefined ? 'no version' : `'${written}'`}, not '${version}'`,
      1,
      'manifest_version_not_written',
    );
  }

  const lines: [string, string][] = [
    ['publication', target.name],
    ['manifest', `${version} (was ${previous ?? 'none'})`],
  ];
  if (typeof hash === 'string' && hash.trim() !== '') lines.push(['tx', hash]);
  out(ctx, { ...payload, changed: true, ...(hash ? { txHash: hash } : {}) }, lines);
}

/**
 * A paymaster session for the publication Safe on Base, or a fatal error naming
 * the Safe and the chain. Nothing has been sent when this throws.
 */
async function signupForPublication(
  ctx: CliContext,
  safe: Address,
  origin: string,
  seams: PublicationManifestSeams,
): Promise<string> {
  try {
    const session = await seams.requestSupport({
      privateKey: ctx.config.privateKey as Hex,
      safe,
      origin,
      chainId: base.id,
    });
    return session.token;
  } catch (err) {
    const reason = err instanceof CliError ? err.message : errorText(err);
    throw new CliError(
      `paymaster signup for the publication Safe ${safe} on chain ${String(base.id)} failed: ${reason}`,
      1,
      'gateway_signup_failed',
    );
  }
}

/** Emit the result, human block prepended by one indented header line. */
function out(
  ctx: CliContext,
  data: Record<string, unknown>,
  lines: [string, string][],
): void {
  ctx.out.result(data, block(lines));
}

export const publicationManifest: CommandSpec = {
  name: 'manifest',
  summary: "Read or move a publication's manifest pin (get/set).",
  params: '<get|set> [version]',
  detail:
    'The pin is `manifest_version` on the publication records module; only the publication Safe can write it.',
  flags: {
    name: {
      type: 'string',
      value: '<ens>',
      summary: 'target publication (default: the single recorded publication)',
    },
    force: {
      type: 'boolean',
      summary: 'pin a version even when the manifest module does not carry it',
    },
  },
  async run(ctx, args) {
    await runPublicationManifest(ctx, args, defaultSeams);
  },
};

/** The test seam: the same run, with the chain work supplied by the caller. */
export function runPublicationManifest(
  ctx: CliContext,
  args: ParsedArgs,
  seams: PublicationManifestSeams,
): Promise<void> {
  const subverb = args.positionals[0];
  if (subverb === 'get') return runGet(ctx, args, seams);
  if (subverb === 'set') return runSet(ctx, args, seams);
  return Promise.reject(
    new UsageError(
      subverb === undefined
        ? 'missing required argument: <get|set>'
        : `unknown manifest action '${subverb}' — use get or set`,
    ),
  );
}
