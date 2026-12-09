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

import { safeAbi } from '@s2s/soul2soul-shared';

import { singleContractOwner } from '../adapters/safe-nested';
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
    safeVersion: '1.4.1';
    authToken?: string;
  }) => Promise<SafeRunnerHandle>;
  requestSupport: (input: SupportSignupInput) => Promise<{ token: string }>;
  /** The one contract owner of `safe`, or undefined when the EOA signs. */
  readNestedOwner: (input: {
    safe: Address;
    rpcUrl: string;
  }) => Promise<Address | undefined>;
}

/** The author Safe when the publication Safe's only owner is a contract. */
async function readNestedOwnerOnChain(input: {
  safe: Address;
  rpcUrl: string;
}): Promise<Address | undefined> {
  const client = createPublicClient({ chain: base, transport: http(input.rpcUrl) });
  try {
    const owners = (await client.readContract({
      address: input.safe,
      abi: safeAbi,
      functionName: 'getOwners',
    })) as readonly Address[];
    return await singleContractOwner({
      owners,
      hasCode: async (owner) => {
        const code = await client.getBytecode({ address: owner });
        return code !== undefined && code !== '0x' && code.length > 2;
      },
    });
  } catch {
    // A counterfactual Safe has no owner list yet; it is EOA-owned.
    return undefined;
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
    safeVersion: '1.4.1',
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
    const signerSafe = await seams.readNestedOwner({ safe, rpcUrl });
    const session = await seams.requestSupport({
      privateKey: ctx.config.privateKey as Hex,
      safe,
      origin,
      chainId: base.id,
      ...(signerSafe === undefined ? {} : { signerSafe }),
    });
    return session.token;
  } catch (err) {
    const reason = err instanceof CliError ? err.message : errorText(err);
    throw new CliError(
      `paymaster signup for the publication Safe ${safe} on chain ${String(base.id)} failed: ${reason}`,
      1,
      'gateway_signup_failed',
    );
  }
}
