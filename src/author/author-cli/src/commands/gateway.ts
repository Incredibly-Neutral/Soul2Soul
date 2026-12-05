// ============================================================================
// s2s gateway — enrol with the assisted-access gateway and keep the session.
//
//   s2s gateway login [--url <origin>]   # sign EIP-712, POST /auth/signup
//   s2s gateway status                   # url, safe, chain, expiry
//   s2s gateway logout                   # forget the token and expiry
//
// This group is dispatched before `buildContext`, like `config`: login signs
// with the active author-store key and needs no Lit keys, publication, bundler
// or RPC read. The chain id is Base, the only chain this CLI authors on.
//
// The signup domain deliberately carries no `verifyingContract`: the gateway
// authenticates a Safe owner, not a call to one contract. The token it returns
// is written to the custom config layer (0600) and never printed.
// ============================================================================

import { randomBytes } from 'node:crypto';

import { getAddress, isAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { SAFE_TX_CHAIN_ID } from '../adapters/safe-tx';
import { activeAuthorRecord, readAuthors } from '../core/authors';
import { loadConfig } from '../core/config';
import { configFilePaths, writeConfigValue } from '../core/configfile';
import {
  commandHelp,
  flagRows,
  flagString,
  GLOBAL_FLAGS,
  type FlagSpec,
  type ParsedArgs,
} from '../lib/args';
import type { StoreCommandSpec } from '../lib/command';
import { CliError, UsageError, describeError } from '../lib/errors';
import type { CliOut } from '../lib/out';

/** The gateway's EIP-712 domain, as the proxy verifies it. */
const SIGNUP_DOMAIN = {
  name: 's2s-assisted-access',
  version: '1',
} as const;

/** The three fields a Safe owner signs to enrol. */
const SIGNUP_TYPES = {
  Signup: [
    { name: 'safe', type: 'address' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

const URL_FLAG: FlagSpec = {
  type: 'string',
  value: '<origin>',
  summary: 'gateway origin to sign up with (default: gateway.url)',
};

/** The active author's key, Safe and chain: the same store every author command reads. */
function activeAuthor(): { privateKey: Hex; safe: Address; chainId: number } {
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
    privateKey: active.privateKey as Hex,
    safe: getAddress(active.safe),
    chainId: SAFE_TX_CHAIN_ID,
  };
}

/** The gateway origin: `--url`, else the configured `gateway.url`. */
function gatewayOrigin(args: ParsedArgs): string {
  const configured = loadConfig().gateway.url;
  const raw = (flagString(args.flags, 'url') ?? configured ?? '').trim();
  if (raw.length === 0) {
    throw new UsageError(
      'no gateway URL — pass `--url <origin>` or store one with `s2s config set gateway.url <origin>`',
    );
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('not http(s)');
    return parsed.origin;
  } catch {
    throw new UsageError(`invalid gateway URL '${raw}' — expected an http(s) origin`);
  }
}

/** Epoch milliseconds for an ISO timestamp or an epoch-seconds/millis string. */
function expiryMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return n > 1_000_000_000_000 ? n : n * 1000;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** Store the gateway's expiry as an ISO string when it sent a number. */
function storedExpiry(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value > 1_000_000_000_000 ? value : value * 1000).toISOString();
  }
  return undefined;
}

/** A response body read as JSON, or undefined when it is not an object. */
function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function login(out: CliOut, args: ParsedArgs): Promise<void> {
  const { privateKey, safe, chainId } = activeAuthor();
  const origin = gatewayOrigin(args);
  const account = privateKeyToAccount(privateKey);
  const issuedAt = BigInt(Math.floor(Date.now() / 1000));
  const nonce = `0x${randomBytes(32).toString('hex')}` as Hex;

  const signature = await account.signTypedData({
    domain: { ...SIGNUP_DOMAIN, chainId },
    types: SIGNUP_TYPES,
    primaryType: 'Signup',
    message: { safe, issuedAt, nonce },
  });

  let response: Response;
  try {
    response = await fetch(`${origin}/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        safe,
        chainId,
        signer: account.address,
        issuedAt: Number(issuedAt),
        nonce,
        signature,
      }),
    });
  } catch (err) {
    throw new CliError(
      `could not reach the gateway at ${origin} — ${describeError(err)}. Check the URL and that the gateway is running.`,
      1,
      'gateway_unreachable',
    );
  }

  const text = await response.text();
  const payload = jsonObject(text);

  if (!response.ok) {
    const reported =
      typeof payload?.error === 'string' && payload.error.trim().length > 0
        ? payload.error.trim()
        : text.trim() || response.statusText || 'no detail';
    const hint =
      response.status === 403
        ? ' The signer is not an owner of the Safe — log in with a key that owns it (`s2s author list`, `s2s signer add`).'
        : '';
    throw new CliError(
      `gateway signup failed (HTTP ${String(response.status)}): ${reported}.${hint}`,
      1,
      'gateway_signup_failed',
    );
  }

  const token = typeof payload?.token === 'string' ? payload.token : undefined;
  const expiresAt = storedExpiry(payload?.expiresAt);
  if (token === undefined || expiresAt === undefined) {
    throw new CliError(
      `gateway signup succeeded but the response carried no token/expiresAt — check that ${origin} is the assisted-access gateway`,
      1,
      'gateway_signup_failed',
    );
  }

  const sessionSafe =
    typeof payload?.safe === 'string' && isAddress(payload.safe) ? getAddress(payload.safe) : safe;

  const file = configFilePaths().user;
  writeConfigValue(file, 'gateway.url', origin);
  writeConfigValue(file, 'gateway.token', token);
  writeConfigValue(file, 'gateway.expiresAt', expiresAt);
  writeConfigValue(file, 'gateway.safe', sessionSafe);
  writeConfigValue(file, 'gateway.chainId', chainId);

  out.result(
    { action: 'gateway.login', url: origin, safe: sessionSafe, chainId, expiresAt },
    `logged in to ${origin} for Safe ${sessionSafe}\nsession expires ${expiresAt}\nstored in ${file}`,
  );
}

function status(out: CliOut): void {
  const { gateway } = loadConfig();
  const url = gateway.url ?? null;
  const safe = gateway.safe ?? null;
  const chainId = gateway.chainId ?? null;
  const expiresAt = gateway.expiresAt ?? null;
  const expires = expiryMs(gateway.expiresAt);
  const expired = gateway.expiresAt === undefined ? null : (expires ?? 0) <= Date.now();

  out.result(
    { action: 'gateway.status', url, safe, chainId, expiresAt, expired },
    [
      `gateway:  ${url ?? '(unset)'}`,
      `safe:     ${safe ?? '(none)'}`,
      `chainId:  ${chainId === null ? '(none)' : String(chainId)}`,
      `expires:  ${expiresAt ?? '(none)'}${expired === null ? '' : expired ? ' (expired)' : ' (valid)'}`,
    ].join('\n'),
  );
}

function logout(out: CliOut): void {
  const file = configFilePaths().user;
  writeConfigValue(file, 'gateway.token', undefined);
  writeConfigValue(file, 'gateway.expiresAt', undefined);
  out.result(
    { action: 'gateway.logout', file },
    `removed the gateway session token and expiry from ${file}`,
  );
}

export const gatewayCommands: readonly StoreCommandSpec[] = [
  {
    name: 'login',
    summary: 'sign up with the assisted-access gateway and store the session token',
    flags: { url: URL_FLAG },
    run: login,
  },
  {
    name: 'status',
    summary: 'print the gateway session (never the token)',
    flags: {},
    run: status,
  },
  {
    name: 'logout',
    summary: 'remove the stored gateway token and expiry',
    flags: {},
    run: logout,
  },
];

export function findGatewayCommand(name: string): StoreCommandSpec | undefined {
  return gatewayCommands.find((command) => command.name === name);
}

export function gatewayHelp(): string {
  const labels = gatewayCommands.map((command) => command.name);
  const width = Math.max(...labels.map((label) => label.length));
  const rows = gatewayCommands
    .map((command, i) => `  ${(labels[i] ?? command.name).padEnd(width)}  ${command.summary}`)
    .join('\n');
  return `s2s gateway — enrol with the assisted-access gateway

Usage:
  s2s gateway <action> [flags]

Actions:
${rows}

Flags:
${flagRows({ url: URL_FLAG })}

Global flags:
${flagRows({}, GLOBAL_FLAGS)}

Login signs an EIP-712 Signup with the active author's key and posts it to
<origin>/auth/signup. The token is stored in the custom config file (mode 0600)
and is never printed; status and logout never print it either.

Run "s2s gateway <action> --help" for details on an action.`;
}

/**
 * Dispatch `s2s gateway …` — called directly by cli.ts before any context is
 * built, so it works on a machine configured only with an author.
 */
export function runGatewayGroup(
  out: CliOut,
  wantHelp: boolean,
  action: string | undefined,
  command: StoreCommandSpec | undefined,
  args: ParsedArgs,
): Promise<void> | void {
  if (!action) {
    out.result({ help: gatewayHelp() }, gatewayHelp());
    return;
  }
  if (!command) {
    throw new UsageError(
      `unknown gateway action '${action}' — expected one of: ${gatewayCommands.map((c) => c.name).join(', ')}`,
    );
  }
  if (wantHelp) {
    const text = commandHelp(
      'gateway',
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
