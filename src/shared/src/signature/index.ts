// ============================================================================
// ERC-1271 Safe signatures
//
// An S2S signature may be an EOA signature or a Safe signature. A Safe proves a
// digest by answering `isValidSignature(digest, signature)` — the bytes4 magic
// value — where the Safe's CompatibilityFallbackHandler wraps the digest in its
// own `SafeMessage { bytes message }` EIP-712 domain. The signature handed to
// the handler is the owners' signatures over that SafeMessage hash, packed in
// ascending owner-address order with `v` offset by +4 (Safe's eth_sign flag).
//
// Safe v1.4.1's domain carries only `chainId` and `verifyingContract`, so no
// name/version is added here. Hashing is viem; signing and reading are injected
// callbacks, so this module has no key material and no RPC client.
//
// Reference: permissionless `toSafeSmartAccount` (`signMessage`, the
// `hashTypedData` block and `adjustVInSignature("eth_sign", ...)`).
// ============================================================================

import { concatHex, hashTypedData, type Hex } from 'viem';

/** The ERC-1271 answer that means "this signature is valid". */
export const SAFE_1271_MAGIC = '0x1626ba7e';

/** The call a Safe's fallback handler answers for ERC-1271. */
export const IS_VALID_SIGNATURE_ABI: string[] = [
  'function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)',
];

/** The getter the caller supplies: `(target, abi, fn, args) -> answer`. */
export type SignatureValueRead = (
  target: string,
  abi: string[],
  fn: string,
  args: unknown[],
) => Promise<unknown>;

const SAFE_MESSAGE_TYPES = {
  SafeMessage: [{ name: 'message', type: 'bytes' }],
} as const;

/**
 * The hash a Safe's fallback handler constructs for `digest`: the SafeMessage
 * struct in the Safe's own EIP-712 domain.
 *
 * `digest` is the S2S EIP-712 digest (the objectId), passed as the 32-byte
 * `bytes` value of the struct — the bytes, not their hex spelling.
 */
export function safeMessageHash(args: {
  chainId: number;
  safe: string;
  digest: string;
}): string {
  return hashTypedData({
    domain: {
      chainId: args.chainId,
      verifyingContract: args.safe as Hex,
    },
    types: SAFE_MESSAGE_TYPES,
    primaryType: 'SafeMessage',
    message: { message: args.digest as Hex },
  });
}

/**
 * True when `value` is the ERC-1271 magic answer.
 *
 * Accepts a `bytes4` hex string (case-insensitive), a 32-byte ABI word whose
 * first four bytes are the magic and the rest zero, the raw four bytes, or the
 * value as a bigint. Anything else — a different answer, a missing answer, an
 * EOA recovery result — is false. This never falls back to EOA recovery.
 */
function isMagicValue(value: unknown): boolean {
  const body = SAFE_1271_MAGIC.slice(2);
  if (typeof value === 'string') {
    const hex = value.trim().toLowerCase().replace(/^0x/, '');
    return hex === body || hex === `${body}${'0'.repeat(56)}`;
  }
  if (value instanceof Uint8Array) {
    return (
      value.length >= 4 &&
      value[0] === 0x16 &&
      value[1] === 0x26 &&
      value[2] === 0xba &&
      value[3] === 0x7e
    );
  }
  if (typeof value === 'bigint') {
    return value === BigInt(SAFE_1271_MAGIC);
  }
  return false;
}

/**
 * Ask `safe` whether `signature` is valid over `digest`.
 *
 * Reads `isValidSignature(digest, signature)` through the injected `read` and
 * accepts only the magic answer. A thrown read, a missing answer or any other
 * value is false; there is no EOA recovery here.
 */
export async function verifySafeSignature(args: {
  read: SignatureValueRead;
  chainId: number;
  safe: string;
  digest: string;
  signature: string;
}): Promise<boolean> {
  try {
    const answer = await args.read(args.safe, IS_VALID_SIGNATURE_ABI, 'isValidSignature', [
      args.digest,
      args.signature,
    ]);
    return isMagicValue(answer);
  } catch {
    return false;
  }
}

const ECDSA_SIGNATURE_HEX = 130; // 65 bytes
const ETHEREUM_V_VALUES = [0, 1, 27, 28];

/**
 * Normalise an eth_sign signature to Safe's encoding: v 0/1 becomes 27/28, then
 * every v gains 4. Anything that is not a 65-byte Ethereum signature throws.
 */
function adjustEthSignV(signature: string): Hex {
  const hex = signature.toLowerCase().replace(/^0x/, '');
  if (hex.length !== ECDSA_SIGNATURE_HEX) {
    throw new Error(
      `a Safe owner signature is 65 bytes, got ${String(hex.length / 2)}`,
    );
  }
  const v = Number.parseInt(hex.slice(-2), 16);
  if (!ETHEREUM_V_VALUES.includes(v)) {
    throw new Error(`invalid Ethereum signature v value: ${String(v)}`);
  }
  const adjusted = (v < 27 ? v + 27 : v) + 4;
  return `0x${hex.slice(0, -2)}${adjusted.toString(16).padStart(2, '0')}`;
}

/**
 * Sign a SafeMessage through its owners and pack the result.
 *
 * The digest is the S2S EIP-712 digest. Each owner's `sign` receives the
 * SafeMessage hash and must return the eth_sign form — a personal signature
 * over those 32 bytes, which the callback produces with `hashMessage`. This
 * function applies Safe's +4 to `v`, sorts by owner address ascending and
 * concatenates the 65-byte signatures. Fewer owners than `threshold` throws
 * rather than producing a signature the Safe would reject.
 */
export async function signSafeMessage(args: {
  owners: { address: string; sign: (hash: string) => Promise<string> }[];
  chainId: number;
  safe: string;
  digest: string;
  threshold: number;
}): Promise<string> {
  if (args.owners.length < args.threshold) {
    throw new Error(
      `Safe threshold is ${String(args.threshold)}, only ${String(args.owners.length)} owner(s) can sign`,
    );
  }

  const hash = safeMessageHash({
    chainId: args.chainId,
    safe: args.safe,
    digest: args.digest,
  });

  const signed = await Promise.all(
    args.owners.map(async (owner) => ({
      signer: owner.address,
      data: adjustEthSignV(await owner.sign(hash)),
    })),
  );

  signed.sort((left, right) => left.signer.toLowerCase().localeCompare(right.signer.toLowerCase()));

  return concatHex(signed.map((entry) => entry.data));
}
