// ============================================================================
// CliContext — the assembled dependency graph for a command run.
//
// Built once per invocation from the loaded config + output sink. Everything
// a command touches hangs off this object (no globals, no plugin state).
// ============================================================================

import {
  getManifest,
  LitService,
  S2SIPFSMethods,
  type S2SManifest,
} from '@s2s/soul2soul-shared';
import { createPublicClient, http, type Address } from 'viem';
import { mainnet, base } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import type { TxRunner } from '@s2s/soul2soul-shared';

import { createEoaRunner } from '../adapters/tx-runner';
import { createAuthorWriteRunner, storedSafeInUse } from './author-safe';
import { activeAuthorRecord, readAuthors } from './authors';
import { createLitService } from '../adapters/lit';
import { createIpfs } from '../adapters/ipfs';
import { buildRpcEndpoints, type RpcEndpoints } from '../adapters/rpc';
import { SafeAuthorSigner, type SafeAuthorRead } from '../adapters/safe-author-signer';
import { ViemTypedDataSigner } from '../adapters/signer';
import { requireSetting, type CliConfig } from './config';
import type { PublicationService } from './service';
import type { CliOut } from '../lib/out';

export interface CliContext {
  config: CliConfig;
  out: CliOut;
  /**
   * Mainnet (L1) + Base (L2) public clients, cast to the exact type shared's
   * chain-bound helpers expect. author-cli pins typescript 5.9.x while shared
   * builds against 7.0.2, so pnpm resolves two physical viem copies; the cast
   * (typed via Parameters, no `any`) bridges the structurally-identical
   * PublicClient across that copy boundary.
   */
  l1: SharedPublicClient;
  l2: SharedPublicClient;
  rpcs: RpcEndpoints;
  protocolInfo: S2SManifest;
  /**
   * The manifest version `--manifest-version` forced this run to, when given.
   * It wins over both the protocol's current document (`protocolInfo`) and a
   * publication's own `manifest_version` pin.
   */
  manifestVersion?: string;
  lit: LitService;
  ipfs: S2SIPFSMethods;
  /**
   * The EOA's typed-data signer. The key owns the author Safe; it is not the
   * author, so no authorship proof is signed here. The content builder still
   * takes it for the interface, and the Safe path never calls it.
   */
  signer: ViemTypedDataSigner;
  /**
   * The Safe's signer for one Safe address, memoised per run. `sign` produces
   * packed ERC-1271 bytes, `signAuth` the `lit actions auth` proof. A second
   * argument names the contract Safe that owns it, for the proofs that sign as
   * the publication Safe rather than as the author Safe.
   */
  safeAuthorSigner: (safe: Address, nestedOwner?: Address) => SafeAuthorSigner;
  eoaAddress: Address;
  /**
   * EOA runner for L2. Reads and non-identity work ONLY — it is never used for
   * an author write, because the on-chain author is the Safe (see
   * `authorRunner` and `S2SPublicationModuleV0_1.makeOffer`). The EOA's only role
   * is owning the Safe; every authorship proof is the Safe's.
   */
  l2Runner: TxRunner;
  /**
   * Runner for author writes (`makeOffer` / `retract`): the author Safe via
   * ERC-4337, so `msg.sender` — and therefore `genesisAuthor` — is the Safe.
   * Lazily built and memoised: commands that never write on chain (upload,
   * preview, address, config) must not need a bundler or a Safe.
   */
  authorRunner: () => Promise<TxRunner>;
  /** ENS registry address for publication resolution. */
  ensRegistry: Address;
}

/** The PublicClient type that shared's chain helpers consume. */
type SharedPublicClient = Parameters<typeof getManifest>[1];

/**
 * The encrypt action CID: the config/env value when set, else the protocol's
 * own record (`protocolInfo.litActions.encrypt`, read with every other action
 * record in shared's `getManifest`). The key itself is not named here: one
 * batch of record keys exists, and it lives in shared.
 *
 * The config value short-circuits, so a machine that sets it does not depend on
 * the record being written. `protocolInfo` is a parameter so the precedence is
 * testable without a chain.
 */
export function resolveEncryptActionCid(
  config: CliConfig,
  protocolInfo: Pick<S2SManifest, 'litActions'>,
): string | undefined {
  const configured = config.lit.encryptActionCid;
  if (configured !== undefined && configured.trim() !== '') return configured;
  const record = protocolInfo.litActions.encrypt;
  return record !== undefined && record.trim() !== '' ? record : undefined;
}

/**
 * The decrypt action CID, resolved exactly like the encrypt one: the config/env
 * value first (`LIT_DECRYPT_ACTION_CID` / `lit.decryptActionCid`), then
 * `manifest.litActions.decrypt`. Two leaves, not one: the actions are separate
 * bundles, swapped one at a time.
 */
export function resolveDecryptActionCid(
  config: CliConfig,
  protocolInfo: Pick<S2SManifest, 'litActions'>,
): string | undefined {
  const configured = config.lit.decryptActionCid;
  if (configured !== undefined && configured.trim() !== '') return configured;
  const record = protocolInfo.litActions.decrypt;
  return record !== undefined && record.trim() !== '' ? record : undefined;
}

/**
 * Warn on stderr when the env key shadows the active stored author.
 *
 * `S2S_PRIVATE_KEY` outranks the store, so a shell export (or a `.env` line)
 * silently overrides `s2s author switch` — the CLI then signs as a key the user
 * did not select, and nothing in the result says so. stderr only: the stdout
 * contract (one document, `--json` parsed by hosts) is untouched.
 */
function warnEnvShadowsActiveAuthor(out: CliOut, config: CliConfig): void {
  if (config.author?.source !== 'env' || config.privateKey === undefined) return;
  const active = activeAuthorRecord(readAuthors());
  if (!active) return;
  if (active.privateKey.toLowerCase() === config.privateKey.toLowerCase()) return;
  out.warn(
    `S2S_PRIVATE_KEY overrides active author '${active.name}' — unset it to sign as that author`,
  );
}

/**
 * The manifest a publication runs.
 *
 * A publication pins a version on its records module (`manifest_version`), and
 * a release reaches it only when that pin moves — the protocol's current
 * document can name a different version's action CIDs. A publication that pins
 * nothing runs the current document. The read is cached on the service, so one
 * command asks the chain once per publication.
 *
 * `--manifest-version` is outside that mechanism: it answers the forced
 * document for every read, so neither the pin nor the current document decides
 * which actions run. A pin naming another version is reported, not followed.
 */
export async function manifestFor(
  ctx: CliContext,
  service: PublicationService,
): Promise<S2SManifest> {
  if (ctx.manifestVersion) {
    const pinned = service.manifestVersion?.trim();
    if (pinned && pinned !== ctx.manifestVersion) {
      ctx.out.warn(
        `--manifest-version ${ctx.manifestVersion} overrides the version ${service.subdomain} pins ('${pinned}')`,
      );
    }
    return ctx.protocolInfo;
  }

  const version = service.manifestVersion;
  if (!version || version === ctx.protocolInfo.version) return ctx.protocolInfo;
  if (!service.pinnedManifest) {
    try {
      service.pinnedManifest = await getManifest(ctx.l1, ctx.l2, version);
    } catch (error) {
      // A pin the manifest module does not carry is a publication that cannot
      // resolve its own actions; refusing every command would strand it. Say it
      // plainly and run the current document, which is what the site does too.
      ctx.out.warn(
        `${service.subdomain} pins manifest version '${version}', which the manifest module does not carry ` +
          `(${(error as Error).message}) — running the current version ${ctx.protocolInfo.version}`,
      );
      return ctx.protocolInfo;
    }
  }
  return service.pinnedManifest;
}

/**
 * Build the full context. Requires S2S_PRIVATE_KEY for any authoring command;
 * callers that only need `new` still pass the key (it funds the Safe).
 */
export async function buildContext(
  out: CliOut,
  config: CliConfig,
  manifestVersion?: string,
): Promise<CliContext> {
  const privateKey = requireSetting(config.privateKey, 'S2S_PRIVATE_KEY');
  warnEnvShadowsActiveAuthor(out, config);

  const rpcs = buildRpcEndpoints(config);
  const l1Rpc = rpcs.L1[0];
  const l2Rpc = rpcs.L2[0];
  if (!l1Rpc || !l2Rpc) {
    throw new Error(
      'No RPC endpoints configured. Set them in the environment (S2S_RPC_L1 / S2S_RPC_L2, or MAINNET_RPC_URL / BASE_RPC_URL), or store them with `s2s config set rpc.custom.l1 <url>` / `s2s config set rpc.custom.l2 <url>` — `s2s setup` asks for them too.',
    );
  }

  const l1 = createPublicClient({ chain: mainnet, transport: http(l1Rpc) }) as SharedPublicClient;
  const l2 = createPublicClient({ chain: base, transport: http(l2Rpc) }) as SharedPublicClient;

  const protocolInfo = manifestVersion
    ? await getManifest(l1, l2, manifestVersion)
    : await getManifest(l1, l2);
  const ensRegistry = (config.ens.registry ?? protocolInfo.ensRegistry) as Address;
  const encryptActionCid = resolveEncryptActionCid(config, protocolInfo);
  const decryptActionCid = resolveDecryptActionCid(config, protocolInfo);

  const account = privateKeyToAccount(privateKey as `0x${string}`);
  const signer = new ViemTypedDataSigner(account);

  // One signer per Safe. The chain id is the L2 client's, not a constant: the
  // Safe answers `isValidSignature` on the chain its domain names.
  const chainId = l2.chain?.id;
  if (chainId === undefined) {
    throw new Error('the L2 client has no chain — the author Safe signature needs one');
  }
  const safeSigners = new Map<string, SafeAuthorSigner>();
  const safeAuthorSigner = (safe: Address, nestedOwner?: Address): SafeAuthorSigner => {
    const key = `${safe.toLowerCase()}|${nestedOwner?.toLowerCase() ?? ''}`;
    let safeSigner = safeSigners.get(key);
    if (safeSigner === undefined) {
      safeSigner = new SafeAuthorSigner({
        account,
        safe,
        ...(nestedOwner === undefined ? {} : { nestedOwner }),
        chainId,
        // The two viem copies share a shape; the cast crosses the copy boundary
        // the same way the `l1`/`l2` casts above do.
        read: l2 as unknown as SafeAuthorRead,
      });
      safeSigners.set(key, safeSigner);
    }
    return safeSigner;
  };

  const lit = createLitService(config, encryptActionCid, decryptActionCid);
  const ipfs = createIpfs(config);
  const l2Runner = createEoaRunner({
    chain: base,
    rpcUrl: l2Rpc,
    privateKey: privateKey as `0x${string}`,
  });

  let authorRunnerPromise: Promise<TxRunner> | undefined;
  const authorRunner = (): Promise<TxRunner> => {
    // A stored Safe is the author id instead of a derived one, so the runner
    // connects to it; undefined keeps the derived path for a row that has
    // never named one.
    const stored = storedSafeInUse(config);
    authorRunnerPromise ??= createAuthorWriteRunner({
      config,
      eoa: account.address,
      rpcUrl: l2Rpc,
      ...(stored ? { safe: stored.address } : {}),
    });
    return authorRunnerPromise;
  };

  return {
    config,
    out,
    l1,
    l2,
    rpcs,
    protocolInfo,
    ...(manifestVersion ? { manifestVersion } : {}),
    lit,
    ipfs,
    signer,
    safeAuthorSigner,
    eoaAddress: account.address,
    l2Runner,
    authorRunner,
    ensRegistry,
  };
}
