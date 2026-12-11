// ============================================================================
// TxRunner adapters — the two execution modes the CLI needs (SPEC-author-hosts AD-1):
//
//   EoaRunner     — direct EOA transactions (viem wallet). Signs and pays, and
//                   is used for READS. It is deliberately NOT used for author
//                   writes (`makeOffer`/`retract`): the on-chain author is the
//                   author Safe, so those go through the SafeRunner. The
//                   earlier note here claimed "author flows need just an EOA
//                   (genesisAuthor = EOA, INV-10)" — that is wrong against the
//                   deployed module, which raises OnlySafe() for a first append
//                   from anyone that is neither the publication Safe nor
//                   whitelisted, and refuses an existing genesis from anyone
//                   but its genesisAuthor.
//
//   SafeRunner    — ERC-4337 smart account via permissionless `toSafeSmartAccount`
//                   + Pimlico bundler/paymaster (all HTTP). Used for `new`:
//                   twin L1+L2 Safes (same salt → same address) execute the ENS
//                   registration (L1) and module installs (L2).
// ============================================================================

import {
  concatHex,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi as parseHumanReadableAbi,
  toBytes,
  type Abi,
  type Address,
  type Chain,
  type Hex,
  type LocalAccount,
  type PrivateKeyAccount,
  type TypedDataDefinition,
  type UnionPartialBy,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { createSmartAccountClient, type SmartAccountClient } from 'permissionless';
import { SafeSmartAccount, type ToSafeSmartAccountReturnType } from 'permissionless/accounts/safe';
import { createPimlicoClient, type PimlicoClient } from 'permissionless/clients/pimlico';
import {
  entryPoint06Address,
  entryPoint07Address,
  type UserOperation,
} from 'viem/account-abstraction';

import { safeAbi, type TxCall, type TxRunner } from '@s2s/soul2soul-shared';

import { nestedUserOpSignature, signingContractOwner } from './safe-nested';
import { addressFromWord, SAFE_FALLBACK_HANDLER_SLOT } from '../core/author-contracts';
import type { EntryPointVersion } from '../core/config';
import { CliError, errorText } from '../lib/errors';

/**
 * The Safe4337Module each EntryPoint version installs as a Safe's fallback
 * handler. `validateUserOp` reaches the module through the fallback, so this is
 * the handler a Safe must carry to be an ERC-4337 account at all.
 */
const SAFE_4337_MODULE_BY_ENTRY_POINT: Record<EntryPointVersion, Address> = {
  '0.6': '0xa581c4A4DB7175302464Ff3C06380BC3270b4037',
  '0.7': '0x75cf11467937ce3F2f357CE24ffc3DBF8fD5c226',
};

/**
 * An ABI as either shape the seams already carry it: JSON (a compiled ABI, what
 * `service.ts` hands to `genericTx`) or human-readable, one `function …` line
 * per entry (what `GIVEN_SAFE_READS_ABI` is).
 *
 * `JSON.parse` alone was the whole of this function, so every
 * `s2s author address` on a filed Safe died on `Unexpected token 'u'` with the
 * human-readable text in the message. The two shapes are told apart by the
 * first character, not by trying one and falling back: a malformed ABI should
 * say so, not be re-parsed as something else.
 */
export function parseAbi(abi: string): Abi {
  const text = abi.trim();
  if (text.startsWith('[') || text.startsWith('{')) return JSON.parse(text) as Abi;
  return parseHumanReadableAbi(
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== ''),
  );
}

/**
 * The bundler or paymaster refused the userOp: it was never submitted, so
 * retrying cannot execute it twice.
 */
export class SponsoredSendRefused extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SponsoredSendRefused';
  }
}

/**
 * The userOp was submitted — a userOp hash exists — and its receipt was not
 * seen. It may have landed: a retry could execute the call twice.
 */
export class SponsoredSendUncertain extends Error {
  readonly userOpHash: Hex;

  constructor(message: string, userOpHash: Hex, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SponsoredSendUncertain';
    this.userOpHash = userOpHash;
  }
}

/**
 * The userOp landed and reverted: the transaction exists, the call inside it did
 * not run. Gas was spent, nothing else changed, so this is a failure the user
 * can retry — unlike a refusal (nothing sent) and unlike an unknown outcome (it
 * may have executed). The transaction hash is carried because it is the only
 * thing that makes the failure inspectable.
 */
export class SponsoredSendReverted extends Error {
  readonly transactionHash: Hex;
  readonly reason: string | undefined;

  constructor(
    message: string,
    transactionHash: Hex,
    reason: string | undefined,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SponsoredSendReverted';
    this.transactionHash = transactionHash;
    this.reason = reason;
  }
}

// ===========================================================================
// EOA runner
// ===========================================================================

export interface EoaRunnerOptions {
  chain: Chain;
  rpcUrl: string;
  privateKey: Hex;
}

/**
 * Direct-EOA TxRunner. `updateSigner` swaps the signing account; `genericTx`
 * encodes calldata and sends it as a plain transaction from the EOA.
 * Deployments are unsupported (author flows never deploy).
 */
export function createEoaRunner(opts: EoaRunnerOptions): TxRunner {
  const publicClient = createPublicClient({ chain: opts.chain, transport: http(opts.rpcUrl) });
  const wallet = createWalletClient({ chain: opts.chain, transport: http(opts.rpcUrl) });
  let account: PrivateKeyAccount = privateKeyToAccount(opts.privateKey);

  return {
    updateSigner: (pk: string): Promise<string> => {
      account = privateKeyToAccount(pk as Hex);
      return Promise.resolve(account.address);
    },
    connectToFreshSafe: (_salt: string): Promise<string> => Promise.resolve(account.address),
    connectToExistingSafe: (safeAddress: `0x${string}`): Promise<string> =>
      Promise.resolve(safeAddress),
    genericRead: async (
      address: `0x${string}`,
      abi: string,
      method: string,
      args: unknown[],
    ): Promise<unknown> =>
      publicClient.readContract({
        address,
        abi: parseAbi(abi),
        functionName: method,
        args,
      }),
    genericTx: async (
      address: `0x${string}`,
      abi: string,
      method: string,
      args: unknown[],
      deploy: boolean,
    ): Promise<string> => {
      if (deploy) {
        throw new Error(
          'EOA runner does not support deployments; author flows never deploy contracts',
        );
      }
      const data = encodeFunctionData({ abi: parseAbi(abi), functionName: method, args });
      return wallet.sendTransaction({ account, to: address, data });
    },
    batchGenericTx: async (calls: TxCall[]): Promise<string[]> => {
      const hashes: string[] = [];
      for (const call of calls) {
        if (call.deploy) {
          throw new Error('EOA runner does not support deployments in batch calls');
        }
        const data = encodeFunctionData({
          abi: parseAbi(call.abi),
          functionName: call.method,
          args: call.args,
        });
        hashes.push(await wallet.sendTransaction({ account, to: call.address, data }));
      }
      return hashes;
    },
  };
}

// ===========================================================================
// Safe runner (permissionless smart account)
// ===========================================================================

/**
 * The Safe versions this repo deploys against. permissionless ships addresses
 * for both; the default is the newer one so a caller that omits the field
 * cannot keep creating 1.4.1 Safes by accident.
 */
export type SafeVersion = '1.4.1' | '1.5.0';

export const DEFAULT_SAFE_VERSION: SafeVersion = '1.5.0';

export interface SafeRunnerOptions<
  TChain extends Chain = Chain,
  TEntry extends EntryPointVersion = EntryPointVersion,
> {
  chain: TChain;
  rpcUrl: string;
  /** EOA owner of the Safe. */
  privateKey: Hex;
  /** Pimlico (or any ERC-4337) bundler RPC URL. */
  bundlerUrl: string;
  /** Optional Pimlico paymaster RPC URL for gas sponsorship. */
  paymasterUrl: string | undefined;
  /** EntryPoint version the bundler serves. */
  entryPointVersion: TEntry;
  /**
   * Safe proxy implementation version. Defaults to 1.5.0 — the version every
   * new author and publication Safe is created at. Passing 1.4.1 is only for
   * talking to a Safe deployed before the migration.
   */
  safeVersion?: SafeVersion;
  /**
   * Safe singleton + proxy factory. Leave undefined to use the library's
   * defaults *for that version* — which are NOT the addresses 0xobsidian uses:
   * it pins the SafeL2 singleton while permissionless defaults to the L1 one.
   * The singleton is part of the CREATE2 input, so getting this wrong changes
   * the Safe address.
   */
  safeSingletonAddress?: Address;
  safeProxyFactoryAddress?: Address;
  /**
   * Bearer for the bundler and paymaster transports, when both are the assisted
   * gateway. The token is per-transport, not process-wide: a session is bound
   * to one Safe, and a run may carry one token per chain (or none). Nothing is
   * stored; the caller mints it and discards it.
   */
  authToken?: string;
}

/**
 * Deterministic salt-nonce from a human salt string (same on L1 and L2).
 * Mirrors 0xobsidian's `PermissionlessSafeService`: the full unmasked keccak
 * of the salt. Masking any bits changes the CREATE2 input and therefore the
 * counterfactual address, so the CLI and the plugin must agree exactly.
 */
export function saltNonceFor(salt: string): bigint {
  return BigInt(keccak256(toBytes(salt)));
}

/**
 * ERC-4337 Safe TxRunner. `connectToFreshSafe` returns the counterfactual
 * address for a salt (the Safe is auto-deployed on the first userOp);
 * `connectToExistingSafe` re-targets an already-deployed Safe. `genericTx`
 * submits a userOp through the bundler (paymaster-sponsored when configured).
 */
export interface SafeRunnerHandle extends TxRunner {
  /** The counterfactual (not yet deployed) or connected Safe address. */
  address(): Address;
  /** Whether bytecode exists at the Safe address. */
  isDeployed(): Promise<boolean>;
  /**
   * Deploy the counterfactual Safe by sending a self-call userOp — the Safe
   * factory runs in the userOp's initCode. Returns the **on-chain transaction
   * hash**, like `sendCall`: permissionless' `sendTransaction` waits for the
   * userOp receipt and returns `receipt.transactionHash`, never the userOp hash.
   */
  deploy(): Promise<string>;
  /**
   * Replace the bearer sent to the bundler and paymaster. Only the transports
   * change: the account keeps its address, target and saltNonce, so a token can
   * be attached after the Safe was predicted (the signup needs that address).
   */
  setAuthorization(token: string): void;
  /**
   * Send one raw call as a userOp and resolve with the **on-chain transaction
   * hash** once the userOp's receipt is in (permissionless' `sendTransaction`
   * waits for it; the userOp hash is not returned). `genericTx` encodes from an
   * ABI; this takes calldata the caller already has, such as a Safe's
   * `execTransaction`, and can address the Safe itself.
   *
   * A failure is phase-tagged, because the caller's advice depends on it: a
   * throw from submission is `SponsoredSendRefused` (nothing landed, retrying is
   * safe), a throw while waiting for the receipt is `SponsoredSendUncertain`
   * (the userOp hash exists, the outcome does not).
   */
  sendCall(to: Address, data: Hex): Promise<Hex>;
}

/** Gas overrides for one userOp, from the paymaster's own price when there is one. */
export interface UserOpFees {
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
}

/**
 * Send one call as a userOp through `client` and resolve with the on-chain
 * transaction hash, or throw with the phase tagged.
 *
 * The call goes in `calls`, not as `to`/`data`: viem builds a userOp's
 * `callData` from `calls` or from `callData`, and silently drops anything else,
 * so `{ to, data }` produced a userOp with no call in it at all. For a Safe
 * 1.4.1 + Safe4337Module account the encoder wraps a single call as
 * `executeUserOpWithErrorString(to, value, data, 0)`, so the userOp's callData
 * begins `0x541d63c8` and the `execTransaction` calldata begins `0x6a761202`
 * inside it.
 *
 * Two failure phases and a third outcome, because the advice differs:
 *   - throw reading fees or submitting → `SponsoredSendRefused` (nothing landed)
 *   - throw while awaiting receipt → `SponsoredSendUncertain` (may have landed)
 *   - a receipt with `success: false` → `SponsoredSendReverted` (landed,
 *     reverted; the call did not happen and the transaction hash is carried).
 * Collapsing those is how a retry that could execute twice looks safe.
 *
 * Exported so a test can drive it with a real permissionless client over a
 * custom transport: the callData in `eth_sendUserOperation` is then the same
 * bytes a bundler would see, with no socket.
 */
export async function sendCallAsUserOp(
  client: SmartAccountClient,
  input: { to: Address; data: Hex; fees: () => Promise<UserOpFees> },
): Promise<Hex> {
  let userOpHash: Hex;
  try {
    // Inside the guard, not before the call: the fee read is a paymaster round
    // trip, and a paymaster outage must not escape as an untagged error — the
    // command would read an untagged failure as "may have executed" when no
    // userOp was ever built. One guard, one place where a refusal is tagged.
    const fees = await input.fees();
    userOpHash = await client.sendUserOperation({
      calls: [{ to: input.to, data: input.data, value: 0n }],
      ...fees,
    });
  } catch (err) {
    throw new SponsoredSendRefused(errorText(err), { cause: err });
  }
  let receipt: Awaited<ReturnType<SmartAccountClient['waitForUserOperationReceipt']>>;
  try {
    receipt = await client.waitForUserOperationReceipt({ hash: userOpHash });
  } catch (err) {
    throw new SponsoredSendUncertain(errorText(err), userOpHash, { cause: err });
  }
  // `waitForUserOperationReceipt` resolves for a reverted userOp too, with
  // `success: false`: the transaction is on chain, the call inside it did not
  // run. Returning the hash would print a revert as `executed: true`.
  if (!receipt.success) {
    const reason = receipt.reason;
    throw new SponsoredSendReverted(
      reason === undefined || reason === ''
        ? `the userOp landed and reverted in transaction ${receipt.receipt.transactionHash}`
        : `the userOp landed and reverted in transaction ${receipt.receipt.transactionHash}: ${reason}`,
      receipt.receipt.transactionHash,
      reason,
    );
  }
  return receipt.receipt.transactionHash;
}

export async function createSafeRunner<TChain extends Chain, TEntry extends EntryPointVersion>(
  opts: SafeRunnerOptions<TChain, TEntry>,
): Promise<SafeRunnerHandle> {
  const publicClient = createPublicClient({ chain: opts.chain, transport: http(opts.rpcUrl) });
  const entryPoint = {
    address: opts.entryPointVersion === '0.7' ? entryPoint07Address : entryPoint06Address,
    version: opts.entryPointVersion,
  } as const;
  const safeVersion = opts.safeVersion ?? DEFAULT_SAFE_VERSION;

  // permissionless' 1.5.0 address map has an EntryPoint 0.7 entry only, so a
  // 1.5.0 account on 0.6 cannot be built at all. Refuse here, where the
  // version is in hand, instead of letting the library throw a bare string.
  if (safeVersion === '1.5.0' && opts.entryPointVersion !== '0.7') {
    throw new CliError(
      `Safe ${safeVersion} has no EntryPoint ${opts.entryPointVersion} deployment; use EntryPoint 0.7 or a 1.4.1 Safe`,
      1,
      'safe_version_entry_point',
    );
  }

  let owner: PrivateKeyAccount = privateKeyToAccount(opts.privateKey);
  let signerKey: Hex = opts.privateKey;
  type SafeAccount = ToSafeSmartAccountReturnType<TEntry>;
  let smartAccount: SafeAccount;
  let client: SmartAccountClient | undefined;
  let paymaster: PimlicoClient<TEntry> | undefined;
  // The target a rebuild last carried, so `setAuthorization` can rebuild the
  // client without the account and leave the salt/target in place.
  let targetAddress: Address | undefined;
  let saltNonce: bigint | undefined;

  // One object shared by both transports. viem reads its leaves when the
  // request is built, so `setAuthorization` mutating it in place is enough for
  // the next userOp — no client rebuild is needed for the token itself.
  const authHeaders: Record<string, string> = {};
  const applyAuthorization = (token: string | undefined): void => {
    if (token === undefined || token === '') delete authHeaders['authorization'];
    else authHeaders['authorization'] = `Bearer ${token}`;
  };
  applyAuthorization(opts.authToken);
  const fetchOptions = { headers: authHeaders };

  if (opts.paymasterUrl) {
    paymaster = createPimlicoClient({
      transport: http(opts.paymasterUrl, { fetchOptions }),
      entryPoint: {
        address: entryPoint.address,
        version: entryPoint.version,
      },
    });
  }

  /** The smart-account client for the current account and token. */
  const buildClient = (): SmartAccountClient =>
    createSmartAccountClient({
      account: smartAccount,
      chain: opts.chain,
      bundlerTransport: http(opts.bundlerUrl, { fetchOptions }),
      ...(paymaster ? { paymaster } : {}),
    });

  /**
   * Replace the account's userOp signer when the Safe is owned by one contract.
   *
   * The Safe4337Module validates the SafeOp by calling the Safe's
   * `checkSignatures`; a contract owner is accepted through
   * `isValidSignature(safeOpHash, signature)`. The author Safe wraps that hash
   * into its own SafeMessage, so the EOA signs the SafeMessage and the result
   * is packed as a dynamic contract signature. The plain EOA path is left
   * untouched, byte for byte.
   *
   * Gas estimation signs the real SafeOp too, through `getStubSignature`. A
   * stub signature would be checked against the same `checkSignatures` with
   * the Safe's owner list, so the EOA dummy cannot validate when the only
   * owner is a contract.
   */
  const applyNestedSigner = async (account: SafeAccount): Promise<void> => {
    let owners: readonly Address[];
    try {
      const read = await publicClient.readContract({
        address: account.address,
        abi: safeAbi,
        functionName: 'getOwners',
      });
      owners = Array.isArray(read) ? (read as Address[]) : [];
    } catch {
      // A counterfactual Safe has no owners yet; it is still EOA-owned for the
      // userOp that deploys it.
      return;
    }

    const authorSafe = await signingContractOwner({
      safe: account.address,
      signer: owner.address,
      owners,
      hasCode: async (address) => {
        const code = await publicClient.getBytecode({ address });
        return code !== undefined && code !== '0x' && code.length > 2;
      },
      owns: async (contract) => {
        try {
          return (await publicClient.readContract({
            address: contract,
            abi: safeAbi,
            functionName: 'isOwner',
            args: [owner.address],
          })) as boolean;
        } catch {
          return false;
        }
      },
    });
    if (authorSafe === undefined) return;

    let threshold: bigint;
    try {
      threshold = (await publicClient.readContract({
        address: authorSafe,
        abi: safeAbi,
        functionName: 'getThreshold',
      })) as bigint;
    } catch (err) {
      throw new CliError(
        `the single owner of publication Safe ${account.address} is ${authorSafe}, but its threshold could not be read: ${errorText(err)}`,
        1,
        'nested_signer_threshold',
      );
    }
    if (threshold > 1n) {
      throw new CliError(
        `the author Safe ${authorSafe} has threshold ${threshold.toString()}; one EOA signature cannot satisfy it, so publication Safe ${account.address} cannot be authorised`,
        1,
        'nested_signer_threshold',
      );
    }

    // The outer Safe decides which message it hands to the author Safe's
    // `isValidSignature`: 1.4.1 the SafeOp pre-image, 1.5.0 the SafeOp hash.
    // Read the deployed version instead of trusting the runner's assumption —
    // publication Safes created before the 1.5 deploy are still 1.4.1.
    let outerSafeVersion: SafeVersion = safeVersion;
    try {
      const deployed = (await publicClient.readContract({
        address: account.address,
        abi: parseAbi('function VERSION() view returns (string)'),
        functionName: 'VERSION',
      })) as string;
      if (deployed.startsWith('1.5')) outerSafeVersion = '1.5.0';
      else if (deployed.startsWith('1.4')) outerSafeVersion = '1.4.1';
    } catch {
      // A counterfactual Safe has no code yet: the version it is about to be
      // deployed at is the one that will read the signature.
    }

    type NestedUserOperation = UnionPartialBy<UserOperation, 'sender'>;

    const signAsNested = async (
      userOperation: NestedUserOperation,
      chainId: number,
    ): Promise<Hex> => {
      // Let permissionless build the SafeOp EIP-712 definition (type, field
      // order, entry-point version) and capture it, so this module never
      // restates a struct that only permissionless knows. A capture account
      // returns an empty signature; the wrapper it produces is exactly the
      // validAfter/validUntil prefix the real path would carry.
      let captured: TypedDataDefinition | undefined;
      const capture = {
        address: owner.address,
        type: 'local' as const,
        async signTypedData(definition: TypedDataDefinition): Promise<Hex> {
          captured = definition;
          return '0x';
        },
        async signMessage(): Promise<Hex> {
          return '0x';
        },
        async signTransaction(): Promise<Hex> {
          throw new Error('a capture account never signs a transaction');
        },
      } as unknown as LocalAccount;

      const wrapper = await SafeSmartAccount.signUserOperation({
        ...userOperation,
        // Estimation asks for the stub before the three limits exist. The
        // SafeOp struct has no undefined uint256, and the bundler simulates
        // the same request, so the estimation variant signs zero for each.
        // The real send re-signs with the final values.
        preVerificationGas: userOperation.preVerificationGas ?? 0n,
        verificationGasLimit: userOperation.verificationGasLimit ?? 0n,
        callGasLimit: userOperation.callGasLimit ?? 0n,
        version: safeVersion,
        entryPoint,
        owners: [owner],
        account: capture,
        chainId,
      });
      if (captured === undefined) {
        throw new Error('permissionless did not ask the account for a SafeOp signature');
      }

      const packed = await nestedUserOpSignature({
        chainId: opts.chain.id,
        authorSafe,
        safeOp: captured,
        privateKey: signerKey,
        outerSafeVersion,
      });
      return concatHex([wrapper, packed]);
    };

    account.signUserOperation = async (parameters) => {
      const { chainId, ...userOperation } = parameters;
      return signAsNested(userOperation, chainId ?? opts.chain.id);
    };
    account.getStubSignature = async (userOperation) => {
      if (userOperation === undefined) {
        throw new Error('permissionless asked for a stub signature without the userOp');
      }
      return signAsNested(userOperation as unknown as NestedUserOperation, opts.chain.id);
    };
  };

  const rebuild = async (nextTarget?: Address, nextSaltNonce?: bigint): Promise<string> => {
    targetAddress = nextTarget;
    saltNonce = nextSaltNonce;
    smartAccount = await SafeSmartAccount.toSafeSmartAccount({
      client: publicClient,
      owners: [owner],
      version: safeVersion,
      entryPoint,
      ...(opts.safeSingletonAddress ? { safeSingletonAddress: opts.safeSingletonAddress } : {}),
      ...(opts.safeProxyFactoryAddress
        ? { safeProxyFactoryAddress: opts.safeProxyFactoryAddress }
        : {}),
      ...(targetAddress ? { address: targetAddress } : {}),
      ...(saltNonce !== undefined ? { saltNonce } : {}),
    });
    await applyNestedSigner(smartAccount);
    client = buildClient();
    return smartAccount.address;
  };

  await rebuild();

  /**
   * Fee overrides for a userOp. With a paymaster, viem asks for paymaster stub
   * data *before* gas estimation and omits maxFeePerGas/maxPriorityFeePerGas
   * from that request — Pimlico's schema rejects the call then ("method does
   * not exist" with a zod detail naming maxFeePerGas). 0xobsidian sidesteps it
   * by passing explicit gas prices on every send; do the same. Without a
   * paymaster the normal estimation path works, so add nothing.
   */
  const feeOverrides = async (): Promise<{
    maxFeePerGas?: bigint;
    maxPriorityFeePerGas?: bigint;
  }> => {
    if (!paymaster) return {};
    const gasPrice = await paymaster.getUserOperationGasPrice();
    return {
      maxFeePerGas: gasPrice.fast.maxFeePerGas,
      maxPriorityFeePerGas: gasPrice.fast.maxPriorityFeePerGas,
    };
  };

  /** The 0.6 Safe4337Module, which a 1.4.1 Safe created under EntryPoint 0.6 enabled. */
  const LEGACY_4337_MODULE: Address = '0xa581c4A4DB7175302464Ff3C06380BC3270b4037';

  /**
   * Refuse a target Safe that cannot receive `validateUserOp` before anything
   * is sent. The module is the Safe's fallback handler; when another handler is
   * installed (a Safe that was upgraded without reinstalling it, for example)
   * the fallback answers nothing, the EntryPoint cannot decode `validationData`
   * and the bundler reports the opaque `AA23 reverted 0x`. The storage read
   * turns that into the installed handler and the module the version needs.
   *
   * Being the handler is not enough: `executeUserOp` runs the call through
   * `execTransactionFromModule`, which refuses a caller that is not an enabled
   * module (GS104). A Safe created under EntryPoint 0.6 enabled the 0.6 module,
   * so an upgrade to the 0.7 module must enable that one too.
   *
   * A counterfactual Safe has no code and its initializer installs and enables
   * the module, so it is skipped; a read the endpoint refuses is a warning, not
   * a verdict.
   */
  const assert4337Handler = async (safe: Address): Promise<void> => {
    const code = await publicClient.getBytecode({ address: safe });
    if (code === undefined || code === '0x') return;
    let word: Hex | undefined;
    try {
      word = await publicClient.getStorageAt({ address: safe, slot: SAFE_FALLBACK_HANDLER_SLOT });
    } catch {
      return;
    }
    const installed = addressFromWord(word);
    const expected = SAFE_4337_MODULE_BY_ENTRY_POINT[opts.entryPointVersion];
    if (installed === null || installed.toLowerCase() !== expected.toLowerCase()) {
      throw new CliError(
        `Safe ${safe} cannot validate a userOp: its fallback handler is ${installed ?? 'not set'}, not the Safe4337Module ${expected} for EntryPoint ${opts.entryPointVersion} — the EntryPoint calls into nothing and the bundler reports only \`AA23 reverted 0x\``,
        1,
        'safe_no_4337_handler',
      );
    }
    let enabled: boolean;
    try {
      enabled = (await publicClient.readContract({
        address: safe,
        abi: safeAbi,
        functionName: 'isModuleEnabled',
        args: [expected],
      })) as boolean;
    } catch {
      return;
    }
    if (enabled) return;
    let legacyNote = '';
    try {
      const legacy = (await publicClient.readContract({
        address: safe,
        abi: safeAbi,
        functionName: 'isModuleEnabled',
        args: [LEGACY_4337_MODULE],
      })) as boolean;
      if (legacy) legacyNote = ` (the 0.6 module ${LEGACY_4337_MODULE} is still enabled instead)`;
    } catch {
      // The note is a courtesy; the refusal stands without it.
    }
    throw new CliError(
      `Safe ${safe} has the Safe4337Module ${expected} as its fallback handler but has not enabled it as a module, so executeUserOp reverts GS104${legacyNote} — call enableModule(${expected}) on the Safe`,
      1,
      'safe_4337_not_enabled',
    );
  };

  return {
    address: (): Address => smartAccount.address,
    setAuthorization: (token: string): void => {
      applyAuthorization(token);
      // The account is already the right one, with its target and salt; only
      // the client's transports need re-reading, so rebuild those and nothing
      // else. Rebuilding the account here would drop the fresh-safe target.
      if (client !== undefined) client = buildClient();
    },
    isDeployed: async (): Promise<boolean> => {
      const code = await publicClient.getBytecode({ address: smartAccount.address });
      return code !== undefined && code !== '0x' && code.length > 2;
    },
    deploy: async (): Promise<string> => {
      if (!client) throw new Error('SafeRunner not initialised — call connect first');
      return client.sendTransaction({
        to: smartAccount.address,
        data: '0x',
        value: 0n,
        ...(await feeOverrides()),
      } as never);
    },
    sendCall: async (to: Address, data: Hex): Promise<Hex> => {
      if (!client) throw new Error('SafeRunner not initialised — call connect first');
      return await sendCallAsUserOp(client, { to, data, fees: feeOverrides });
    },
    updateSigner: async (pk: string): Promise<string> => {
      signerKey = pk as Hex;
      owner = privateKeyToAccount(signerKey);
      return rebuild();
    },
    connectToFreshSafe: async (salt: string): Promise<string> =>
      rebuild(undefined, saltNonceFor(salt)),
    connectToExistingSafe: async (safeAddress: `0x${string}`): Promise<string> => {
      const address = (await rebuild(safeAddress)) as Address;
      await assert4337Handler(address);
      return address;
    },
    genericRead: async (
      address: `0x${string}`,
      abi: string,
      method: string,
      args: unknown[],
    ): Promise<unknown> =>
      publicClient.readContract({
        address,
        abi: parseAbi(abi),
        functionName: method,
        args,
      }),
    genericTx: async (
      address: `0x${string}`,
      abi: string,
      method: string,
      args: unknown[],
    ): Promise<string> => {
      if (!client) throw new Error('SafeRunner not initialised — call connect first');
      const data = encodeFunctionData({ abi: parseAbi(abi), functionName: method, args });
      return client.sendTransaction({ to: address, data, ...(await feeOverrides()) } as never);
    },
    batchGenericTx: async (calls: TxCall[]): Promise<string[]> => {
      if (!client) throw new Error('SafeRunner not initialised — call connect first');
      const hashes: string[] = [];
      for (const call of calls) {
        const data = encodeFunctionData({
          abi: parseAbi(call.abi),
          functionName: call.method,
          args: call.args,
        });
        hashes.push(
          await client.sendTransaction({
            to: call.address,
            data,
            ...(await feeOverrides()),
          } as never),
        );
      }
      return hashes;
    },
  };
}
