// ============================================================================
// Verify — body hash + public log resolution
// ============================================================================

import { keccakOfString } from './jcs';
import { type AnyS2SContentItem } from '../types';

// ============================================================================
// verifyBodyHash — keccak256 of a plaintext body vs an expected hex digest
// ============================================================================

/**
 * True when keccak256(utf8(bodyJson)) equals `expectedHex` (case-insensitive).
 *
 * `bodyJson` MUST be the exact body string that was stored and hashed — the
 * `jcs(body)` output an item was built from: sign-content.ts sets
 * `bodyContent = jcs(body)` and then keccak256s precisely those bytes. Do not
 * re-serialise a parsed object into this function; `JSON.stringify` of a parsed
 * object is not canonical and will not reproduce the digest.
 *
 * This deliberately does NOT canonicalise its input: the contract is "hash
 * these bytes", and a caller that has the stored string must be able to check
 * it without guessing which canonical form the writer used.
 *
 * Never throws: malformed hex, non-body input or any internal error yields
 * false, because a caller cannot distinguish "unparseable" from "not the same
 * bytes" in any useful way.
 */
export function verifyBodyHash(bodyJson: string, expectedHex: string): boolean {
  try {
    const computed = keccakOfString(bodyJson);
    return computed.toLowerCase() === expectedHex.toLowerCase();
  } catch {
    return false;
  }
}

// ============================================================================
// verifyPlaintextHash — fast check
// ============================================================================

/**
 * Verify just the plaintext hash.
 * Useful when you already trust the source and just want integrity.
 */
export function verifyPlaintextHash(
  item: AnyS2SContentItem,
  plaintextJson: string,
): boolean {
  const computedHash = keccakOfString(plaintextJson);
  return computedHash === item.public.plaintextHash;
}

/**
 * Result of resolving the latest version of a document from the append log.
 * This is a type definition — the actual implementation depends on the
 * contract ABI. This function signature is the interface contract.
 */
export interface VersionRecord {
  genesis: string;     // the document's persistent identity (first objectId)
  objectId: string;    // this version's objectId (= EIP-712 digest)
  cid: string;         // the IPFS CID of this version's content
  author: string;      // the author Safe's address
  timestamp: number;   // when this version was appended
  tombstone: boolean;  // true if this is a retraction
}

/**
 * Resolve the latest (non-tombstone) version of a document.
 *
 * @param genesis - the document's persistent identity (its first objectId)
 * @returns the latest version record, or null if the document doesn't exist or is tombstoned
 *
 * NOTE: This is a type stub. The real implementation queries the append-log contract
 * (see §4 of the handoff). The contract provides ordered, gated appends and public reads.
 */
export async function resolveLatest(
  genesis: string,
  /* contract reader dependency would go here */
): Promise<VersionRecord | null> {
  // TODO: Implement when the append-log contract is deployed.
  // For now this is a placeholder that always returns null,
  // signalling "not yet implemented" rather than "not found."
  console.warn('resolveLatest: not yet implemented (append-log contract pending)');
  return null;
}

/**
 * Get the full version history for a document.
 */
export async function getHistory(
  genesis: string,
): Promise<VersionRecord[]> {
  console.warn('getHistory: not yet implemented (append-log contract pending)');
  return [];
}