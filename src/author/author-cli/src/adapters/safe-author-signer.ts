// ============================================================================
// The author's signature — the author Safe's, not the EOA's.
//
// The key this CLI holds is an owner of the author Safe. Every proof the CLI
// hands to the press is therefore an ERC-1271 Safe signature over the Safe's
// `SafeMessage` of the digest: the EOA signs the SafeMessage hash in the
// eth_sign form, the helper adds Safe's +4 to `v`, and the packed bytes answer
// `isValidSignature(digest, signature)` with the magic value.
//
// One signing shape for the CLI. The nested userOp path (`safe-nested.ts`) is
// the other: there the author Safe is a contract owner of a publication Safe,
// so the Safe's signature over the SafeOp is itself packed as a contract
// signature. That is an on-chain encoding, not an author proof.
// ============================================================================

import { hashMessage, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';

import {
  signSafeMessage,
  type SafeSignatureSigner,
} from '@s2s/soul2soul-shared';

import { CliError, errorText } from '../lib/errors';

/** The message every Lit action request signs; the action rebuilds it with `hashMessage`. */
export const SAFE_AUTH_MESSAGE = 'lit actions auth';

/** The two reads ownership is decided by. */
const SAFE_OWNERS_ABI = parseAbi([
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
]);

/** The L2 client's read surface: one call, no client type to smuggle through. */
export type SafeAuthorRead = Pick<PublicClient, 'readContract'>;

export interface SafeAuthorSignerOptions {
  /** The owner key. Never the author identity; it owns the Safe. */
  account: PrivateKeyAccount;
  /** The author Safe — the address every proof names. */
  safe: Address;
  /** The chain the Safe answers `isValidSignature` on. */
  chainId: number;
  /** The L2 public client. */
  read: SafeAuthorRead;
}

interface SafeOwnership {
  owners: Address[];
  threshold: number;
}

/**
 * Sign as the author Safe.
 *
 * `sign` produces the packed ERC-1271 bytes over any 32-byte digest; the
 * content item passes its EIP-712 objectId, the Lit actions pass the EIP-191
 * digest of `lit actions auth` (`signAuth`). `assertCanSign` is the explicit
 * check a command runs before its first signature: the key must be one of the
 * owners, and a threshold above one refuses, because this build carries one
 * signature and the Safe would still need the rest.
 *
 * The owners and threshold are read once and memoised for the run. A failed
 * read is not memoised: the next call asks again rather than replaying an RPC
 * failure.
 */
export class SafeAuthorSigner implements SafeSignatureSigner {
  readonly safe: string;
  private readonly account: PrivateKeyAccount;
  private readonly chainId: number;
  private readonly read: SafeAuthorRead;
  private ownership?: Promise<SafeOwnership>;

  constructor(opts: SafeAuthorSignerOptions) {
    this.account = opts.account;
    this.safe = opts.safe;
    this.chainId = opts.chainId;
    this.read = opts.read;
  }

  /** Packed ERC-1271 bytes over `digest`, valid for the author Safe. */
  async sign(digest: string): Promise<string> {
    const { threshold } = await this.readOwnership();
    return signSafeMessage({
      owners: [
        {
          address: this.account.address,
          // The eth_sign form: a personal signature over the SafeMessage hash.
          // The shared helper adds Safe's +4 to `v` itself.
          sign: (hash) => this.account.signMessage({ message: { raw: hash as Hex } }),
        },
      ],
      chainId: this.chainId,
      safe: this.safe,
      digest,
      threshold,
    });
  }

  /** The Safe's signature over the EIP-191 digest of `lit actions auth`. */
  async signAuth(message: string = SAFE_AUTH_MESSAGE): Promise<string> {
    return this.sign(hashMessage(message));
  }

  /**
   * Refuse before the first signature when this key cannot produce a complete
   * one: it is not an owner, or the Safe asks for more signatures than this
   * command carries.
   */
  async assertCanSign(): Promise<void> {
    const { owners, threshold } = await this.readOwnership();
    const key = this.account.address.toLowerCase();
    if (!owners.some((owner) => owner.toLowerCase() === key)) {
      throw new CliError(
        `this key ${this.account.address} is not an owner of the author Safe ${this.safe}, so it cannot sign as the author`,
        1,
        'safe_not_owner',
      );
    }
    if (threshold > 1) {
      throw new CliError(
        `the author Safe ${this.safe} requires ${String(threshold)} signatures and this CLI carries one — collect the other signature${threshold === 2 ? '' : 's'} in the Safe app, then run the command again`,
        1,
        'safe_threshold',
      );
    }
  }

  private readOwnership(): Promise<SafeOwnership> {
    this.ownership ??= (async () => {
      const [owners, threshold] = await Promise.all([
        this.read.readContract({
          address: this.safe as Address,
          abi: SAFE_OWNERS_ABI,
          functionName: 'getOwners',
          args: [],
        }),
        this.read.readContract({
          address: this.safe as Address,
          abi: SAFE_OWNERS_ABI,
          functionName: 'getThreshold',
          args: [],
        }),
      ]);
      return { owners: [...owners], threshold: Number(threshold) };
    })().catch((err: unknown) => {
      // Clear the memo so a transient read failure does not poison the run.
      this.ownership = undefined;
      throw new CliError(
        `cannot read the author Safe ${this.safe}, so it cannot sign: ${errorText(err)}`,
        1,
        'safe_read_failed',
      );
    });
    return this.ownership;
  }
}
