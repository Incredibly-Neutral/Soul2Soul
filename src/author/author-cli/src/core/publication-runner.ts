// ============================================================================
// The runner a publication write sends through.
//
// `manifest set` and `accept` both send one userOp from the publication Safe on
// Base. The endpoint resolution is the same for both: each ERC-4337 role is the
// explicit `bundler.url` / `paymaster.url` when one is set, otherwise the
// configured gateway's Pimlico route `<gateway origin>/pimlico/rpc/<chainId>`.
// Nothing routes when no gateway is configured, so a role with no explicit URL
// and no gateway stays missing and a missing bundler is `bundler_missing`.
//
// When either resolved role is the gateway route — by URL, not by which flags
// were set — the runner mints its own session for the publication Safe. The
// stored author session is bound to the author Safe, and a userOp from the
// publication Safe through it is refused by the paymaster as a sender mismatch.
// The session is transient, like `new --supported`'s: passed to the runner,
// used, and discarded, never written to `gateway.*`.
// ============================================================================

import { createPublicClient, http } from 'viem';
import { base } from 'viem/chains';
import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { safeAbi } from '@s2s/soul2soul-shared';

import { signingContractOwner } from '../adapters/safe-nested';
import { createSafeRunner, type SafeRunnerHandle } from '../adapters/tx-runner';
import { CliError, errorText } from '../lib/errors';
import type { CliContext } from './context';
import { gatewayPimlicoUrlFrom } from './gateway';
import { normalizeSupportOrigin, requestSupport, type SupportSignupInput } from './support';

/** The chain work a publication send needs, exposed so tests never reach a network. */
export interface PublicationRunnerSeams {
  createRunner: (options: {
    chain: typeof base;
    rpcUrl: string;
    privateKey: Hex;
    bundlerUrl: string;
    paymasterUrl: string | undefined;
    entryPointVersion: '0.6' | '0.7';
    safeVersion: '1.5.0';
    authToken?: string;
  }) => Promise<SafeRunnerHandle>;
  requestSupport: (input: SupportSignupInput) => Promise<{ token: string }>;
  /** The contract the signer must sign as, or undefined when the EOA signs. */
  readNestedOwner: (input: {
    safe: Address;
    rpcUrl: string;
    /** The EOA whose signature the signup carries. */
    signer: Address;
  }) => Promise<Address | undefined>;
}

/** The author Safe when the publication Safe must be signed as a contract. */
async function readNestedOwnerOnChain(input: {
  safe: Address;
  rpcUrl: string;
  signer: Address;
}): Promise<Address | undefined> {
  const client = createPublicClient({ chain: base, transport: http(input.rpcUrl) });
  const ownerReadFailed = (err: unknown): CliError =>
    new CliError(
      `could not read the owners of the publication Safe ${input.safe} from RPC ${input.rpcUrl}: ${errorText(err)}`,
      1,
      'owner_read_failed',
    );

  let code: Hex | undefined;
  try {
    code = await client.getBytecode({ address: input.safe });
  } catch (err) {
    throw ownerReadFailed(err);
  }
  // A counterfactual Safe has no code and no owner list yet; it is EOA-owned.
  if (code === undefined || code === '0x') return undefined;

  try {
    const owners = (await client.readContract({
      address: input.safe,
      abi: safeAbi,
      functionName: 'getOwners',
    })) as readonly Address[];
    return await signingContractOwner({
      safe: input.safe,
      signer: input.signer,
      owners,
      hasCode: async (owner) => {
        const ownerCode = await client.getBytecode({ address: owner });
        return ownerCode !== undefined && ownerCode !== '0x' && ownerCode.length > 2;
      },
      owns: async (contract) => {
        try {
          return (await client.readContract({
            address: contract,
            abi: safeAbi,
            functionName: 'isOwner',
            args: [input.signer],
          })) as boolean;
        } catch {
          return false;
        }
      },
    });
  } catch (err) {
    // An ambiguous signer is not a read failure: two contract owners stay
    // `owner_ambiguous`, naming the candidates, rather than being reframed.
    if (err instanceof CliError && err.code === 'owner_ambiguous') throw err;
    // A deployed Safe whose owners cannot be read is not EOA-owned: stop
    // rather than sign up as an EOA and be refused as `invalid signature`.
    throw ownerReadFailed(err);
  }
}

export const defaultPublicationRunnerSeams: PublicationRunnerSeams = {
  createRunner: createSafeRunner,
  requestSupport,
  readNestedOwner: readNestedOwnerOnChain,
};

/**
 * A connected runner for `safe`, or a fatal error naming the missing piece.
 * Nothing has been sent when this throws: the signup, the runner and the Safe
 * connection all happen before the first userOp.
 *
 * `command` is the label in the refusal, so the message names the command the
 * user ran (`manifest set`, `accept`).
 */
export async function openPublicationRunner(
  ctx: CliContext,
  safe: Address,
  seams: PublicationRunnerSeams,
  command: string,
): Promise<SafeRunnerHandle> {
  const configuredGateway = ctx.config.gateway.url?.trim() ?? '';
  const gatewayOrigin =
    configuredGateway === '' ? undefined : normalizeSupportOrigin(configuredGateway);
  const routedUrl =
    gatewayOrigin === undefined ? undefined : gatewayPimlicoUrlFrom(gatewayOrigin, base.id);
  const bundlerUrl = ctx.config.bundler.url ?? routedUrl;
  const paymasterUrl = ctx.config.paymaster.url ?? routedUrl;
  if (bundlerUrl === undefined) {
    throw new CliError(
      `\`${command}\` needs an ERC-4337 bundler — set bundler.url (S2S_BUNDLER_URL) or run \`s2s support request\``,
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
      ? await signupForPublication(ctx, safe, gatewayOrigin, seams)
      : undefined;

  const runner = await seams.createRunner({
    chain: base,
    rpcUrl,
    privateKey: ctx.config.privateKey as Hex,
    bundlerUrl,
    paymasterUrl,
    entryPointVersion: ctx.config.entryPoint,
    safeVersion: '1.5.0',
    ...(authToken === undefined ? {} : { authToken }),
  });
  await runner.connectToExistingSafe(safe);
  return runner;
}

/**
 * A paymaster session for the publication Safe on Base, or a fatal error naming
 * the Safe and the chain. Nothing has been sent when this throws.
 */
async function signupForPublication(
  ctx: CliContext,
  safe: Address,
  origin: string,
  seams: PublicationRunnerSeams,
): Promise<string> {
  try {
    const rpcUrl = ctx.rpcs.L2[0];
    if (!rpcUrl) throw new CliError('missing L2 RPC endpoint', 1, 'rpc_missing');
    const signer = privateKeyToAccount(ctx.config.privateKey as Hex).address;
    let signerSafe: Address | undefined;
    try {
      signerSafe = await seams.readNestedOwner({ safe, rpcUrl, signer });
    } catch (err) {
      if (
        err instanceof CliError &&
        (err.code === 'owner_read_failed' || err.code === 'owner_ambiguous')
      ) {
        throw err;
      }
      throw new CliError(
        `could not read the owners of the publication Safe ${safe} from RPC ${rpcUrl}: ${errorText(err)}`,
        1,
        'owner_read_failed',
      );
    }
    const session = await seams.requestSupport({
      privateKey: ctx.config.privateKey as Hex,
      safe,
      origin,
      chainId: base.id,
      ...(signerSafe === undefined ? {} : { signerSafe }),
    });
    return session.token;
  } catch (err) {
    if (
      err instanceof CliError &&
      (err.code === 'owner_read_failed' || err.code === 'owner_ambiguous')
    ) {
      throw err;
    }
    const reason = err instanceof CliError ? err.message : errorText(err);
    throw new CliError(
      `paymaster signup for the publication Safe ${safe} on chain ${String(base.id)} failed: ${reason}`,
      1,
      'gateway_signup_failed',
    );
  }
}
