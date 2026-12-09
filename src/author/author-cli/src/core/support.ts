// ============================================================================
// Paymaster support — one signup, a session kept alive in the background.
//
// A gateway session (JWT) is bound to one Safe. The CLI stores it as
// `gateway.*` and routes Pimlico through the gateway. When the active author
// is switched, or the 24 h JWT expires, the stored session still points at the
// old Safe and every sponsored userOp fails with the gateway's `sender
// mismatch`. So: the user asks for support once, the author row records it,
// and every provider command mints a fresh session first when it needs one.
//
// The signup is the same EIP-712 `Signup` the gateway verifies: no
// `verifyingContract`, because it authenticates a Safe owner, not a call to one
// contract. A publication Safe whose only owner is the author Safe has no EOA
// owner left to name, so that signup is made as the Safe: `signer` is the Safe
// and the EOA signs the Safe's SafeMessage of the Signup hash. The token is
// written to the custom config layer (0600) and never printed.
//
// Two rules keep this invisible when it cannot work:
//
//   - only the active stored author, marked `supported`, is refreshed; a key
//     from the env or a file has no row to mark and none to refresh;
//   - a session for another Safe is never routed (`gatewaySessionFor`), even
//     when refresh is impossible, so a stale token cannot sign as the wrong
//     sender.
// ============================================================================

import { randomBytes } from 'node:crypto';

import { getAddress, hashTypedData, isAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { SAFE_MESSAGE_TYPES } from '../adapters/safe-nested';
import { SAFE_TX_CHAIN_ID } from '../adapters/safe-tx';
import { CliError, UsageError, describeError } from '../lib/errors';
import type { CliOut } from '../lib/out';
import { activeAuthorRecord, authorEoa, readAuthors } from './authors';
import { loadConfig } from './config';
import { configFilePaths, writeConfigValue } from './configfile';
import { configureGatewayFetch, gatewaySessionFor } from './gateway';

/** The gateway's EIP-712 domain, as the proxy verifies it. */
export const SIGNUP_DOMAIN = {
  name: 's2s-assisted-access',
  version: '1',
} as const;

/** The three fields a Safe owner signs to enrol. */
export const SIGNUP_TYPES = {
  Signup: [
    { name: 'safe', type: 'address' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

/** How long a background refresh may wait before it gives up. */
export const SUPPORT_SIGNUP_TIMEOUT_MS = 8_000;

/** What a successful signup yields, and what the config stores. */
export interface SupportSignup {
  url: string;
  safe: Address;
  chainId: number;
  token: string;
  expiresAt: string;
}

export interface SupportSignupInput {
  privateKey: Hex;
  safe: Address;
  origin: string;
  /** Base, the only chain this CLI authors on, unless a caller says otherwise. */
  chainId?: number;
  /**
   * Sign as this contract Safe, not as the EOA: `signer` becomes the Safe and
   * the signature is its SafeMessage of the Signup hash. Used when the Safe's
   * owner list holds the author Safe and no EOA left to name.
   */
  signerSafe?: Address;
}

/** The seams a test needs: a stub server, a fixed clock, a short timeout. */
export interface SupportSignupOptions {
  fetchFn?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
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

/** A gateway origin: http(s), any path dropped. */
export function normalizeSupportOrigin(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('not http(s)');
    return parsed.origin;
  } catch {
    throw new UsageError(`invalid gateway URL '${raw}' — expected an http(s) origin`);
  }
}

/**
 * Sign the Signup and POST it. This is the one request path every caller uses:
 * `s2s support request` and `s2s author new --supported`.
 *
 * The errors are the gateway's own words: an unreachable host is
 * `gateway_unreachable`; any non-200 is `gateway_signup_failed` with the
 * reported detail (and the 403 hint that the signer is not an owner); a 200
 * without a token/expiry is a signup failure, not a session.
 */
export async function requestSupport(
  input: SupportSignupInput,
  options: SupportSignupOptions = {},
): Promise<SupportSignup> {
  const origin = normalizeSupportOrigin(input.origin);
  const chainId = input.chainId ?? SAFE_TX_CHAIN_ID;
  const account = privateKeyToAccount(input.privateKey);
  const now = (options.now ?? Date.now)();
  const issuedAt = BigInt(Math.floor(now / 1000));
  const nonce = `0x${randomBytes(32).toString('hex')}` as Hex;

  const signup = { safe: input.safe, issuedAt, nonce };
  const signer = input.signerSafe ?? account.address;
  const signature =
    input.signerSafe === undefined
      ? await account.signTypedData({
          domain: { ...SIGNUP_DOMAIN, chainId },
          types: SIGNUP_TYPES,
          primaryType: 'Signup',
          message: signup,
        })
      : await account.signTypedData({
          domain: { chainId, verifyingContract: input.signerSafe },
          types: SAFE_MESSAGE_TYPES,
          primaryType: 'SafeMessage',
          // The Safe handler wraps the Signup digest into its SafeMessage; the
          // EOA signs that message, not the message hash again.
          message: {
            message: hashTypedData({
              domain: { ...SIGNUP_DOMAIN, chainId },
              types: SIGNUP_TYPES,
              primaryType: 'Signup',
              message: signup,
            }),
          },
        });

  const fetchFn = options.fetchFn ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? SUPPORT_SIGNUP_TIMEOUT_MS,
  );

  let response: Response;
  try {
    response = await fetchFn(`${origin}/auth/signup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        safe: input.safe,
        chainId,
        signer,
        issuedAt: Number(issuedAt),
        nonce,
        signature,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    throw new CliError(
      `could not reach the gateway at ${origin} — ${describeError(err)}. Check the URL and that the gateway is running.`,
      1,
      'gateway_unreachable',
    );
  } finally {
    clearTimeout(timer);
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
    typeof payload?.safe === 'string' && isAddress(payload.safe)
      ? getAddress(payload.safe)
      : input.safe;

  return { url: origin, safe: sessionSafe, chainId, token, expiresAt };
}

/** Write a signup's leaves to the custom config layer. Never prints the token. */
export function storeSupportSession(
  session: SupportSignup,
  file: string = configFilePaths().user,
): string {
  writeConfigValue(file, 'gateway.url', session.url);
  writeConfigValue(file, 'gateway.token', session.token);
  writeConfigValue(file, 'gateway.expiresAt', session.expiresAt);
  writeConfigValue(file, 'gateway.safe', session.safe);
  writeConfigValue(file, 'gateway.chainId', session.chainId);
  return file;
}

/**
 * Mint a session for the active stored author when the row asks for support
 * and no usable one exists.
 *
 * Returns without a request unless the active row is marked `supported`, names
 * a usable Safe, holds a usable key, and is the key the config actually signs
 * with (a row shadowed by `S2S_PRIVATE_KEY` is not the author this run uses).
 * A live session whose `gateway.safe` matches that author is left alone.
 *
 * Any failure is a warning, never a failed command: the user asked for support
 * once, and a gateway that is down must not turn the next provider call into an
 * error the user has to interpret.
 */
export async function ensureSupportSession(
  out: CliOut,
  options: SupportSignupOptions = {},
): Promise<void> {
  const active = activeAuthorRecord(readAuthors());
  if (!active || active.supported !== true) return;
  if (typeof active.safe !== 'string' || !isAddress(active.safe)) return;
  if (authorEoa(active.privateKey) === undefined) return;

  const config = loadConfig();
  if (config.author?.source !== 'store') return;
  const expected = config.author.safe;
  if (expected !== undefined && expected.toLowerCase() !== active.safe.toLowerCase()) return;
  if (gatewaySessionFor(config, expected, (options.now ?? Date.now)()) !== undefined) return;

  const origin = config.gateway.url;
  if (origin === undefined || origin.trim().length === 0) {
    out.warn(
      "paymaster support session not refreshed: no gateway URL is configured — run 's2s support request'",
    );
    return;
  }

  try {
    const session = await requestSupport(
      {
        privateKey: active.privateKey as Hex,
        safe: getAddress(active.safe),
        origin,
      },
      options,
    );
    storeSupportSession(session);
  } catch (err) {
    out.warn(
      `paymaster support session not refreshed: ${describeError(err)} — run 's2s support request'`,
    );
  }
}

/**
 * The one preparation every provider command runs before it builds a context
 * or hands a store command its turn: refresh when the author asked for it, then
 * install the fetch routing for the Safe this run signs for.
 *
 * Store commands stay offline: only the call sites that are about to talk to a
 * provider call this.
 */
export async function prepareGateway(out: CliOut): Promise<void> {
  await ensureSupportSession(out);
  const config = loadConfig();
  const expected = config.author?.source === 'store' ? config.author.safe : undefined;
  configureGatewayFetch(gatewaySessionFor(config, expected));
}
