// ============================================================================
// The nested userOp signer: a publication Safe whose on-chain owners are
// exactly one contract, the author Safe.
//
// A Safe4337Module validates a SafeOp by calling the Safe's `checkSignatures`,
// and the Safe treats a contract owner differently from an EOA: it calls
// `isValidSignature(safeOpHash, signature)` on that owner and accepts the
// Safe's magic value. The author Safe's handler wraps the hash into its own
// SafeMessage, so the EOA that owns the author Safe signs
// `SafeMessage(bytes message)` with `message = safeOpHash`, and that 65-byte
// ECDSA signature is the payload of the outer contract signature.
//
// The outer encoding is Safe v1.4.1's dynamic signature, the same shape
// permissionless' `concatSignatures` writes for a WebAuthn owner:
//
//   static part (65 bytes): {32-byte verifier}{32-byte dynamic offset}{00}
//   dynamic part:           {32-byte length}{the 65-byte ECDSA signature}
//
// The offset is measured from the start of the signature bytes, so for one
// signature it is 65. The type byte is 0: a contract signature, not an EOA one.
//
// Pure hashing and packing live here, away from the runner, so the bytes can be
// pinned by fixed vectors instead of discovered on a chain that reports only
// `GS026`.
// ============================================================================

import {
  concatHex,
  hashTypedData,
  pad,
  size,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

/** Safe v1.4.1's `SafeMessage(bytes message)` type, as the handler hashes it. */
export const SAFE_MESSAGE_TYPES = {
  SafeMessage: [{ name: 'message', type: 'bytes' }],
} as const;

/** The digest the author Safe's handler derives from a message it is asked to validate. */
export function safeMessageHash(input: {
  chainId: number;
  safe: Address;
  message: Hex;
}): Hex {
  return hashTypedData({
    domain: { chainId: input.chainId, verifyingContract: input.safe },
    types: SAFE_MESSAGE_TYPES,
    primaryType: 'SafeMessage',
    message: { message: input.message },
  });
}

/** The EOA's signature over the author Safe's SafeMessage of `message`. */
export async function signSafeMessage(
  input: { chainId: number; safe: Address; message: Hex },
  privateKey: Hex,
): Promise<Hex> {
  return privateKeyToAccount(privateKey).signTypedData({
    domain: { chainId: input.chainId, verifyingContract: input.safe },
    types: SAFE_MESSAGE_TYPES,
    primaryType: 'SafeMessage',
    message: { message: input.message },
  });
}

/** One 65-byte ECDSA signature is 65 bytes of static part. */
const ECDSA_SIGNATURE_BYTES = 65;

/**
 * Pack one contract signature the way Safe v1.4.1 `checkSignatures` reads a
 * dynamic signature. See the module header for the layout; `signature` is the
 * payload the verifier's `isValidSignature` receives.
 */
export function packContractSignature(verifier: Address, signature: Hex): Hex {
  if (size(signature) !== ECDSA_SIGNATURE_BYTES) {
    throw new Error(
      `a contract signature carries a ${String(ECDSA_SIGNATURE_BYTES)}-byte ECDSA signature, got ${String(size(signature))}`,
    );
  }
  return concatHex([
    pad(verifier, { size: 32 }),
    pad(`0x${ECDSA_SIGNATURE_BYTES.toString(16)}`, { size: 32 }),
    '0x00',
    pad(`0x${size(signature).toString(16)}`, { size: 32 }),
    signature,
  ]);
}

/**
 * The complete SafeOp signature for a Safe owned by one contract: the EOA's
 * SafeMessage signature, packed as that contract's dynamic signature.
 */
export async function nestedUserOpSignature(input: {
  chainId: number;
  authorSafe: Address;
  safeOpHash: Hex;
  privateKey: Hex;
}): Promise<Hex> {
  const inner = await signSafeMessage(
    { chainId: input.chainId, safe: input.authorSafe, message: input.safeOpHash },
    input.privateKey,
  );
  return packContractSignature(input.authorSafe, inner);
}

/**
 * The one owner when it is a contract, otherwise undefined.
 *
 * A Safe with no owners, more than one owner, or a single EOA owner keeps the
 * plain EOA path. The caller supplies the reads so this stays testable without
 * a chain, and so the same decision serves the runner and the signup.
 */
export async function singleContractOwner(input: {
  owners: readonly Address[];
  hasCode: (owner: Address) => Promise<boolean>;
}): Promise<Address | undefined> {
  if (input.owners.length !== 1) return undefined;
  const owner = input.owners[0];
  if (owner === undefined) return undefined;
  return (await input.hasCode(owner)) ? owner : undefined;
}
