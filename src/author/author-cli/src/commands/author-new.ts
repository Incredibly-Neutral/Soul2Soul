// ============================================================================
// s2s author new <name> — file a new author identity in the store.
//
//   s2s author new zomi                       # generate a fresh key (BIP39 phrase)
//   echo 0x… | s2s author new zomi            # key piped on stdin
//   s2s author new zomi --key 0x…             # key given on the command line
//   s2s author new zomi --mnemonic "word …"   # restore from a BIP39 phrase
//
// The name is the author's handle: it is validated as one before anything is
// written, and the same string is registered in the registry after the install.
// There is no second spelling and no `--handle`.
//
// With no key anywhere, a 12-word BIP39 phrase is generated and the key is
// derived from it at the standard `m/44'/60'/0'/0/0` path: the common case is
// "give me an identity", not "I have a key to file", and a phrase is what a
// person can write down and any wallet can import. The store keeps the derived
// key only — every other layer (env, project config, signing) speaks keys, so a
// phrase in the file would be a second secret protecting the same thing. A
// generated phrase is printed once, in both modes; the store is its only other
// copy.
//
// The key is the Safe's owner, not the author id: the author id is the
// counterfactual Safe (`s2s_${eoa}` salt). Its address is predicted here when
// an L2 RPC is configured, and stored — so `author list` can show the identity
// without an RPC read. No RPC (or a failed read) is a warning, not a failure:
// the key is the thing that cannot be recovered later, the Safe can be derived
// again at any time by `author address`.
//
// A new author is not usable until the author contracts sit on its Safe, so the
// last step deploys the Safe and installs them (the drafts module, then the
// protocol's records module, which holds the bio only). It does not install the
// owner-history module or a guard: a Safe that already carries them keeps them
// and they are reported, and a fresh one carries neither. It runs strictly
// AFTER the key is filed: the store order is unchanged, and every
// failure here is a warning naming the recovery (`s2s author init`). With
// `--supported` the paymaster signup comes first, so the deploy itself is the
// first sponsored userOp. A Safe this
// run cannot install on — its owners are not solely the filed key, or a self-call
// is still outstanding — leaves the install as a `pending-safe` transaction its
// owners must propose, reported with the reason core returns.
//
// A new author becomes the active one — adding an identity is a switch.
// Runs without `buildContext`: no Lit keys, no publication, no bundler.
// ============================================================================

import { readFileSync } from 'node:fs';

import type { Address, Hex } from 'viem';
import { bytesToHex } from 'viem';
import { english, generateMnemonic, mnemonicToAccount } from 'viem/accounts';

import type { ParsedArgs } from '../lib/args';
import { flagBool, flagString } from '../lib/args';
import type { StoreCommandSpec } from '../lib/command';
import { UsageError, describeError } from '../lib/errors';
import type { CliOut } from '../lib/out';
import {
  addAuthor,
  authorEoa,
  authorsFilePath,
  markAuthorSupported,
  readAuthors,
  rememberAuthorContracts,
  writeAuthors,
  writeBackAuthorSafe,
} from '../core/authors';
import { predictAuthorSafe } from '../core/author-safe';
import {
  authorContractsFactory,
  installAuthorContracts,
  type InstallState,
} from '../core/author-contracts';
import { registerOnInstall, handleRuleViolation } from '../core/author-registry';
import { buildRpcEndpoints } from '../adapters/rpc';
import { hexKey, loadConfig, type CliConfig } from '../core/config';
import { prepareGateway, requestSupport, storeSupportSession } from '../core/support';

/** The key piped on stdin, when stdin is not a terminal (`echo 0x… | s2s …`). */
function stdinKey(): string | undefined {
  if (process.stdin.isTTY) return undefined;
  try {
    const raw = readFileSync(0, 'utf8').trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** A BIP39 phrase and the account it derives, at the standard HD path. */
function fromMnemonic(mnemonic: string): { privateKey: string; mnemonic: string } {
  const phrase = mnemonic.trim().split(/\s+/).join(' ');
  let key: Uint8Array | null;
  try {
    key = mnemonicToAccount(phrase).getHdKey().privateKey;
  } catch (err) {
    throw new UsageError(
      `invalid mnemonic — expected a BIP39 phrase (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (!key) {
    throw new UsageError("invalid mnemonic — the phrase derives no key at m/44'/60'/0'/0/0");
  }
  return { privateKey: bytesToHex(key), mnemonic: phrase };
}

/** Anything that is not a single hex word is treated as a phrase candidate. */
function looksLikePhrase(input: string): boolean {
  return !/^0x[0-9a-fA-F]*$/.test(input.trim());
}

export interface KeySource {
  privateKey: string;
  /** The phrase the key came from: generated, or restored from an existing one. */
  mnemonic?: string;
  /** True only when this run made the phrase — the caller should show it once. */
  generated: boolean;
}

/**
 * Where the key comes from: `--key`, else `--mnemonic`, else stdin (a hex key
 * or a phrase, told apart by shape), else a freshly generated phrase. Split out
 * — with every source injectable — so the paths that would otherwise read fd 0
 * or the CSPRNG are testable.
 */
export function resolveKeySource(
  flags: Record<string, string | boolean>,
  sources: {
    stdin?: () => string | undefined;
    phrase?: () => string;
  } = {},
): KeySource {
  const explicitKey = flagString(flags, 'key');
  if (explicitKey) return { privateKey: explicitKey, generated: false };

  const explicitMnemonic = flagString(flags, 'mnemonic');
  if (explicitMnemonic) return { ...fromMnemonic(explicitMnemonic), generated: false };

  const piped = (sources.stdin ?? stdinKey)();
  if (piped) {
    const text = piped.trim();
    return looksLikePhrase(text)
      ? { ...fromMnemonic(text), generated: false }
      : { privateKey: text, generated: false };
  }

  const phrase = (sources.phrase ?? (() => generateMnemonic(english)))();
  return { ...fromMnemonic(phrase), generated: true };
}

/**
 * The predicted author Safe, or null when it could not be derived. Prediction
 * is a read of the L2 Safe factory, so it needs an RPC endpoint and can fail;
 * neither case may lose the key the user just handed over.
 */
async function predictSafe(
  out: CliOut,
  config: CliConfig,
  privateKey: string,
  eoa: Address,
): Promise<Address | null> {
  // `config.rpc.l2` is already the fully resolved chain (custom endpoints, else
  // public → Alchemy → Infura), the same one `ctx.rpcs.L2` carries.
  const rpcUrl = buildRpcEndpoints(config).L2[0];
  if (!rpcUrl) {
    out.warn(
      'no L2 RPC configured — author Safe not predicted; run `s2s author address` once one is set',
    );
    return null;
  }
  try {
    // Predict for the key being added, not for whatever S2S_PRIVATE_KEY holds:
    // the owner is part of the counterfactual address.
    const prediction = await predictAuthorSafe({ config: { ...config, privateKey }, eoa, rpcUrl });
    return prediction.address;
  } catch (err) {
    out.warn(
      `could not predict the author Safe: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * What the result says about the author contracts, whether or not they landed.
 * Always present, so a script never has to distinguish "absent" from "skipped".
 */
export interface ContractsReport {
  /** The factory the contracts were installed from (null when unreadable). */
  factory: string | null;
  drafts: string | null;
  ownerHistory: string | null;
  guard: string | null;
  /** The generic records module on the Safe, or null when it has none. */
  records: string | null;
  /** Why `records` is null or not yet enabled, when there is a reason. */
  recordsNote?: string;
  /** The handle the Safe holds after the run, or null when it holds none. */
  handle: string | null;
  /** Why `handle` is null or was not registered, when there is a reason. */
  handleNote?: string;
  /** The Safe self-calls the owners must propose to register the handle. */
  handleSafeTxs?: { to: string; data: string }[];
  state: InstallState;
  /** The userOps / txs the install sent. */
  txs: string[];
  /** Why the install is `skipped` or `pending-safe`, as core reported it. */
  note?: string;
  /** The last Safe call the owners must propose (`pending-safe`). */
  safeTx?: { to: string; data: string };
  /** Every Safe call the owners must propose, in order; `safeTx` is the last. */
  safeTxs?: { to: string; data: string }[];
}

/**
 * What the run says about paymaster support. Always present, so a script can
 * tell "not asked for" from "asked for and failed".
 */
export interface SupportReport {
  requested: boolean;
  safe?: string;
  expiresAt?: string;
  note?: string;
}

/** The contracts block for a run that never reached the chain. */
function notInstalled(
  config: CliConfig,
  state: InstallState,
  name: string,
  note?: string,
): ContractsReport {
  let factory: string | null = null;
  try {
    factory = authorContractsFactory(config);
  } catch {
    // An unconfigured factory is reported as unknown, never a failure: the key
    // is already filed and `s2s author init` is the place to fix this.
    factory = null;
  }
  return {
    factory,
    drafts: null,
    ownerHistory: null,
    guard: null,
    records: null,
    handle: null,
    handleNote: `the name '${name}' was not registered: ${note ?? 'the install did not run'}`,
    state,
    txs: [],
    ...(note ? { note } : {}),
  };
}

/**
 * Deploy the author Safe (when needed) and install the author contracts on it.
 * Never throws: a missing RPC, a missing bundler, an undeployed Safe or a chain
 * error all degrade to a warning that names `s2s author init`, because at this
 * point the user's key is safe and nothing here is irreplaceable.
 */
async function installContracts(
  out: CliOut,
  config: CliConfig,
  name: string,
  privateKey: string,
  safe: Address | null,
): Promise<ContractsReport> {
  const rpcUrl = buildRpcEndpoints(config).L2[0];
  if (!rpcUrl) {
    const note = 'no L2 RPC configured';
    out.warn(
      'author contracts not installed — no L2 RPC configured; the key is filed, run `s2s author init` once an L2 RPC is set',
    );
    return notInstalled(config, 'skipped', name, note);
  }
  if (!safe) {
    // The Safe address is unknown, so there is nothing to install on (and no
    // owner to install as). Same recovery as any other skip.
    const note = 'author Safe not predicted';
    out.warn(`author contracts not installed — ${note}; run \`s2s author init\``);
    return notInstalled(config, 'skipped', name, note);
  }

  let report: ContractsReport;
  try {
    const result = await installAuthorContracts({
      // The key just filed, not the active one: `author new` may have been run
      // with S2S_PRIVATE_KEY set to somebody else.
      config: { ...config, privateKey },
      safe,
      rpcUrl,
      privateKey: privateKey as `0x${string}`,
      out,
    });

    if (result.state === 'installed' || result.state === 'already') {
      try {
        // Only a proven install is worth recording; the guard slot, not this row,
        // is the truth. Only the three addresses: the records module is read
        // from the chain (`s2s author bio`), never cached here.
        rememberAuthorContracts(name, {
          drafts: result.drafts,
          ownerHistory: result.ownerHistory,
          guard: result.guard,
          ...(result.guardUnread ? { guardUnread: true } : {}),
        });
      } catch (err) {
        out.warn(
          `could not record the author contracts in the authors file: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      if (result.note) out.warn(result.note);
    } else if (result.state === 'skipped') {
      out.warn(
        `author contracts not installed${result.note ? ` — ${result.note}` : ''}; run \`s2s author init\` to install them`,
      );
    } else {
      // `pending-safe` is not "undeployed": core returns it for a Safe the filed
      // key does not solely own, or a self-call that may have reverted. The note
      // says which, and it must be the thing we print. Only the multisig case
      // carries a call to propose; the others carry none, so promise none.
      const note = result.note ?? 'the Safe owners must enable the drafts module';
      const calls = result.safeTxs?.length ?? (result.safeTx ? 1 : 0);
      out.log(calls > 0 ? `${note} — the calls to propose are below` : note);
    }

    report = {
      factory: result.factory,
      drafts: result.drafts,
      ownerHistory: result.ownerHistory,
      guard: result.guard,
      records: result.records,
      ...(result.recordsNote ? { recordsNote: result.recordsNote } : {}),
      handle: null,
      state: result.state,
      txs: result.txs,
      ...(result.note ? { note: result.note } : {}),
      ...(result.safeTx ? { safeTx: result.safeTx } : {}),
      ...(result.safeTxs ? { safeTxs: result.safeTxs } : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    out.warn(`author contracts not installed: ${message} — run \`s2s author init\` to finish`);
    return notInstalled(config, 'skipped', name, message);
  }

  // The name is the handle, registered only when the Safe holds none. It is an
  // addition after the install, never a new way to fail: its own try means
  // nothing it throws can rewrite a successful install as skipped.
  let handleReport: Awaited<ReturnType<typeof registerOnInstall>>;
  try {
    handleReport = await registerOnInstall({
      config: { ...config, privateKey },
      safe,
      records: report.records === null ? null : (report.records as Address),
      privateKey,
      rpcUrl,
      name,
    });
  } catch (err) {
    handleReport = {
      handle: null,
      handleNote: `the name '${name}' was not registered: ${describeError(err)}`,
    };
  }
  return { ...report, ...handleReport };
}

/**
 * Ask for paymaster support for the key this run just filed, BEFORE the
 * contracts install. A fresh install has no local bundler key, so the deploy
 * is the first sponsored userOp, and the gateway accepts a Safe it has no code for:
 * that userOp is the deployment. A Safe that is already deployed is still
 * owner-checked on every userOp. Never fails `author new`: the key and the Safe
 * are the things that cannot be recovered by a retry, a session can (`s2s
 * support request`), and a failed request only means the install runs direct.
 */
async function requestSupportForAuthor(
  out: CliOut,
  config: CliConfig,
  name: string,
  privateKey: string,
  safe: Address | null,
  requested: boolean,
): Promise<SupportReport> {
  if (!requested) return { requested: false };
  if (!safe) {
    const note = 'the author Safe is unknown';
    out.warn(
      `paymaster support session not requested — ${note}; run \`s2s support request\` once an L2 RPC is set`,
    );
    return { requested: false, note };
  }
  const configured = config.gateway.url?.trim() ?? '';
  if (configured.length === 0) {
    const note = 'no gateway URL configured';
    out.warn(
      `paymaster support session not requested — ${note}; run \`s2s config set gateway.url <origin>\``,
    );
    return { requested: false, note };
  }
  try {
    const session = await requestSupport({
      privateKey: privateKey as Hex,
      safe,
      origin: configured,
    });
    storeSupportSession(session);
    markAuthorSupported(name, true);
    return { requested: true, safe: session.safe, expiresAt: session.expiresAt };
  } catch (err) {
    const note = describeError(err);
    out.warn(`paymaster support session not requested: ${note} — run 's2s support request'`);
    return { requested: false, safe, note };
  }
}

/** The human line for the `support` block, whether or not it was asked for. */
function supportLine(report: SupportReport): string {
  if (report.requested) {
    return `support     : requested for ${report.safe ?? '(unknown Safe)'}, expires ${report.expiresAt ?? '(unknown)'}`;
  }
  return `support     : not requested${report.note ? ` — ${report.note}` : ''}`;
}

/** Every call a multisig's owners must propose, in order. */
function proposedCalls(report: ContractsReport): { to: string; data: string }[] {
  if (report.safeTxs && report.safeTxs.length > 0) return report.safeTxs;
  return report.safeTx ? [report.safeTx] : [];
}

/** The human block for `contracts` — the state, then what it installed. */
function contractsLines(report: ContractsReport): string[] {
  const state =
    report.state === 'installed'
      ? 'installed'
      : report.state === 'already'
        ? 'already installed'
        : report.state === 'pending-safe'
          ? `pending — ${report.note ?? 'the Safe owners must enable the drafts module'}`
          : 'skipped (run `s2s author init`)';
  const lines = [`contracts   : ${state}`];
  if (report.state === 'skipped') return lines;

  lines.push(`factory     : ${report.factory ?? '(unknown)'}`);
  lines.push(`drafts      : ${report.drafts ?? '(none)'}`);
  lines.push(`ownerHistory: ${report.ownerHistory ?? '(none)'}`);
  lines.push(`guard       : ${report.guard ?? '(none)'}`);
  lines.push(`records     : ${report.records ?? '(none)'}`);
  if (report.recordsNote) lines.push(`records note: ${report.recordsNote}`);
  // `installed` / `already` can carry a note too: a guard slot that could not
  // be read is reported as absent, and the note says why.
  if (report.note && report.state !== 'pending-safe') lines.push(`note        : ${report.note}`);
  lines.push(`handle      : ${report.handle ?? '(none)'}`);
  if (report.handleNote) lines.push(`handle note : ${report.handleNote}`);
  for (const [index, call] of (report.handleSafeTxs ?? []).entries()) {
    lines.push(`              propose Safe call ${String(index + 1)} for the handle:`);
    lines.push(`              to   ${call.to}`);
    lines.push(`              data ${call.data}`);
  }
  if (report.txs.length > 0) lines.push(`contract txs: ${report.txs.join(', ')}`);
  const calls = proposedCalls(report);
  if (report.state === 'pending-safe' && calls.length > 0) {
    lines.push('              propose these Safe calls, in this order:');
    for (const [index, call] of calls.entries()) {
      lines.push(`              ${String(index + 1)}. to   ${call.to}`);
      lines.push(`                 data ${call.data}`);
    }
  }
  return lines;
}

export const authorNew: StoreCommandSpec = {
  name: 'new',
  summary: 'Add an author identity (private key + name, which is its handle) and activate it.',
  params: '<name>',
  flags: {
    key: {
      type: 'string',
      summary: 'private key to file (0x…); default: stdin if piped, else a generated phrase',
      value: '<0x…>',
    },
    mnemonic: {
      type: 'string',
      summary: 'BIP39 phrase to restore from (or pipe it on stdin)',
      value: '<words…>',
    },
    supported: {
      type: 'boolean',
      alias: 's',
      summary: 'ask for paymaster support for the new Safe, then install through it',
    },
  },
  async run(out: CliOut, args: ParsedArgs) {
    const name = args.positionals[0];
    if (!name) {
      throw new UsageError('missing required argument: <name>');
    }
    const violation = handleRuleViolation(name);
    if (violation !== null) {
      throw new UsageError(`invalid author name: ${violation}`);
    }

    const source = resolveKeySource(args.flags);
    const privateKey = hexKey(source.privateKey);
    if (privateKey === undefined) {
      throw new UsageError(
        'invalid private key — expected 32 bytes of hex (0x followed by 64 hex chars)',
      );
    }

    // Validate by deriving: this is the same call every signing path makes, so
    // a key that passes here cannot fail later with "expected hex or 32 bytes".
    const eoa = authorEoa(privateKey);
    if (!eoa) {
      throw new UsageError(
        'invalid private key — expected 32 bytes of hex (0x followed by 64 hex chars)',
      );
    }

    const file = authorsFilePath();
    // The key is written first, with no Safe: prediction is a network read, and
    // an interrupted one must not lose the key the user just handed over.
    // `addAuthor` rejects a duplicate name or key before anything is written.
    writeAuthors(addAuthor(readAuthors(file), name, privateKey, null), file);

    const config = loadConfig();
    const safe = await predictSafe(out, config, privateKey, eoa);
    if (safe !== null) writeBackAuthorSafe(name, safe, file);

    // The first load ran while this author still had no Safe, so its session
    // gate could not tell a token minted for another author. Reload for the
    // Safe that was just recorded and force the new identity: with
    // S2S_PRIVATE_KEY set, the reload's author is the env key, so its Safe is
    // still undefined and the gate would accept the old token for the bundler
    // and Filecoin routing. `predictSafe` stays on the first config.
    const forcedInstallConfig = (): CliConfig => ({
      ...loadConfig(process.env),
      privateKey,
      author: { name, safe: safe ?? undefined, source: 'store' },
    });
    let installConfig = forcedInstallConfig();

    // Support is asked for before the install. A fresh install has no local
    // bundler key, so the first Safe deploy has to be sponsored; the gateway
    // accepts a Safe with no code because the first userOp is its deployment. A failed
    // request is a warning, and the install runs direct.
    const support = await requestSupportForAuthor(
      out,
      installConfig,
      name,
      privateKey,
      safe,
      flagBool(args.flags, 'supported'),
    );

    if (support.requested) {
      // The session is stored; preparing it installs the bearer routing for the
      // gateway, and the rebuild picks up both routing and token for the
      // deploy, which is the first userOp the session signs.
      await prepareGateway(out);
      installConfig = forcedInstallConfig();
    }

    // Only now, with the key on disk, the Safe recorded and any session in
    // place, does the install touch the chain — and nothing below may turn this
    // into a failed command.
    const contracts = await installContracts(out, installConfig, name, privateKey, safe);

    out.result(
      {
        action: 'author.new',
        name,
        eoa,
        safe,
        active: true,
        file,
        contracts,
        support,
        // The phrase is echoed when it is the thing to write down; a key the
        // user supplied is already theirs and never comes back at them.
        ...(source.mnemonic ? { mnemonic: source.mnemonic } : {}),
        ...(source.generated ? { privateKey } : {}),
      },
      [
        `author '${name}' created and activated`,
        `eoa         : ${eoa}`,
        `safe        : ${safe ?? '(not predicted — no L2 RPC)'}`,
        ...contractsLines(contracts),
        supportLine(support),
        `store       : ${file}`,
        ...(source.mnemonic
          ? [
              `mnemonic    : ${source.mnemonic}`,
              `              (${source.generated ? 'generated' : 'restored'} — write it down: it restores this author anywhere)`,
            ]
          : []),
      ].join('\n'),
    );
  },
};
