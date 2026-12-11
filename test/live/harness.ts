// ============================================================================
// Live publish/revoke harness.
//
// The suite lives at `test/live`. It is not part of `pnpm test`; run it from
// the repo root with `pnpm test:live`. It runs the installed `s2s` (S2S_BIN,
// else `s2s` on PATH) rather than a package build, so it exercises the envelope
// a user actually gets, not a seam. There is no build step, and the suite
// expects the suite authors already stored.
//
// State is isolated in a fresh temp XDG tree. The real `~/.config/s2s` is only
// read, once, to copy the three store files; every child process writes to the
// temp copy. The suite refuses to start if S2S_PRIVATE_KEY, a project key, or a
// custom.json key would outrank the store, so the active author in the copied
// store is the only signer.
// ============================================================================

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseDotenv } from 'dotenv';
import { createPublicClient, getAddress, http, isAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, mainnet } from 'viem/chains';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');

const DEFAULT_AUTHORS = 'test01,test02';
const DEFAULT_PUBLICATION = 'test.soul2soul.eth';
const DEFAULT_GATEWAY = 'https://ipfs.transport-union.dev/ipfs';
const POLL_MS = 5_000;
const PRESENT_TIMEOUT_MS = 3 * 60 * 1_000;
const STORE_FILES = ['authors.json', 'publications.json', 'custom.json'] as const;

// ---------------------------------------------------------------------------
// Envelopes and results
// ---------------------------------------------------------------------------

export interface CliSuccess {
  schemaVersion: number;
  ok: true;
  action?: string;
  [key: string]: unknown;
}

export interface CliFailure {
  schemaVersion: number;
  ok: false;
  code: string;
  error: string;
}

export type CliEnvelope = CliSuccess | CliFailure;

export interface LiveCliConfig {
  environment: string;
  rpc: { l1: string[]; l2: string[] };
  lit: { usageKey?: string };
  bundler: { url?: string };
  gateway: { url?: string };
  ipfs: { primary?: { url?: string } };
  ens: { registry?: string };
  eoa?: string;
}

export interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
  json: CliEnvelope;
}

export interface RenderResult {
  cid: string;
  path: string;
  previewUrl?: string;
  prodUrl?: string;
}

export interface RevokeRender {
  cid: string;
  path: string;
  previewUrl?: string;
}

export interface PublishResult extends CliSuccess {
  action: 'publish';
  note: string;
  publication: string;
  subdomain: string;
  objectId: string;
  cid: string;
  txHash: string;
  render?: RenderResult;
}

export interface OfferResult extends CliSuccess {
  action: 'offer';
  note: string;
  publication: string;
  subdomain: string;
  objectId: string;
  cid: string;
  txHash: string;
}

export interface RevokeResult extends CliSuccess {
  action: 'revoke';
  note: string;
  publication: string;
  subdomain: string;
  objectId: string;
  txHash?: string;
  render?: RevokeRender;
}

export interface AcceptResult extends CliSuccess {
  action: 'publication.accept';
  name: string;
  safe: string;
  publicationModule: string;
  genesis: string;
  author: string;
  txHash?: string;
}

export interface AgreementRow {
  position: number;
  genesis: string;
  author: string;
  cid: string;
  since: number;
}

export interface AgreedResult extends CliSuccess {
  action: 'publication.agreed';
  name: string;
  safe: string;
  publicationModule: string;
  count: number;
  agreements: AgreementRow[];
}

export interface PublicationPublishResult extends CliSuccess {
  action: 'publication.publish';
  name: string;
  safe: string;
  genesis: string;
  rootCid: string;
  txHash?: string;
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

export interface LiveAuthor {
  name: string;
  safe: Address;
  eoa: Address;
}

export interface LiveNote {
  path: string;
  slug: string;
  title: string;
  marker: string;
}

export interface LiveContext {
  repoRoot: string;
  tempRoot: string;
  xdgRoot: string;
  binary: string;
  cliVersion: string;
  env: NodeJS.ProcessEnv;
  publication: string;
  publicationSafe: Address;
  configModule: Address | undefined;
  publicationModule: Address;
  manifestVersion: string | null;
  protocolManifestVersion: string;
  environment: string;
  authors: LiveAuthor[];
  listed: LiveAuthor;
  unlisted: LiveAuthor;
  acceptAuthor: LiveAuthor;
  runId: string;
  gatewayBases: string[];
  readHasAgreement: (genesis: string) => Promise<boolean>;
}

interface AuthorsFile {
  active?: string | null;
  authors?: Record<string, { safe?: string | null; privateKey?: string | null }>;
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

const secretValues = new Set<string>();

/** Record an exact configured value so redact() can mask it wherever it appears. */
export function registerSecret(value: string | undefined): void {
  const trimmed = value?.trim();
  if (trimmed !== undefined && trimmed.length >= 8) secretValues.add(trimmed);
}

/**
 * Redact what must never reach a log. Registered configured values are masked
 * first, longest first, so a URL carrying another secret is handled. Then a
 * 64-byte hex value is a private key or a signature, and a bearer/query token
 * is a token. Addresses and CIDs stay readable because they are public.
 */
export function redact(input: string): string {
  let output = input;
  const secrets = [...secretValues].sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    output = output.replaceAll(secret, '<redacted>');
  }
  return output
    .replace(/0x[0-9a-fA-F]{64}/g, '0x<redacted>')
    .replace(/([?&](?:api[-_]?key|key|token|auth)=)[^&\s"']+/gi, '$1<redacted>')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1<redacted>');
}

// ---------------------------------------------------------------------------
// Opening the live context
// ---------------------------------------------------------------------------

/**
 * Prepare the temp state, resolve the publication, and prove the preconditions
 * that must hold before the first paid write. Throws on any failed precondition
 * with the names and Safes needed to fix it; no transaction is sent here.
 */
export async function openLiveContext(): Promise<LiveContext> {
  const env = loadLiveEnv();
  registerSecret(env.S2S_PRIVATE_KEY);
  registerSecret(env.LIT_USAGE_KEY);
  registerSecret(env.S2S_RPC_L1);
  registerSecret(env.S2S_RPC_L2);
  registerSecret(env.MAINNET_RPC_URL);
  registerSecret(env.BASE_RPC_URL);
  registerSecret(env.S2S_BUNDLER_URL);
  registerSecret(env.S2S_KUBO_GATEWAY);
  registerSecret(env.S2S_GATEWAY_URL);
  const publication = env.S2S_LIVE_PUBLICATION?.trim() ?? DEFAULT_PUBLICATION;
  if (!publication.includes('.')) {
    throw new Error(
      `S2S_LIVE_PUBLICATION '${publication}' is not an ENS name; expected e.g. ${DEFAULT_PUBLICATION}`,
    );
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 's2s-live-'));
  try {
    const xdgRoot = join(tempRoot, 'xdg');
    const configDir = join(xdgRoot, 's2s');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    chmodSync(xdgRoot, 0o700);
    chmodSync(configDir, 0o700);
    copyStoreFiles(configDir, env);

    const childEnv: NodeJS.ProcessEnv = { ...env, XDG_CONFIG_HOME: xdgRoot };
    delete childEnv.S2S_PRIVATE_KEY;

    const { binary, version: cliVersion } = resolveBinary(env);
    const authors = readAuthors(configDir, env);
    const config = readCliConfig(binary, childEnv);
    for (const url of config.rpc.l1) registerSecret(url);
    for (const url of config.rpc.l2) registerSecret(url);
    preflightEnvSurface(config);
    preflightKeyShadowing(env, configDir);

    const l1 = createPublicClient({
      chain: mainnet,
      transport: http(firstRpc(config.rpc.l1, 'L1', env, ['S2S_RPC_L1', 'MAINNET_RPC_URL'])),
    });
    const l2 = createPublicClient({
      chain: base,
      transport: http(firstRpc(config.rpc.l2, 'L2', env, ['S2S_RPC_L2', 'BASE_RPC_URL'])),
    });

    const shared = await import('@s2s/soul2soul-shared');
    const contracts = await import('@s2s/publication-contracts');

    let manifest;
    try {
      manifest = await shared.getManifest(
        l1 as unknown as Parameters<typeof shared.getManifest>[0],
        l2 as unknown as Parameters<typeof shared.getManifest>[1],
      );
    } catch (error) {
      throw new Error(
        `could not read the protocol manifest over the configured RPC: ${redact(errorMessage(error))}`,
      );
    }

    const configuredRegistry = config.ens.registry?.trim();
    const ensRegistry = configuredRegistry?.length ? configuredRegistry : manifest.ensRegistry;
    if (!isAddress(ensRegistry)) {
      throw new Error(
        `the ENS registry '${ensRegistry}' is not an address; set S2S_ENS_REGISTRY or ens.registry`,
      );
    }

    let resolvedSafe: Address;
    try {
      const resolved = await shared.resolvePublicationSafe(
        l1 as unknown as Parameters<typeof shared.resolvePublicationSafe>[0],
        getAddress(ensRegistry),
        shared.subdomainOf(publication),
      );
      resolvedSafe = resolved.address;
    } catch (error) {
      throw new Error(
        `could not resolve ${publication} through the ENS registry ${getAddress(ensRegistry)}: ${redact(errorMessage(error))}`,
      );
    }

    if (/^0x0{40}$/i.test(resolvedSafe)) {
      throw new Error(
        `${publication} resolves to the zero address through the ENS registry ${getAddress(ensRegistry)}; ` +
          'the name is not registered or does not own a Safe',
      );
    }

    const factory = usableAddress(manifest.publicationFactory);
    let modules;
    try {
      modules = await shared.resolvePublicationModules(
        l2 as unknown as Parameters<typeof shared.resolvePublicationModules>[0],
        resolvedSafe,
        factory,
      );
    } catch (error) {
      throw new Error(
        `could not read the modules of the Safe ${resolvedSafe} for ${publication}: ${redact(errorMessage(error))}`,
      );
    }
    if (!modules.publicationModule) {
      throw new Error(
        `the Safe ${resolvedSafe} for ${publication} has no enabled S2S publication module; cannot read whitelist or agreements`,
      );
    }
    const publicationModule = modules.publicationModule;

    const flags = await Promise.all(
      authors.map(async (author) => ({
        author,
        authorWhitelisted: await l2.readContract({
          address: publicationModule,
          abi: contracts.S2SPublicationModuleV0_1,
          functionName: 'isWhitelistedAuthor',
          args: [author.safe],
        }),
      })),
    );
    const listed = flags.filter((entry) => entry.authorWhitelisted).map((entry) => entry.author);
    const listedPairs = authors.map((author) => `${author.name} ${author.safe}`).join(' and ');

    if (listed.length !== 1) {
      throw new Error(
        `${publication} (${resolvedSafe}) whitelists ${String(listed.length)} of the suite authors as authors: ` +
          `${listedPairs}. Whitelist exactly one of them as an author from the publication Safe ` +
          '(safe-app → Whitelists tab) before running the paid suite.',
      );
    }

    const listedAuthor = listed.at(0);
    if (!listedAuthor) {
      throw new Error('the whitelist read returned no listed author');
    }
    const unlistedEntry = flags.find((entry) => entry.author.name !== listedAuthor.name);
    if (!unlistedEntry) {
      throw new Error('could not split the two suite authors into listed/unlisted');
    }
    // The unlisted author needs no further role. Their leg is: a publish refused by the
    // publication module, an offer on their own genesis, the Safe's accept, a republish
    // through the Safe, and a revoke of their own genesis. The developer list plays no part
    // in any of those paths; requiring one here demanded a role the flow never reads.
    const unlistedAuthor = unlistedEntry.author;

    const explicitAccept = env.S2S_LIVE_ACCEPT_AUTHOR?.trim();
    const acceptName = explicitAccept ?? listedAuthor.name;
    const storedAuthors = readStoredAuthors(configDir);
    const requestedAccept = storedAuthors.find((author) => author.name === acceptName);
    if (!requestedAccept) {
      throw new Error(
        `S2S_LIVE_ACCEPT_AUTHOR '${acceptName}' is not a stored author in authors.json; ` +
          `expected one of ${storedAuthors.map((author) => author.name).join(', ')}`,
      );
    }
    let acceptAuthor = requestedAccept;

    const owners = (await l2.readContract({
      address: resolvedSafe,
      abi: shared.safeAbi,
      functionName: 'getOwners',
    })) as readonly Address[];
    const ownerSet = new Set(owners.map((owner) => owner.toLowerCase()));

    // `publication accept` is signed by a stored author that owns the publication Safe:
    // directly, or through a contract owner that answers `isOwner(eoa)`. Asked once per
    // candidate, so the pick below costs one read per owner in the worst case.
    const canAccept = async (author: LiveAuthor): Promise<boolean> => {
      if (ownerSet.has(author.eoa.toLowerCase()) || ownerSet.has(author.safe.toLowerCase())) {
        return true;
      }
      for (const owner of owners) {
        const code = await l2.getCode({ address: owner });
        if (!code || code === '0x') continue;
        try {
          const answers = await l2.readContract({
            address: owner,
            abi: shared.safeAbi,
            functionName: 'isOwner',
            args: [author.eoa],
          });
          if (answers) return true;
        } catch {
          // An owner that does not answer isOwner is not a signing surface for this EOA.
        }
      }
      return false;
    };

    if (!(await canAccept(acceptAuthor))) {
      // The listed author is only the default; the accept has to be an owner. Pick a stored
      // owner before failing, so a store that holds one does not need the env var at all.
      let ownerAuthor: LiveAuthor | undefined;
      if (!explicitAccept) {
        for (const candidate of storedAuthors) {
          if (candidate.name === acceptAuthor.name) continue;
          if (await canAccept(candidate)) {
            ownerAuthor = candidate;
            break;
          }
        }
      }
      if (!ownerAuthor) {
        throw new Error(
          `publication accept cannot sign for ${publication} (${resolvedSafe}): accept author ` +
            `'${acceptAuthor.name}' safe ${acceptAuthor.safe} eoa ${acceptAuthor.eoa} is not a direct owner ` +
            'and no contract owner reports it as an owner, and no other stored author does either. ' +
            'Add that Safe as an owner, store an owner in authors.json, or accept manually.',
        );
      }
      acceptAuthor = ownerAuthor;
    }

    let manifestVersion: string | null = null;
    if (modules.configModule) {
      try {
        const value = await l2.readContract({
          address: modules.configModule,
          abi: contracts.S2SRecordsModuleV0_1,
          functionName: 'getRecord',
          args: [shared.MANIFEST_VERSION_KEY],
        });
        manifestVersion =
          typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
      } catch {
        manifestVersion = null;
      }
    }

    const gatewayBases = parseGateways(env.S2S_LIVE_GATEWAY);

    const runId = Date.now().toString(36);
    const readHasAgreement = async (genesis: string): Promise<boolean> => {
      const id = shared.toBytes32Id(genesis) as Hex;
      return await l2.readContract({
        address: publicationModule,
        abi: contracts.S2SPublicationModuleV0_1,
        functionName: 'hasAgreement',
        args: [id],
      });
    };

    console.log(
      `live: publication ${publication} safe=${resolvedSafe} ` +
        `configModule=${modules.configModule ?? '(none)'} publicationModule=${publicationModule}`,
    );
    console.log(
      `live: environment=${config.environment} protocolManifest=${manifest.version} ` +
        `manifest_version=${manifestVersion ?? '(none)'}`,
    );
    console.log(
      `live: authors ${listedAuthor.name}=${listedAuthor.safe} (listed), ` +
        `${unlistedAuthor.name}=${unlistedAuthor.safe} (unlisted); accept-as=${acceptAuthor.name}`,
    );
    console.log(`live: run=${runId}; temp XDG=${xdgRoot}`);
    console.log(`live: cli ${cliVersion} (${binary})`);
    console.log(
      `live: gateway read=${gatewayBases.join(', ')}; CLI IPFS=${config.ipfs.primary?.url ?? '(builtin)'}`,
    );

    return {
      repoRoot: REPO_ROOT,
      tempRoot,
      xdgRoot,
      binary,
      cliVersion,
      env: childEnv,
      publication,
      publicationSafe: resolvedSafe,
      configModule: modules.configModule,
      publicationModule,
      manifestVersion,
      protocolManifestVersion: manifest.version,
      environment: config.environment,
      authors,
      listed: listedAuthor,
      unlisted: unlistedAuthor,
      acceptAuthor,
      runId,
      gatewayBases,
      readHasAgreement,
    };
  } catch (error) {
    discardTemp(tempRoot);
    throw error;
  }
}

export function closeLiveContext(ctx: LiveContext): void {
  discardTemp(ctx.tempRoot);
}

function discardTemp(tempRoot: string): void {
  if (process.env.S2S_LIVE_KEEP === '1') {
    console.log(`live: kept ${tempRoot} (S2S_LIVE_KEEP=1)`);
    return;
  }
  rmSync(tempRoot, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Environment, config, stores
// ---------------------------------------------------------------------------

/**
 * Resolve the CLI the suite will spawn: S2S_BIN when set, else `s2s` on PATH.
 * The suite runs the installed binary, never a package build, so a binary that
 * cannot report its version stops the run before any transaction.
 */
function resolveBinary(env: NodeJS.ProcessEnv): { binary: string; version: string } {
  const configured = env.S2S_BIN?.trim();
  const binary = configured !== undefined && configured.length > 0 ? configured : 's2s';
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    throw new Error(
      `the paid suite runs the installed CLI; '${binary}' is not runnable ` +
        '(set S2S_BIN or put s2s on PATH)',
    );
  }
  return { binary, version: result.stdout.trim() };
}

function loadLiveEnv(): NodeJS.ProcessEnv {
  const explicit = process.env.S2S_LIVE_ENV_FILE?.trim();
  const file = explicit !== undefined && explicit.length > 0 ? explicit : join(REPO_ROOT, '.env');
  if (!existsSync(file)) {
    if (explicit) {
      throw new Error(`S2S_LIVE_ENV_FILE points at ${explicit}, which does not exist`);
    }
    return { ...process.env };
  }
  const fileEnv = parseDotenv(readFileSync(file, 'utf8'));
  return { ...fileEnv, ...process.env };
}

function realConfigDir(env: NodeJS.ProcessEnv): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const root = xdg && xdg.length > 0 ? xdg : join(homedir(), '.config');
  return join(root, 's2s');
}

function copyStoreFiles(configDir: string, env: NodeJS.ProcessEnv): void {
  const source = realConfigDir(env);
  for (const name of STORE_FILES) {
    const from = join(source, name);
    if (!existsSync(from)) continue;
    const to = join(configDir, name);
    copyFileSync(from, to);
    chmodSync(to, 0o600);
  }
  if (!existsSync(join(configDir, 'authors.json'))) {
    throw new Error(
      `no authors.json at ${join(source, 'authors.json')}; store the suite authors with 's2s author new', ` +
        'or copy test/live/fixtures/authors.json there and fill each privateKey',
    );
  }
}

function readAuthors(configDir: string, env: NodeJS.ProcessEnv): LiveAuthor[] {
  const names = (env.S2S_LIVE_AUTHORS?.trim() ?? DEFAULT_AUTHORS)
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length !== 2 || new Set(names).size !== 2) {
    throw new Error(
      `S2S_LIVE_AUTHORS must name exactly two distinct stored authors; got '${names.join(',')}'`,
    );
  }

  const store = readJson(join(configDir, 'authors.json')) as AuthorsFile;
  return names.map((name) => {
    const safe = store.authors?.[name]?.safe;
    if (typeof safe !== 'string' || !isAddress(safe)) {
      throw new Error(
        `stored author '${name}' has no valid Safe in the copied authors.json; store it with 's2s author new' (or check the store) before the suite`,
      );
    }
    const key = store.authors?.[name]?.privateKey;
    if (typeof key !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(key)) {
      throw new Error(
        `stored author '${name}' has no usable private key in the copied authors.json; ` +
          `store it with 's2s author new' before the paid suite`,
      );
    }
    return { name, safe: getAddress(safe), eoa: privateKeyToAccount(key as Hex).address };
  });
}

function readStoredAuthors(configDir: string): LiveAuthor[] {
  const store = readJson(join(configDir, 'authors.json')) as AuthorsFile;
  return Object.entries(store.authors ?? {}).flatMap(([name, row]) => {
    const safe = row.safe;
    const key = row.privateKey;
    if (typeof safe !== 'string' || !isAddress(safe)) return [];
    if (typeof key !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(key)) return [];
    return [{ name, safe: getAddress(safe), eoa: privateKeyToAccount(key as Hex).address }];
  });
}

/**
 * Read the config the installed CLI resolves for the copied store. Secrets are
 * already masked by the CLI; the values are mapped but never logged.
 */
function readCliConfig(binary: string, env: NodeJS.ProcessEnv): LiveCliConfig {
  const run = spawnCli(binary, ['config', 'list'], env);
  if (!run.json.ok) {
    throw new Error(
      `config list failed (${run.json.code}): ${redact(run.json.error)}\n${formatRun(run)}`,
    );
  }

  const envelope = asRecord(run.json) ?? {};
  const config = asRecord(envelope.config) ?? {};
  const derived = asRecord(envelope.derived) ?? {};
  const rpc = asRecord(config.rpc);
  const custom = asRecord(rpc?.custom);
  const lit = asRecord(config.lit);
  const bundler = asRecord(config.bundler);
  const gateway = asRecord(config.gateway);
  const ens = asRecord(config.ens);

  return {
    environment: text(config.environment) ?? 'prod',
    rpc: { l1: stringList(custom?.l1), l2: stringList(custom?.l2) },
    lit: { usageKey: text(lit?.usageKey) },
    bundler: { url: text(bundler?.url) },
    gateway: { url: text(gateway?.url) },
    ipfs: { primary: { url: firstIpfsUrl(asRecord(config.ipfs)) } },
    ens: { registry: text(ens?.registry) },
    eoa: text(derived.eoa),
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function firstIpfsUrl(ipfs: Record<string, unknown> | undefined): string | undefined {
  for (const entry of Object.values(ipfs ?? {})) {
    const url = text(asRecord(entry)?.url);
    if (url) return url;
  }
  return undefined;
}

function preflightEnvSurface(config: LiveCliConfig): void {
  if (!config.rpc.l1[0] || !config.rpc.l2[0]) {
    throw new Error(
      'the live suite needs both RPCs: set S2S_RPC_L1 and S2S_RPC_L2 (or MAINNET_RPC_URL / BASE_RPC_URL), ' +
        'or store rpc.custom.l1 and rpc.custom.l2 in custom.json',
    );
  }
  if (!config.lit.usageKey?.trim()) {
    throw new Error(
      'the live suite needs a Lit usage key: set LIT_USAGE_KEY or store lit.usageKey in custom.json',
    );
  }
  if (!config.bundler.url?.trim() && !config.gateway.url?.trim()) {
    throw new Error(
      'the live suite needs an ERC-4337 surface: set S2S_BUNDLER_URL, or a gateway origin ' +
        '(S2S_GATEWAY_URL / gateway.url) for the Pimlico route',
    );
  }
  if (!config.ipfs.primary?.url?.trim() && !config.gateway.url?.trim()) {
    throw new Error(
      'the live suite needs an IPFS upload surface: set S2S_KUBO_GATEWAY or a gateway origin ' +
        '(S2S_GATEWAY_URL / gateway.url)',
    );
  }
  if (!config.eoa) {
    throw new Error(
      'the installed CLI resolved no EOA for the active author; author writes cannot be signed. ' +
        `Store a key with 's2s author new' and switch to that author`,
    );
  }
}

function preflightKeyShadowing(env: NodeJS.ProcessEnv, configDir: string): void {
  const projectFile = join(REPO_ROOT, '.s2sconfig.json');
  const customFile = join(configDir, 'custom.json');
  const shadows = [
    typeof env.S2S_PRIVATE_KEY === 'string' && env.S2S_PRIVATE_KEY.trim().length > 0
      ? 'S2S_PRIVATE_KEY'
      : undefined,
    hasPrivateKeyField(projectFile) ? `${projectFile} privateKey` : undefined,
    hasPrivateKeyField(customFile) ? `${customFile} privateKey` : undefined,
  ].filter((name): name is string => name !== undefined);
  if (shadows.length === 0) return;
  throw new Error(
    `the suite switches authors through authors.json; ${shadows.join(', ')} shadows it. ` +
      'Unset it for this run.',
  );
}

/** True when the JSON object at `path` carries a `privateKey` field at its top level. */
function hasPrivateKeyField(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    return Object.prototype.hasOwnProperty.call(parsed, 'privateKey');
  } catch {
    return false;
  }
}

function firstRpc(
  urls: string[],
  layer: string,
  env: NodeJS.ProcessEnv,
  keys: readonly string[],
): string {
  const fromConfig = urls.find((candidate) => candidate.trim().length > 0);
  if (fromConfig) return fromConfig;
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  throw new Error(`no ${layer} RPC URL resolved`);
}

function usableAddress(value: string | undefined): Address | undefined {
  if (!value || !isAddress(value)) return undefined;
  return /^0x0{40}$/i.test(value) ? undefined : getAddress(value);
}

function parseGateways(value: string | undefined): string[] {
  const raw = value?.trim() ?? DEFAULT_GATEWAY;
  const gateways = raw
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter((entry) => entry.length > 0);
  if (gateways.length === 0) {
    throw new Error(`S2S_LIVE_GATEWAY '${raw}' names no gateway`);
  }
  return gateways;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`could not read ${path}: ${redact(errorMessage(error))}`);
  }
}

// ---------------------------------------------------------------------------
// CLI spawning
// ---------------------------------------------------------------------------

/**
 * Spawn the installed CLI with `--json`. Stdout is the envelope; stderr is
 * progress and warnings. A missing or malformed envelope is a harness failure,
 * reported with both streams redacted.
 */
export function spawnCli(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 30 * 60 * 1_000,
): CliRun {
  const result = spawnSync(binary, [...args, '--json'], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
  });

  const stdout = result.stdout;
  const stderr = result.stderr;
  if (result.error) {
    throw new Error(
      `could not run the CLI: ${redact(result.error.message)}\n${formatStreams(result.status, stdout, stderr)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new Error(
      `the CLI did not print one JSON envelope\n${formatStreams(result.status, stdout, stderr)}`,
    );
  }
  if (!isEnvelope(parsed)) {
    throw new Error(
      `the CLI printed an unrecognised envelope\n${formatStreams(result.status, stdout, stderr)}`,
    );
  }

  return { status: result.status, stdout, stderr, json: parsed };
}

export function runCli(ctx: LiveContext, args: readonly string[]): CliRun {
  return spawnCli(ctx.binary, args, ctx.env);
}

export function switchAuthor(ctx: LiveContext, name: string): void {
  const run = runCli(ctx, ['author', 'switch', name]);
  expectOk(run, `author switch ${name}`);
}

export function expectOk(run: CliRun, what: string): CliSuccess {
  if (!run.json.ok) {
    throw new Error(
      `${what} failed (${run.json.code}): ${redact(run.json.error)}\n${formatRun(run)}`,
    );
  }
  return run.json;
}

export function formatRun(run: CliRun): string {
  return formatStreams(run.status, run.stdout, run.stderr);
}

function formatStreams(status: number | null, stdout: string, stderr: string): string {
  return [
    `exit: ${String(status)}`,
    'stdout:',
    redact(stdout).trimEnd(),
    'stderr:',
    redact(stderr).trimEnd(),
  ].join('\n');
}

function isEnvelope(value: unknown): value is CliEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1 || typeof record.ok !== 'boolean') return false;
  if (record.ok) return true;
  return typeof record.code === 'string' && typeof record.error === 'string';
}

// ---------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------

/**
 * Write a plaintext note whose title, slug and body marker are unique to this
 * run. The note lives under the temp root; it is the file `author publish` and
 * `author revoke` read.
 */
export function writeLiveNote(ctx: LiveContext, label: string): LiveNote {
  const safeLabel = label.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const runId = `${ctx.runId}-${safeLabel}`;
  const slug = `live-${safeLabel}-${ctx.runId}`;
  const title = `Live ${label} ${ctx.runId}`;
  const marker = `LIVE-${runId}`;

  const notesDir = join(ctx.tempRoot, 'notes');
  mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  const path = join(notesDir, `${safeLabel}.md`);
  const body = [
    '---',
    `title: ${title}`,
    `slug: ${slug}`,
    'post_type: post',
    `publications: [${ctx.publication}]`,
    '---',
    '',
    `# ${title}`,
    '',
    `Marker: ${marker}`,
    '',
  ].join('\n');
  writeFileSync(path, body, { encoding: 'utf8', mode: 0o600 });
  return { path, slug, title, marker };
}

// ---------------------------------------------------------------------------
// Gateway assertions
// ---------------------------------------------------------------------------

interface FetchResult {
  ok: boolean;
  status: number;
  text: string;
  error?: string;
}

interface PresentInspection {
  hits: string[];
  watched: string[];
  status: string;
}

interface GoneInspection {
  reachable: boolean;
  hits: string[];
  status: string;
}

/**
 * Poll the gateways until the marker (or the page title on the home listing) is
 * served under `rootCid`. Returns every path inspected, so the negative check
 * can revisit exactly those paths under the new root even when the hit was the
 * title on the home listing rather than a post body.
 */
export async function assertPagePresent(
  ctx: LiveContext,
  rootCid: string,
  note: LiveNote,
  seedPaths: readonly string[] = [],
  options: { timeoutMs?: number } = {},
): Promise<string[]> {
  const timeoutMs = options.timeoutMs ?? PRESENT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let last = 'no gateway answered';

  for (;;) {
    const inspection = await inspectPresent(ctx, rootCid, note, seedPaths);
    if (inspection.hits.length > 0) return inspection.watched;
    last = inspection.status;

    if (Date.now() >= deadline) {
      throw new Error(
        `page for ${note.slug} was not served under ${rootCid} after ${String(
          Math.round(timeoutMs / 1_000),
        )}s. Last: ${redact(last)}`,
      );
    }
    await sleep(POLL_MS);
  }
}

/**
 * Poll the gateways until the new root is reachable and no home page or
 * candidate path serves the marker. A root that never becomes reachable is a
 * failure, not an absence: a 404 cannot prove the page was removed.
 */
export async function assertPageGone(
  ctx: LiveContext,
  rootCid: string,
  note: LiveNote,
  knownPaths: readonly string[] = [],
  options: { timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? PRESENT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let last = 'no gateway answered';
  let reachable = false;

  for (;;) {
    const inspection = await inspectGone(ctx, rootCid, note, knownPaths);
    reachable = inspection.reachable;
    last = inspection.status;

    if (inspection.reachable && inspection.hits.length === 0) return;

    if (Date.now() >= deadline) {
      if (!reachable) {
        throw new Error(
          `could not fetch the new root ${rootCid} after ${String(
            Math.round(timeoutMs / 1_000),
          )}s; absence is unproven. Last: ${redact(last)}`,
        );
      }
      throw new Error(
        `marker '${note.marker}' is still served under ${rootCid} at ${inspection.hits.join(
          ', ',
        )} after ${String(Math.round(timeoutMs / 1_000))}s. Last: ${redact(last)}`,
      );
    }
    await sleep(POLL_MS);
  }
}

async function inspectPresent(
  ctx: LiveContext,
  rootCid: string,
  note: LiveNote,
  seedPaths: readonly string[],
): Promise<PresentInspection> {
  const hits = new Set<string>();
  const watched = new Set<string>();
  const statuses: string[] = [];

  for (const gateway of ctx.gatewayBases) {
    const base = `${gateway}/${rootCid}`;
    const home = await fetchText(`${base}/`);
    if (!home.ok) {
      statuses.push(`${base}/ -> ${String(home.status)}${home.error ? ` (${home.error})` : ''}`);
      continue;
    }

    const candidates = candidatePaths(home.text, note.slug, seedPaths);
    if (home.text.includes(note.marker) || home.text.includes(note.title)) {
      hits.add('/');
      watched.add('/');
    }
    for (const path of candidates) {
      watched.add(path);
      const page = await fetchText(`${base}${path}`);
      if (page.ok && page.text.includes(note.marker)) hits.add(path);
    }
    statuses.push(`${base} -> home ${String(home.status)}, ${String(candidates.size)} candidates`);
  }

  return {
    hits: [...hits],
    watched: [...watched],
    status: statuses.length > 0 ? statuses.join('; ') : 'no gateway answered',
  };
}

async function inspectGone(
  ctx: LiveContext,
  rootCid: string,
  note: LiveNote,
  knownPaths: readonly string[],
): Promise<GoneInspection> {
  const hits = new Set<string>();
  const statuses: string[] = [];
  let reachable = false;

  for (const gateway of ctx.gatewayBases) {
    const base = `${gateway}/${rootCid}`;
    const home = await fetchText(`${base}/`);
    if (!home.ok) {
      statuses.push(`${base}/ -> ${String(home.status)}${home.error ? ` (${home.error})` : ''}`);
      continue;
    }
    reachable = true;

    const candidates = candidatePaths(home.text, note.slug, knownPaths);
    if (home.text.includes(note.marker)) hits.add('/');
    if (home.text.includes(note.title)) hits.add('/ (title)');
    for (const path of candidates) {
      const page = await fetchText(`${base}${path}`);
      if (page.ok && page.text.includes(note.marker)) hits.add(path);
    }
    statuses.push(
      `${base} -> home ${String(home.status)}, marker ${hits.size > 0 ? 'present' : 'absent'}`,
    );
  }

  return {
    reachable,
    hits: [...hits],
    status: statuses.length > 0 ? statuses.join('; ') : 'no gateway answered',
  };
}

function candidatePaths(homeHtml: string, slug: string, seedPaths: readonly string[]): Set<string> {
  const candidates = new Set<string>();
  for (const seed of seedPaths) {
    const path = normalizePath(seed);
    if (path) candidates.add(path);
  }
  for (const href of hrefsContainingSlug(homeHtml, slug)) {
    const path = pathForHref(href);
    if (path) candidates.add(path);
  }
  candidates.add(`/${slug}/`);
  candidates.add(`/posts/${slug}/`);
  return candidates;
}

function hrefsContainingSlug(html: string, slug: string): string[] {
  const hrefs: string[] = [];
  const pattern = /href\s*=\s*["']([^"']+)["']/gi;
  for (const match of html.matchAll(pattern)) {
    const href = match.at(1);
    if (href?.includes(slug)) hrefs.push(href);
  }
  return hrefs;
}

function pathForHref(href: string): string | undefined {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  try {
    const url = new URL(trimmed, 'https://gateway.invalid');
    return url.pathname.startsWith('/') ? url.pathname : `/${url.pathname}`;
  } catch {
    return undefined;
  }
}

function normalizePath(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) return pathForHref(trimmed);
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

async function fetchText(url: string): Promise<FetchResult> {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    return { ok: response.ok, status: response.status, text };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      text: '',
      error: redact(errorMessage(error)),
    };
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
