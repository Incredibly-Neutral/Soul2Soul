// ============================================================================
// s2s support — ask the assisted-access gateway for paymaster support.
//
//   s2s support request [--url <origin>]  # sign EIP-712, POST /auth/signup
//   s2s support status                    # url, safe, chain, expiry, marker
//   s2s support logout                    # forget the token, expiry and marker
//
// This group is dispatched before `buildContext`, like `config`: request signs
// with the active author-store key and needs no Lit keys, publication, bundler
// or RPC read. The chain id is Base, the only chain this CLI authors on.
//
// The signup domain deliberately carries no `verifyingContract`: the gateway
// authenticates a Safe owner, not a call to one contract. The token it returns
// is written to the custom config layer (0600) and never printed.
//
// `request` also marks the active stored author as supported, which is what
// lets every later provider command mint the JWT again in the background after
// it expires. `logout` clears both the token and the marker, so the background
// refresh cannot re-mint a session the user asked to drop.
// ============================================================================

import { getAddress, isAddress, type Address, type Hex } from 'viem';

import { SAFE_TX_CHAIN_ID } from '../adapters/safe-tx';
import { activeAuthorRecord, markAuthorSupported, readAuthors } from '../core/authors';
import { loadConfig } from '../core/config';
import { configFilePaths, writeConfigValue } from '../core/configfile';
import { expiryMs } from '../core/gateway';
import { requestSupport, storeSupportSession } from '../core/support';
import {
  commandHelp,
  flagRows,
  flagString,
  GLOBAL_FLAGS,
  type FlagSpec,
  type ParsedArgs,
} from '../lib/args';
import type { StoreCommandSpec } from '../lib/command';
import { UsageError } from '../lib/errors';
import type { CliOut } from '../lib/out';

const URL_FLAG: FlagSpec = {
  type: 'string',
  value: '<origin>',
  summary: 'gateway origin to request support from (default: gateway.url)',
};

/** The active author's key, Safe and pet name: the same store every author command reads. */
function activeAuthor(): { name: string; privateKey: Hex; safe: Address } {
  const active = activeAuthorRecord(readAuthors());
  if (!active) {
    throw new UsageError(
      'no active author — create one with `s2s author new <name>`, or select one with `s2s author switch <name>`',
    );
  }
  if (!active.safe) {
    throw new UsageError(
      `author '${active.name}' has no recorded Safe yet — run \`s2s author address\` to predict it (or \`s2s author init\` to deploy it)`,
    );
  }
  if (!isAddress(active.safe)) {
    throw new UsageError(
      `author '${active.name}' records an invalid Safe address '${active.safe}'`,
    );
  }
  return {
    name: active.name,
    privateKey: active.privateKey as Hex,
    safe: getAddress(active.safe),
  };
}

async function request(out: CliOut, args: ParsedArgs): Promise<void> {
  const { name, privateKey, safe } = activeAuthor();
  const configured = loadConfig().gateway.url;
  const raw = (flagString(args.flags, 'url') ?? configured ?? '').trim();
  if (raw.length === 0) {
    throw new UsageError(
      'no gateway URL — pass `--url <origin>` or store one with `s2s config set gateway.url <origin>`',
    );
  }

  const session = await requestSupport({ privateKey, safe, origin: raw });
  const file = storeSupportSession(session);
  markAuthorSupported(name, true);

  out.result(
    {
      action: 'support.request',
      url: session.url,
      safe: session.safe,
      chainId: session.chainId,
      expiresAt: session.expiresAt,
      supported: true,
    },
    `requested paymaster support from ${session.url} for Safe ${session.safe}\nsession expires ${session.expiresAt}\nstored in ${file}`,
  );
}

function status(out: CliOut): void {
  const { gateway } = loadConfig();
  const active = activeAuthorRecord(readAuthors());
  const url = gateway.url ?? null;
  const safe = gateway.safe ?? null;
  const chainId = gateway.chainId ?? null;
  const expiresAt = gateway.expiresAt ?? null;
  const expires = expiryMs(gateway.expiresAt);
  const expired = gateway.expiresAt === undefined ? null : (expires ?? 0) <= Date.now();
  const supported = active?.supported === true;

  out.result(
    {
      action: 'support.status',
      url,
      safe,
      chainId,
      expiresAt,
      expired,
      supported,
    },
    [
      `gateway:  ${url ?? '(unset)'}`,
      `safe:     ${safe ?? '(none)'}`,
      `chainId:  ${chainId === null ? '(none)' : String(chainId)}`,
      `expires:  ${expiresAt ?? '(none)'}${expired === null ? '' : expired ? ' (expired)' : ' (valid)'}`,
      `supported: ${supported ? `yes (${active?.name ?? 'active author'})` : 'no'}`,
    ].join('\n'),
  );
}

function logout(out: CliOut): void {
  const file = configFilePaths().user;
  writeConfigValue(file, 'gateway.token', undefined);
  writeConfigValue(file, 'gateway.expiresAt', undefined);
  // Clear the marker too: otherwise the next provider command would see a
  // supported author and immediately re-mint the token this run dropped.
  const active = activeAuthorRecord(readAuthors());
  if (active) markAuthorSupported(active.name, false);
  out.result(
    { action: 'support.logout', file },
    `removed the paymaster support session token and expiry from ${file}`,
  );
}

export const supportCommands: readonly StoreCommandSpec[] = [
  {
    name: 'request',
    summary: 'ask the gateway for paymaster support and store the session token',
    flags: { url: URL_FLAG },
    run: request,
  },
  {
    name: 'status',
    summary:
      'print the support session and whether the active author asked for it (never the token)',
    flags: {},
    run: status,
  },
  {
    name: 'logout',
    summary: 'remove the stored session token, expiry and support marker',
    flags: {},
    run: logout,
  },
];

export function findSupportCommand(name: string): StoreCommandSpec | undefined {
  return supportCommands.find((command) => command.name === name);
}

export function supportHelp(): string {
  const labels = supportCommands.map((command) => command.name);
  const width = Math.max(...labels.map((label) => label.length));
  const rows = supportCommands
    .map((command, i) => `  ${(labels[i] ?? command.name).padEnd(width)}  ${command.summary}`)
    .join('\n');
  return `s2s support — ask the assisted-access gateway for paymaster support

Usage:
  s2s support <action> [flags]

Actions:
${rows}

Flags:
${flagRows({ url: URL_FLAG })}

Global flags:
${flagRows({}, GLOBAL_FLAGS)}

Request signs an EIP-712 Signup with the active author's key and posts it to
<origin>/auth/signup. The token is stored in the custom config file (mode 0600)
and is never printed; status and logout never print it either. A supported
author mints a fresh session in the background when the old one expires or the
active author changes.

Run "s2s support <action> --help" for details on an action.`;
}

/**
 * Dispatch `s2s support …` — called directly by cli.ts before any context is
 * built, so it works on a machine configured only with an author.
 */
export function runSupportGroup(
  out: CliOut,
  wantHelp: boolean,
  action: string | undefined,
  command: StoreCommandSpec | undefined,
  args: ParsedArgs,
): Promise<void> | void {
  if (!action) {
    out.result({ help: supportHelp() }, supportHelp());
    return;
  }
  if (!command) {
    throw new UsageError(
      `unknown support action '${action}' — expected one of: ${supportCommands.map((c) => c.name).join(', ')}`,
    );
  }
  if (wantHelp) {
    const text = commandHelp(
      'support',
      command.name,
      command.summary,
      command.flags,
      command.params,
    );
    out.result({ help: text }, text);
    return;
  }
  return command.run(out, args);
}
