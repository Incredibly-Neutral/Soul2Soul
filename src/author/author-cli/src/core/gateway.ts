// ============================================================================
// Gateway routing — one session, every upstream URL.
//
// `s2s support request` stores `gateway.url` and `gateway.token`. When both are
// present and the token has not expired, provider calls move to the gateway:
//
//   pimlico   https://api.pimlico.io/v2/<chain>/rpc?apikey=…  → <gw>/pimlico/rpc/<chain>
//   pinata    https://api.pinata.cloud/pinning/…              → <gw>/pinata/pinning/…
//   kubo      https://<kubo-host>/api/v0/…                    → <gw>/kubo/api/v0/…
//   filecoin  https://api.node.glif.io/rpc/v1                 → <gw>/filecoin/rpc/<chainId>
//
// `safeTx` stays direct: the gateway accepts POST only, and the Safe
// Transaction Service is read with GETs.
//
// The gateway injects the upstream secret, so a routed request carries only
// `Authorization: Bearer <gateway.token>` — the provider key/JWT is dropped
// from that request, never from the config below it. With no session (or an
// expired one) every helper returns its input unchanged.
//
// A 401 is the one answer a retry cannot fix: the session expired or was
// revoked, and the CLI names the command that replaces it.
// ============================================================================

import { CliError } from '../lib/errors';

/** The session fields the config carries, whether from a file or the env. */
export interface GatewaySessionFields {
  url?: string | undefined;
  token?: string | undefined;
  expiresAt?: string | undefined;
}

export interface GatewaySession {
  /** The gateway origin, trailing slashes removed. */
  url: string;
  token: string;
}

/** Epoch milliseconds for an ISO timestamp or an epoch-seconds/millis string. */
export function expiryMs(value: string | undefined): number | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return n > 1_000_000_000_000 ? n : n * 1000;
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** The gateway origin, or undefined when the URL is not http(s). */
function originOf(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * The live session: a URL, a token, and an expiry that has not passed. A
 * missing expiry is treated as valid (an env-supplied token may omit it);
 * an unparseable expiry is treated as expired, because routing on a session
 * the CLI cannot date is how a revoked token becomes a mystery 401.
 */
export function gatewaySessionFrom(
  fields: GatewaySessionFields | undefined,
  now: number = Date.now(),
): GatewaySession | undefined {
  const url = originOf(fields?.url);
  const token = fields?.token?.trim();
  if (url === undefined || token === undefined || token === '') return undefined;
  if (fields?.expiresAt !== undefined) {
    const expires = expiryMs(fields.expiresAt);
    if (expires === undefined || expires <= now) return undefined;
  }
  return { url, token };
}

/** The live session carried by a resolved config. */
export function gatewaySession(
  config: { gateway: GatewaySessionFields },
  now: number = Date.now(),
): GatewaySession | undefined {
  return gatewaySessionFrom(config.gateway, now);
}

/**
 * The live session, but only for the Safe it was issued for.
 *
 * A session is bound to one Safe. When the caller knows which Safe this run
 * signs for (`expectedSafe`, from the active stored author) and the stored
 * session names another one, the session is not usable: routing it would send
 * every sponsored userOp to the gateway as the wrong sender. When either side
 * is unknown the gate behaves as `gatewaySession` did, because there is
 * nothing to compare.
 */
export function gatewaySessionFor(
  config: { gateway: GatewaySessionFields & { safe?: string | undefined } },
  expectedSafe?: string | undefined,
  now: number = Date.now(),
): GatewaySession | undefined {
  const session = gatewaySession(config, now);
  if (session === undefined) return undefined;
  const storedSafe = config.gateway.safe?.trim();
  const expected = expectedSafe?.trim();
  if (!storedSafe || !expected) return session;
  return storedSafe.toLowerCase() === expected.toLowerCase() ? session : undefined;
}

/**
 * The live session for the Safe this resolved config signs for. Configs whose
 * key comes from the env or a file carry no stored author, so they keep the
 * ungated behaviour: there is no Safe to compare against.
 */
export function gatewaySessionForConfig(
  config: {
    gateway: GatewaySessionFields;
    author?: { source?: string | undefined; safe?: string | null | undefined } | undefined;
  },
  now: number = Date.now(),
): GatewaySession | undefined {
  const expectedSafe =
    config.author?.source === 'store' ? (config.author.safe ?? undefined) : undefined;
  return gatewaySessionFor(config, expectedSafe, now);
}

function base(session: GatewaySession): string {
  return session.url.replace(/\/+$/, '');
}

export function gatewayPimlicoUrlFrom(origin: string, chainId: number): string {
  return `${origin.replace(/\/+$/, '')}/pimlico/rpc/${String(chainId)}`;
}

export function gatewayPimlicoUrl(session: GatewaySession, chainId: number): string {
  return gatewayPimlicoUrlFrom(base(session), chainId);
}

export function gatewayFilecoinUrl(session: GatewaySession, chainId: number): string {
  return `${base(session)}/filecoin/rpc/${String(chainId)}`;
}

/**
 * Filecoin's chain id: the URL wins when it names one (`calibration`,
 * `314159`), otherwise the configured chain decides. Mainnet is 314 and
 * calibration is 314159.
 */
export function filecoinChainId(
  rpcUrl: string,
  chain: 'mainnet' | 'calibration',
): number {
  const lower = rpcUrl.toLowerCase();
  if (lower.includes('314159') || lower.includes('calibration')) return 314159;
  return chain === 'calibration' ? 314159 : 314;
}

/** Filecoin RPC moves only when it is a Glif endpoint. */
export function routeFilecoinRpc(
  rpcUrl: string,
  chain: 'mainnet' | 'calibration',
  session: GatewaySession | undefined,
): string {
  if (session === undefined) return rpcUrl;
  let host: string;
  try {
    host = new URL(rpcUrl).hostname;
  } catch {
    return rpcUrl;
  }
  if (!host.endsWith('.node.glif.io')) return rpcUrl;
  return gatewayFilecoinUrl(session, filecoinChainId(rpcUrl, chain));
}

export function gatewayUnauthorized(): CliError {
  return new CliError(
    'the gateway rejected this session (HTTP 401) — it has expired or been revoked. Run `s2s support request` to sign in again.',
    1,
    'gateway_unauthorized',
  );
}

// ===========================================================================
// Process-wide request auth
// ===========================================================================

/**
 * The session the global fetch wrapper stamps on gateway-origin requests.
 * Updated by `configureGatewayFetch`; undefined means pass everything through.
 */
let routingSession: GatewaySession | undefined;

const WRAPPED = Symbol.for('s2s.gateway.fetch');

function isWrapped(fetchImpl: typeof fetch): boolean {
  return (fetchImpl as unknown as Record<symbol, unknown>)[WRAPPED] === true;
}

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/**
 * `POST <gateway>/auth/signup`: the one gateway request authenticated by its
 * signed body, not by a bearer. Stamping the stored session on it would let a
 * gateway that binds the bearer to a Safe mint the new session for the wrong
 * one; a 401 translation would also hide the signup's own error words.
 */
function isSignupRequest(url: string): boolean {
  try {
    return new URL(url).pathname.replace(/\/+$/, '').endsWith('/auth/signup');
  } catch {
    return false;
  }
}

/**
 * `<gateway>/pimlico/rpc/<chainId>`: the one gateway route whose caller may
 * carry an authorization of its own — a per-run session for another Safe or
 * another chain. On every other gateway route an explicit header is a provider
 * credential the session replaces, as it always did.
 */
function isPimlicoRequest(url: string): boolean {
  try {
    return /^\/pimlico\/rpc\/[^/]+\/?$/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * Install (once) a fetch wrapper that adds the session bearer to every request
 * whose origin is the gateway **and that carries no authorization of its own**,
 * and turns a 401 into the session error above. Two requests keep the header
 * they were sent with:
 *
 *   - a gateway `/auth/signup` POST: its authentication is the signed body, and
 *     a `prepareGateway` run (`publication new`) reaches signup after the
 *     wrapper exists, so stamping the stored author token there could mint the
 *     new session for the author Safe;
 *   - a `<gateway>/pimlico/rpc/<chainId>` request with an explicit authorization:
 *     a run that mints a session for another Safe (a new publication) sets the
 *     header on its own transport, and the stored author session must not
 *     overwrite it. A 401 on that request is the gateway's answer about *that*
 *     session, so it is returned as sent rather than translated into advice to
 *     re-run `s2s support request`, which cannot fix another Safe's session.
 *
 * On every other gateway route an explicit authorization is a provider
 * credential (safe-tx), and the session bearer replaces it; a 401 there still
 * names the command that replaces the session.
 *
 * This is how viem clients built with `http(<routed-url>)` get their auth: the
 * routed URL alone names the gateway, and this wrapper is the one place the
 * token is attached. Adapters that set the header themselves (`safe-tx`, the
 * Kubo/Pinata paths) carry the same value on those routes and are unaffected.
 */
export function configureGatewayFetch(session: GatewaySession | undefined): void {
  routingSession = session;
  if (typeof globalThis.fetch !== 'function' || isWrapped(globalThis.fetch)) return;

  const underlying = globalThis.fetch.bind(globalThis);
  const wrapped: typeof fetch = async (input, init) => {
    const requestUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const session = routingSession;
    if (
      session === undefined ||
      !sameOrigin(requestUrl, session.url) ||
      isSignupRequest(requestUrl)
    ) {
      return underlying(input, init);
    }

    const headers = new Headers(
      init?.headers ??
        (typeof input === 'string' || input instanceof URL ? undefined : input.headers),
    );
    // Only a Pimlico route may keep the authorization it was sent with; on
    // every other gateway route that header is a provider credential and the
    // session bearer replaces it, as before.
    const keepsOwnAuthorization = headers.has('authorization') && isPimlicoRequest(requestUrl);
    if (!keepsOwnAuthorization) {
      headers.set('authorization', `Bearer ${session.token}`);
    }
    const response = await underlying(input, { ...init, headers });
    // A 401 on a request that carried its own session is the gateway's answer
    // about that session; translating it would name `s2s support request`,
    // which replaces the author session and cannot fix another Safe's.
    if (!keepsOwnAuthorization && response.status === 401) throw gatewayUnauthorized();
    return response;
  };
  (wrapped as unknown as Record<symbol, unknown>)[WRAPPED] = true;
  globalThis.fetch = wrapped;
}

/** Test seam: clear the routing session without removing the wrapper. */
export function resetGatewayFetchForTests(): void {
  routingSession = undefined;
}
