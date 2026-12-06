// ============================================================================
// Gateway routing — one session, every upstream URL.
//
// `s2s support request` stores `gateway.url` and `gateway.token`. When both are
// present and the token has not expired, provider calls move to the gateway:
//
//   pimlico   https://api.pimlico.io/v2/<chain>/rpc?apikey=…  → <gw>/pimlico/rpc/<chain>
//   drpc      https://lb.drpc.live/<net>/<key>                → <gw>/drpc/rpc/<chainId>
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

export function gatewayPimlicoUrl(session: GatewaySession, chainId: number): string {
  return `${base(session)}/pimlico/rpc/${String(chainId)}`;
}

export function gatewayDrpcUrl(session: GatewaySession, chainId: number): string {
  return `${base(session)}/drpc/rpc/${String(chainId)}`;
}

export function gatewayFilecoinUrl(session: GatewaySession, chainId: number): string {
  return `${base(session)}/filecoin/rpc/${String(chainId)}`;
}

/**
 * Rewrite a Pimlico endpoint that names its key in the query. A Pimlico URL
 * without `apikey` is an explicit endpoint someone else operates, so it stays
 * direct.
 */
export function routePimlicoUrl(
  url: string,
  session: GatewaySession | undefined,
): string {
  if (session === undefined) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.hostname !== 'api.pimlico.io') return url;
  if (!parsed.searchParams.has('apikey')) return url;
  const match = /^\/v2\/(\d+)\/rpc\/?$/.exec(parsed.pathname);
  if (match === null) return url;
  return gatewayPimlicoUrl(session, Number(match[1]));
}

/** The drpc URL the configured key derives for one network. */
export function drpcKeyUrl(network: 'eth' | 'base', key: string): string {
  return `https://lb.drpc.live/${network}/${key}`;
}

/**
 * Rewrite a drpc URL only when it is exactly the one the configured key
 * derives. A custom endpoint stays direct even if it points at the drpc host:
 * the key path is the one the gateway replaces.
 */
export function routeDrpcChain(
  chain: readonly string[],
  network: 'eth' | 'base',
  chainId: number,
  key: string | undefined,
  session: GatewaySession | undefined,
): string[] {
  if (session === undefined || key === undefined) return [...chain];
  const derived = drpcKeyUrl(network, key);
  return chain.map((url) => (url === derived ? gatewayDrpcUrl(session, chainId) : url));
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
 * Install (once) a fetch wrapper that adds the session bearer to every request
 * whose origin is the gateway, replacing any provider credential the caller
 * would otherwise have set, and turns a 401 into the session error above.
 *
 * This is how viem clients built with `http(<routed-url>)` get their auth: the
 * routed URL alone names the gateway, and this wrapper is the one place the
 * token is attached. Adapters that set the header themselves (`safe-tx`, the
 * Kubo/Pinata paths) are unaffected because the value is the same.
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
    if (session === undefined || !sameOrigin(requestUrl, session.url)) {
      return underlying(input, init);
    }

    const headers = new Headers(
      init?.headers ??
        (typeof input === 'string' || input instanceof URL ? undefined : input.headers),
    );
    headers.set('authorization', `Bearer ${session.token}`);
    const response = await underlying(input, { ...init, headers });
    if (response.status === 401) throw gatewayUnauthorized();
    return response;
  };
  (wrapped as unknown as Record<symbol, unknown>)[WRAPPED] = true;
  globalThis.fetch = wrapped;
}

/** Test seam: clear the routing session without removing the wrapper. */
export function resetGatewayFetchForTests(): void {
  routingSession = undefined;
}
