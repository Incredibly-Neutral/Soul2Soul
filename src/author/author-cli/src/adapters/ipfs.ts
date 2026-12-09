// ============================================================================
// IPFS adapter — shared S2SIPFSMethods configured from the resolved config.
// Provides Kubo add/cat, Pinata + Filebase backup pins, and the Filecoin
// hot-storage leg via backupToProviders.
//
// Mapping (see core/configschema.ts):
//   ipfs.entries[0]              → the primary Kubo read gateway
//   pinning[provider=pinata]     → the Pinata gateway host only
//   pinning[provider=filebase]   → the Filebase token, the one provider key
//                                  this adapter still sends itself
// Kubo and Pinata write credentials come from the gateway session, not from
// the config. A pinning entry with no key is a gateway-only label: it is
// skipped here rather than passed on as a credential-shaped empty string.
//
// With a gateway session the Kubo and Pinata legs move under `<gateway>/kubo`
// and `<gateway>/pinata/pinning`; both send only the session bearer, because
// the gateway injects the upstream secret. Without one the user has no local
// provider credential any more, so a Kubo or Pinata write fails with a pointer
// to `s2s support request` instead of calling a provider with an empty token.
// Filebase has no gateway route, so it stays direct and keeps its own token.
// ============================================================================

import { S2SIPFSMethods } from '@s2s/soul2soul-shared';

import type { CliConfig } from '../core/config';
import { CliError } from '../lib/errors';
import {
  gatewaySessionForConfig,
  gatewayUnauthorized,
  type GatewaySession,
} from '../core/gateway';

/** The first pinning entry for a provider — whole-label merge means one per label. */
function pinningFor(config: CliConfig, provider: string): { key: string; url?: string } | undefined {
  const entry = config.pinning.find((candidate) => candidate.provider === provider);
  if (entry?.key === undefined || entry.key.trim() === '') return undefined;
  return { key: entry.key, url: entry.url };
}

/** `kubo.example` or `https://kubo.example/` → `https://kubo.example/api/v0`. */
function publicKuboApiUrl(url: string | undefined): string | undefined {
  const trimmed = url?.trim();
  if (trimmed === undefined || trimmed === '') return undefined;
  return `https://${trimmed.replace(/^https?:\/\//, '').replace(/\/+$/, '')}/api/v0`;
}

function assertGatewayOk(response: Response, what: string): Response {
  if (response.status === 401) throw gatewayUnauthorized();
  if (!response.ok) {
    throw new Error(`${what} failed: ${String(response.status)} ${response.statusText}`);
  }
  return response;
}

/**
 * The same shared class, with the two provider legs the gateway fronts
 * rewritten. Every kubo write funnels through `kuboPost`, so overriding it
 * covers add, dag put/get/export, and the MFS helpers in one place.
 */
class GatewayIpfs extends S2SIPFSMethods {
  private readonly session: GatewaySession;
  /**
   * The public Kubo API a pinning provider must pull from. Pinata fetches this
   * URL itself, without the session bearer, so it is never the gateway.
   */
  private readonly kuboApiUrl: string | undefined;

  constructor(
    session: GatewaySession,
    kuboUrl: string | undefined,
    filebaseToken: string | undefined,
  ) {
    // The write legs below are built from the session, but the base host stays
    // the configured Kubo URL: `gateway` is the read host a publication writes
    // into `dataGateway`, and readers must never be pointed at the proxy.
    super(kuboUrl ?? '', '', '', filebaseToken, undefined);
    this.session = session;
    this.kuboApiUrl = publicKuboApiUrl(kuboUrl);
  }

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return { Authorization: `Bearer ${this.session.token}`, ...extra };
  }

  override async kuboPost(
    path: string,
    timeoutMs: number,
    body?: RequestInit['body'],
    extraHeaders?: Record<string, string>,
  ): Promise<Response> {
    const response = await fetch(`${this.session.url}/kubo${path}`, {
      method: 'POST',
      headers: this.authHeaders({
        'Content-Type': 'application/json',
        ...extraHeaders,
      }),
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401) throw gatewayUnauthorized();
    return response;
  }

  override async addToKubo(
    fileContent: string | Blob,
    name: string,
    onlyHash?: boolean,
  ): Promise<string> {
    const formData = new FormData();
    const blob =
      typeof fileContent === 'string'
        ? new Blob([fileContent], { type: 'text/plain' })
        : fileContent;
    formData.append('file', blob, name);
    const apiPath = onlyHash ? 'api/v0/add?only-hash=true' : 'api/v0/add';
    const response = await fetch(`${this.session.url}/kubo/${apiPath}`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: formData,
    });
    assertGatewayOk(response, 'IPFS add');
    const result = (await response.json()) as {
      Hash?: string;
      Cid?: { '/'?: string } | string;
    };
    return result.Hash ?? (typeof result.Cid === 'string' ? result.Cid : result.Cid?.['/']) ?? '';
  }

  override async dagPut(fileContent: string, name: string): Promise<string> {
    const formData = new FormData();
    const blob = new Blob([fileContent], { type: 'application/json' });
    formData.append('object data', blob, name || 'dag.json');
    const response = await fetch(`${this.session.url}/kubo/api/v0/dag/put`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: formData,
    });
    assertGatewayOk(response, 'DAG put');
    const result = (await response.json()) as {
      Cid?: { '/'?: string } | string;
      Hash?: string;
    };
    return (typeof result.Cid === 'string' ? result.Cid : result.Cid?.['/']) ?? result.Hash ?? '';
  }

  override async uploadToPinata(
    content: string | Blob,
    filename: string,
    provider: 'filebase' | 'pinata' = 'filebase',
  ): Promise<string> {
    if (provider !== 'pinata') return super.uploadToPinata(content, filename, provider);

    const formData = new FormData();
    if (typeof content === 'string') {
      formData.append('file', new Blob([content]), filename);
    } else {
      formData.append('file', content, filename);
    }
    const response = await fetch(`${this.session.url}/pinata/pinning/pinFileToIPFS`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: formData,
    });
    assertGatewayOk(response, 'Pinata upload');
    const data = (await response.json()) as { IpfsHash?: string };
    return data.IpfsHash ?? '';
  }

  override async pinCidRemote(
    cid: string,
    provider: 'filebase' | 'pinata' = 'filebase',
    token?: string,
    remote?: string,
  ): Promise<boolean> {
    if (provider !== 'pinata') return super.pinCidRemote(cid, provider, token, remote);

    const hash = cid.startsWith('ipfs://') ? cid.replace('ipfs://', '') : cid;
    try {
      const response = await fetch(`${this.session.url}/pinata/pinning/pinByHash`, {
        method: 'POST',
        headers: this.authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          hashToPin: hash,
          pinataMetadata: { name: `pinned-${String(Date.now())}` },
          ...(this.kuboApiUrl === undefined
            ? {}
            : { pinataOptions: { sourceIpfs: { apiUrl: this.kuboApiUrl } } }),
        }),
      });
      assertGatewayOk(response, 'Pinata pin');
      await response.json();
      return true;
    } catch (error) {
      console.error(
        `✗ pinata ${cid}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
}

export function createIpfs(config: CliConfig): S2SIPFSMethods {
  const session = gatewaySessionForConfig(config);
  const primary = config.ipfs.primary;
  const pinata = pinningFor(config, 'pinata');
  const filebase = pinningFor(config, 'filebase');

  if (session !== undefined) return new GatewayIpfs(session, primary?.url, filebase?.key);

  return new DirectIpfs(primary?.url, pinata?.url, filebase?.key);
}

/**
 * No session: reads stay direct, but a Kubo or Pinata write is refused.
 *
 * The gateway is the only holder of those credentials. Falling through to the
 * base class would send an empty bearer to a provider, which is a silent
 * failure at best and a confusing 401 at worst. Filebase is the exception: it
 * is an explicit, separately keyed pinning service, so its writes stay direct.
 */
class DirectIpfs extends S2SIPFSMethods {
  constructor(kuboUrl: string | undefined, pinataUrl: string | undefined, filebaseToken: string | undefined) {
    super(kuboUrl ?? '', '', pinataUrl ?? '', filebaseToken, undefined);
  }

  private static required(leg: 'Kubo' | 'Pinata'): CliError {
    const hint =
      leg === 'Pinata'
        ? 'Run `s2s support request` to sign in, or set `pinning.filebase.key` for a direct Filebase pin.'
        : 'Run `s2s support request` to sign in.';
    return new CliError(
      `${leg} writes go through the assisted-access gateway, which supplies the credential. ${hint}`,
      1,
      'gateway_required',
    );
  }

  override async addToKubo(): Promise<string> {
    throw DirectIpfs.required('Kubo');
  }

  override async dagPut(): Promise<string> {
    throw DirectIpfs.required('Kubo');
  }

  override async prepareTempMfs(): Promise<string> {
    throw DirectIpfs.required('Kubo');
  }

  override async mfsFlush(): Promise<{ ok: boolean; cid: string }> {
    throw DirectIpfs.required('Kubo');
  }

  override async mfsCp(): Promise<boolean> {
    throw DirectIpfs.required('Kubo');
  }

  override async uploadToPinata(
    content: string | Blob,
    filename: string,
    provider: 'filebase' | 'pinata' = 'filebase',
  ): Promise<string> {
    if (provider === 'pinata') throw DirectIpfs.required('Pinata');
    return super.uploadToPinata(content, filename, provider);
  }

  override async pinCidRemote(
    cid: string,
    provider: 'filebase' | 'pinata' = 'filebase',
    token?: string,
    remote?: string,
  ): Promise<boolean> {
    if (provider === 'pinata') throw DirectIpfs.required('Pinata');
    return super.pinCidRemote(cid, provider, token, remote);
  }
}
