// ============================================================================
// The nested userOp signer: a publication Safe whose owners include one
// contract, the author Safe, and whose signing EOA is not itself an owner.
//
// A Safe4337Module validates a SafeOp by calling the Safe's `checkSignatures`.
// The author Safe is a contract owner, so that call ends in
// `isValidSignature` on the author Safe, whose handler wraps the argument into
// its own SafeMessage. Which argument it receives is fixed by the *outer*
// Safe's version:
//
//   Safe 1.4.1  passes the SafeOp EIP-712 pre-image (it requires
//               keccak256(pre-image) == safeOpHash, GS027);
//   Safe 1.5.0  passes the SafeOp hash itself (`isValidSignature(bytes32,bytes)`).
//
// So the EOA that owns the author Safe signs `SafeMessage` over the pre-image on
// a 1.4.1 outer Safe, and over the 32-byte hash on a 1.5.0 one. Both are
// 65-byte ECDSA signatures over a SafeMessage; only the message differs.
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
  getTypesForEIP712Domain,
  hashDomain,
  hashStruct,
  hashTypedData,
  pad,
  size,
  type Address,
  type Hex,
  type TypedDataDefinition,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { CliError } from '../lib/errors';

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
 * The EIP-712 pre-image of a SafeOp. The module hands these bytes to Safe's
 * `checkSignatures`, which requires `keccak256(pre-image) == safeOpHash`
 * (GS027), and the author Safe's handler wraps them into `SafeMessage`.
 */
export function safeOpMessageData(definition: TypedDataDefinition): Hex {
  const domain = definition.domain ?? {};
  return concatHex([
    '0x1901',
    hashDomain({
      domain,
      types: { ...definition.types, EIP712Domain: getTypesForEIP712Domain({ domain }) },
    }),
    hashStruct({
      data: definition.message ?? {},
      primaryType: definition.primaryType ?? 'SafeOp',
      types: definition.types,
    }),
  ]);
}

/**
 * The complete SafeOp signature for a Safe owned by one contract: the EOA's
 * SafeMessage signature over the message that version of Safe hands to
 * `isValidSignature`, packed as that contract's dynamic signature.
 */
export async function nestedUserOpSignature(input: {
  chainId: number;
  authorSafe: Address;
  safeOp: TypedDataDefinition;
  privateKey: Hex;
  /**
   * The Safe that reads this signature. 1.4.1 passes the pre-image to the
   * contract owner, 1.5.0 passes the SafeOp hash. Defaulting to 1.4.1 keeps the
   * one existing byte vector unchanged; callers that know the deployed version
   * must pass it.
   */
  outerSafeVersion?: '1.4.1' | '1.5.0';
}): Promise<Hex> {
  const message =
    input.outerSafeVersion === '1.5.0'
      ? hashTypedData(input.safeOp)
      : safeOpMessageData(input.safeOp);
  const inner = await signSafeMessage(
    { chainId: input.chainId, safe: input.authorSafe, message },
    input.privateKey,
  );
  return packContractSignature(input.authorSafe, inner);
}

/**
 * The contract the signer must sign as, or undefined for the plain EOA path.
 *
 * The signing EOA is the first question: while it is still on the owner list,
 * its own signature is valid and the EOA path is kept byte for byte. That is
 * the window `publication new` signs in between adding the author Safe and
 * removing the EOA.
 *
 * Otherwise the owners with code decide. Exactly one is the Safe whose
 * `isValidSignature` the module will call. None keeps the EOA path: a
 * counterfactual Safe, or one owned only by EOAs.
 *
 * Several contract owners are only ambiguous if the signer cannot pick one:
 * the outer contract signature is valid only under a contract that lists the
 * signer as an owner, so a signer that owns exactly one of them names it. Two
 * or more such contracts, or none, is `owner_ambiguous`.
 *
 * The caller supplies the reads so this stays testable without a chain, and so
 * the same decision serves the runner and the signup.
 */
export async function signingContractOwner(input: {
  /** The publication Safe, named in the ambiguity refusal. */
  safe: Address;
  /** The EOA whose signature the userOp or signup will carry. */
  signer: Address;
  owners: readonly Address[];
  hasCode: (owner: Address) => Promise<boolean>;
  /** Whether the signing EOA is an owner of the given contract. */
  owns: (contract: Address) => Promise<boolean>;
}): Promise<Address | undefined> {
  const signer = input.signer.toLowerCase();
  if (input.owners.some((owner) => owner.toLowerCase() === signer)) return undefined;

  const contracts: Address[] = [];
  for (const owner of input.owners) {
    if (await input.hasCode(owner)) contracts.push(owner);
  }
  if (contracts.length === 0) return undefined;
  if (contracts.length === 1) return contracts[0];

  const candidates: Address[] = [];
  for (const contract of contracts) {
    if (await input.owns(contract)) candidates.push(contract);
  }
  if (candidates.length === 1) return candidates[0];

  throw new CliError(
    `publication Safe ${input.safe} has ${String(contracts.length)} contract owners (${contracts.join(', ')}); one EOA signature cannot name which contract approves`,
    1,
    'owner_ambiguous',
  );
}
