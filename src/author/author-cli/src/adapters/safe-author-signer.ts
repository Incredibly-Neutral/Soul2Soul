// ============================================================================
// The author's signature — the Safe's, not the EOA's.
//
// The key this CLI holds proves a Safe, not itself. Every proof the CLI hands
// to the press is therefore an ERC-1271 Safe signature over the Safe's
// `SafeMessage` of the digest: the EOA signs the SafeMessage hash in the
// eth_sign form, the helper adds Safe's +4 to `v`, and the packed bytes answer
// `isValidSignature(digest, signature)` with the magic value.
//
// A Safe owned by a contract Safe signs two levels deep. `publication publish`
// names the publication Safe, whose only owner is the author Safe; the author
// Safe, in turn, lists this key. The outer Safe's signature is a contract
// signature on the author Safe whose payload is this key's signature over the
// author Safe's SafeMessage of the outer SafeMessage hash. That is the same
// nesting `safe-nested.ts` packs for a userOp, applied to a message digest
// instead of a SafeOp hash.
// ============================================================================

import { hashMessage, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';

import {
  safeMessageHash,
  signSafeMessage,
  type SafeSignatureSigner,
} from '@s2s/soul2soul-shared';

import { CliError, errorText } from '../lib/errors';
import { packContractSignature } from './safe-nested';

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
  /** The Safe every proof names — the author Safe, or the publication Safe. */
  safe: Address;
  /**
   * The contract Safe that owns `safe`, when this key is not one of `safe`'s
   * own owners. The proof is then nested: `safe` asks this owner, and this
   * owner asks the key. Omitted means the key must be a direct owner.
   */
  nestedOwner?: Address;
  /** The chain the Safe answers `isValidSignature` on. */
  chainId: number;
  /** The L2 public client. */
  read: SafeAuthorRead;
}

interface SafeOwnership {
  owners: Address[];
  threshold: number;
}

/** Where the key sits relative to the Safe the proof names. */
type Signing = { nested: false; threshold: number } | { nested: true; owner: Address };

/**
 * Sign as a Safe.
 *
 * `sign` produces the packed ERC-1271 bytes over any 32-byte digest; the
 * content item passes its EIP-712 objectId, the Lit actions pass the EIP-191
 * digest of `lit actions auth` (`signAuth`). `assertCanSign` is the explicit
 * check a command runs before its first signature: the key must be an owner of
 * the named Safe, or of the one contract Safe that owns it, and each level must
 * ask for one signature, because this build carries one key.
 *
 * The owners and threshold are read once per Safe and memoised for the run. A
 * failed read is not memoised: the next call asks again rather than replaying
 * an RPC failure.
 */
export class SafeAuthorSigner implements SafeSignatureSigner {
  readonly safe: string;
  private readonly account: PrivateKeyAccount;
  private readonly nestedOwner?: Address;
  private readonly chainId: number;
  private readonly read: SafeAuthorRead;
  private readonly ownership = new Map<string, Promise<SafeOwnership>>();
  private signing?: Promise<Signing>;

  constructor(opts: SafeAuthorSignerOptions) {
    this.account = opts.account;
    this.safe = opts.safe;
    this.nestedOwner = opts.nestedOwner;
    this.chainId = opts.chainId;
    this.read = opts.read;
  }

  /** Packed ERC-1271 bytes over `digest`, valid for the named Safe. */
  async sign(digest: string): Promise<string> {
    const signing = await this.resolveSigning();
    const sign = (hash: string) => this.account.signMessage({ message: { raw: hash as Hex } });

    if (!signing.nested) {
      return signSafeMessage({
        owners: [{ address: this.account.address, sign }],
        chainId: this.chainId,
        safe: this.safe,
        digest,
        threshold: signing.threshold,
      });
    }

    // Two levels: the outer Safe's SafeMessage over the digest, then the owner
    // Safe's SafeMessage over that hash. The payload is the key's signature
    // over the inner hash, which is what the outer Safe hands its owner's
    // `isValidSignature` through the contract signature below.
    const inner = await signSafeMessage({
      owners: [{ address: this.account.address, sign }],
      chainId: this.chainId,
      safe: signing.owner,
      digest: safeMessageHash({ chainId: this.chainId, safe: this.safe, digest }),
      threshold: 1,
    });
    return packContractSignature(signing.owner, inner as Hex);
  }

  /** The Safe's signature over the EIP-191 digest of `lit actions auth`. */
  async signAuth(message: string = SAFE_AUTH_MESSAGE): Promise<string> {
    return this.sign(hashMessage(message));
  }

  /**
   * Refuse before the first signature when this key cannot produce a complete
   * one: it is not an owner, or a Safe on the way asks for more signatures than
   * this command carries.
   */
  async assertCanSign(): Promise<void> {
    await this.resolveSigning();
  }

  /** Where the key sits, decided once per run and refused with the reason. */
  private resolveSigning(): Promise<Signing> {
    this.signing ??= (async (): Promise<Signing> => {
      const key = this.account.address.toLowerCase();
      const { owners, threshold } = await this.readOwnership(this.safe as Address);
      const isOwner = owners.some((owner) => owner.toLowerCase() === key);

      if (isOwner) {
        this.requireSingleSignature(this.safe as Address, threshold);
        return { nested: false, threshold };
      }

      const nestedOwner = this.nestedOwner;
      const ownerListed =
        nestedOwner !== undefined &&
        owners.some((owner) => owner.toLowerCase() === nestedOwner.toLowerCase());

      if (!ownerListed || nestedOwner === undefined) {
        throw new CliError(
          `this key ${this.account.address} is not an owner of the Safe ${this.safe}` +
            (nestedOwner === undefined ? '' : ` nor of its owner Safe ${String(nestedOwner)}`) +
            ', so it cannot sign as it',
          1,
          'safe_not_owner',
        );
      }

      this.requireSingleSignature(this.safe as Address, threshold);
      const inner = await this.readOwnership(nestedOwner);
      if (!inner.owners.some((owner) => owner.toLowerCase() === key)) {
        throw new CliError(
          `this key ${this.account.address} is not an owner of the Safe ${String(this.safe)} nor of its owner Safe ${String(nestedOwner)}, so it cannot sign as it`,
          1,
          'safe_not_owner',
        );
      }
      this.requireSingleSignature(nestedOwner, inner.threshold);
      return { nested: true, owner: nestedOwner };
    })().catch((err: unknown) => {
      // Clear the memo so a transient read failure does not poison the run; a
      // refusal is re-decided on the next call, with the same answer.
      this.signing = undefined;
      throw err;
    });
    return this.signing;
  }

  /** One key produces one signature; a Safe that wants more is refused here. */
  private requireSingleSignature(safe: Address, threshold: number): void {
    if (threshold <= 1) return;
    throw new CliError(
      `the Safe ${String(safe)} requires ${String(threshold)} signatures and this CLI carries one — collect the other signature${threshold === 2 ? '' : 's'} in the Safe app, then run the command again`,
      1,
      'safe_threshold',
    );
  }

  private readOwnership(safe: Address): Promise<SafeOwnership> {
    const key = safe.toLowerCase();
    let pending = this.ownership.get(key);
    if (pending === undefined) {
      pending = (async () => {
        const [owners, threshold] = await Promise.all([
          this.read.readContract({
            address: safe,
            abi: SAFE_OWNERS_ABI,
            functionName: 'getOwners',
            args: [],
          }),
          this.read.readContract({
            address: safe,
            abi: SAFE_OWNERS_ABI,
            functionName: 'getThreshold',
            args: [],
          }),
        ]);
        return { owners: [...owners], threshold: Number(threshold) };
      })().catch((err: unknown) => {
        // Clear the memo so a transient read failure does not poison the run.
        this.ownership.delete(key);
        throw new CliError(
          `cannot read the Safe ${safe}, so it cannot sign: ${errorText(err)}`,
          1,
          'safe_read_failed',
        );
      });
      this.ownership.set(key, pending);
    }
    return pending;
  }
}
