// ============================================================================
// Pure CAR v1 reader.
//
// Layout: unsigned LEB128 header length, a dag-cbor header
// `{ version: 1, roots: [CID links] }`, then blocks `(length, CID, data)`.
// Every block's bytes are verified against its CID multihash (sha2-256, code
// 0x12). Blocks are keyed by their canonical CID string. No I/O, no node
// builtins, no external runtime deps (INV-7).
// ============================================================================

import { sha256 } from '@noble/hashes/sha2';

import { canonicalCid, parseCidBytes, readUnsignedVarint } from './cid';
import { decodeDagCbor } from './cbor';

export interface CarV1 {
  roots: string[];
  blocks: ReadonlyMap<string, Uint8Array>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function linkValue(value: unknown, what: string): string {
  if (!isPlainRecord(value)) {
    throw new Error(`${what}: expected a { '/': cid } link`);
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== '/') {
    throw new Error(`${what}: expected a { '/': cid } link`);
  }
  const cid = value['/'];
  if (typeof cid !== 'string') {
    throw new Error(`${what}: expected a { '/': cid } link`);
  }
  return canonicalCid(cid, what);
}

function parseHeader(bytes: Uint8Array): string[] {
  let decoded: unknown;
  try {
    decoded = decodeDagCbor(bytes);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`malformed CAR header (expected dag-cbor): ${message}`);
  }
  if (!isPlainRecord(decoded)) {
    throw new Error('malformed CAR header: expected a dag-cbor map { version, roots }');
  }
  const keys = Object.keys(decoded);
  const expected = ['version', 'roots'];
  if (
    keys.length !== expected.length ||
    expected.some((key) => !Object.prototype.hasOwnProperty.call(decoded, key))
  ) {
    throw new Error(
      `malformed CAR header: expected keys ${expected.join(', ')}, got ${keys.join(', ')}`,
    );
  }
  if (decoded.version !== 1) {
    throw new Error(
      `unsupported CAR version ${JSON.stringify(decoded.version)}: only CAR v1 is supported`,
    );
  }
  if (!Array.isArray(decoded.roots)) {
    throw new Error('malformed CAR header: roots must be an array of CID links');
  }
  return decoded.roots.map((root, index) =>
    linkValue(root, `malformed CAR header root at index ${String(index)}`),
  );
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Parse CAR v1 bytes into roots and a verified block index. */
export function parseCarV1(bytes: Uint8Array): CarV1 {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('CAR input must be a Uint8Array');
  }
  const [headerLength, headerStart] = readUnsignedVarint(bytes, 0, 'CAR header length');
  if (headerLength === 0) {
    throw new Error('malformed CAR: zero-length header');
  }
  if (headerStart + headerLength > bytes.length) {
    throw new Error(
      `truncated CAR: header length ${String(headerLength)} exceeds remaining ${String(bytes.length - headerStart)} bytes`,
    );
  }
  const headerBytes = bytes.slice(headerStart, headerStart + headerLength);
  const roots = parseHeader(headerBytes);

  const blocks = new Map<string, Uint8Array>();
  let offset = headerStart + headerLength;
  while (offset < bytes.length) {
    const blockStart = offset;
    const [sectionLength, afterLength] = readUnsignedVarint(bytes, offset, 'CAR block length');
    offset = afterLength;
    if (sectionLength === 0) {
      throw new Error(
        `malformed CAR: zero-length block section at offset ${String(blockStart)} (trailing garbage or empty block)`,
      );
    }
    if (offset + sectionLength > bytes.length) {
      throw new Error(
        `truncated CAR: block length ${String(sectionLength)} at offset ${String(blockStart)} exceeds remaining ${String(bytes.length - offset)} bytes`,
      );
    }
    const section = bytes.slice(offset, offset + sectionLength);
    offset += sectionLength;

    let parsedCid: ReturnType<typeof parseCidBytes>;
    try {
      parsedCid = parseCidBytes(section, 0);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`malformed CID in CAR block at offset ${String(blockStart)}: ${message}`);
    }
    const { cid, consumed } = parsedCid;
    const cidText = cid.toString();
    if (cid.hashCode !== 0x12) {
      throw new Error(
        `unsupported CID hash code 0x${cid.hashCode.toString(16)} for block "${cidText}": only sha2-256 (0x12) is supported`,
      );
    }
    if (cid.digest.length !== 32) {
      throw new Error(
        `malformed CID for block "${cidText}": sha2-256 digest must be 32 bytes, got ${String(cid.digest.length)}`,
      );
    }
    const data = section.slice(consumed);
    const existing = blocks.get(cidText);
    if (existing !== undefined) {
      if (!bytesEqual(existing, data)) {
        throw new Error(`duplicate CID "${cidText}" with differing block bytes`);
      }
      continue;
    }
    const computed = sha256(data);
    if (!bytesEqual(computed, cid.digest)) {
      throw new Error(`block bytes do not match CID "${cidText}": sha2-256 digest mismatch`);
    }
    blocks.set(cidText, data);
  }

  return { roots, blocks };
}

/** Author-tree named alias: parse a CAR and return its roots and block index. */
export function parseAuthorTreeCar(bytes: Uint8Array): CarV1 {
  return parseCarV1(bytes);
}
