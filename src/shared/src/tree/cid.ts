// ============================================================================
// Minimal CID binary/string codec for the CAR reader.
//
// Pure, dependency-free, no node builtins: the action bundle imports this
// through `lit-actions.ts` (INV-7). Only CIDv0 (base58btc Qm…) and CIDv1
// (base32 lower, `b…`) are accepted. CID strings are normalised from the
// parsed fields so one block always has one deterministic key.
// ============================================================================

export interface Cid {
  version: 0 | 1;
  codec: number;
  hashCode: number;
  digest: Uint8Array;
  /** Canonical binary CID (CIDv0 is the bare multihash). */
  bytes: Uint8Array;
  toString(): string;
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const BASE58_LOOKUP: Record<string, number | undefined> = {};
for (let i = 0; i < BASE58_ALPHABET.length; i++) BASE58_LOOKUP[BASE58_ALPHABET[i]] = i;

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const BASE32_LOOKUP: Record<string, number | undefined> = {};
for (let i = 0; i < BASE32_ALPHABET.length; i++) BASE32_LOOKUP[BASE32_ALPHABET[i]] = i;

/** Unsigned LEB128 varint reader, bounded to safe JS integers. */
export function readUnsignedVarint(
  bytes: Uint8Array,
  offset: number,
  what = 'varint',
): [number, number] {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    if (pos >= bytes.length) {
      throw new Error(`truncated ${what}`);
    }
    const byte = bytes[pos++];
    const low = byte & 0x7f;
    if (shift > 56) {
      throw new Error(`${what} too long`);
    }
    value += low * 2 ** shift;
    if (value > Number.MAX_SAFE_INTEGER) {
      throw new Error(`${what} exceeds safe integer range`);
    }
    if ((byte & 0x80) === 0) {
      if (byte === 0 && pos > offset + 1) {
        throw new Error(`${what}: non-minimal varint encoding`);
      }
      return [value, pos];
    }
    shift += 7;
  }
}

export function encodeUnsignedVarint(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`invalid varint value: ${String(value)}`);
  }
  const out: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    out.push((remaining % 128) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  out.push(remaining);
  return new Uint8Array(out);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function base58Encode(bytes: Uint8Array): string {
  let num = 0n;
  for (const byte of bytes) num = num * 256n + BigInt(byte);
  let result = '';
  while (num > 0n) {
    result = BASE58_ALPHABET[Number(num % 58n)] + result;
    num /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    result = '1' + result;
  }
  return result;
}

function base58Decode(text: string): Uint8Array {
  let num = 0n;
  for (const char of text) {
    const digit = BASE58_LOOKUP[char];
    if (digit === undefined) throw new Error(`invalid base58 character "${char}"`);
    num = num * 58n + BigInt(digit);
  }
  let leadingZeros = 0;
  for (const char of text) {
    if (char !== '1') break;
    leadingZeros++;
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.unshift(Number(num & 0xffn));
    num /= 256n;
  }
  const out = new Uint8Array(leadingZeros + bytes.length);
  for (let i = 0; i < bytes.length; i++) out[leadingZeros + i] = bytes[i];
  return out;
}

function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let buffer = 0;
  let result = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += BASE32_ALPHABET[(buffer >>> (bits - 5)) & 0x1f];
      bits -= 5;
    }
  }
  if (bits > 0) result += BASE32_ALPHABET[(buffer << (5 - bits)) & 0x1f];
  return result;
}

function base32Decode(text: string): Uint8Array {
  if (text.length === 0) throw new Error('empty base32 CID');
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of text) {
    const val = BASE32_LOOKUP[char];
    if (val === undefined) throw new Error(`invalid base32 character "${char}"`);
    buffer = (buffer << 5) | val;
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(bytes);
}

function makeCid(version: 0 | 1, codec: number, hashCode: number, digest: Uint8Array): Cid {
  const multihash = concatBytes(
    encodeUnsignedVarint(hashCode),
    encodeUnsignedVarint(digest.length),
    digest,
  );
  const bytes =
    version === 0
      ? multihash
      : concatBytes(encodeUnsignedVarint(1), encodeUnsignedVarint(codec), multihash);
  return {
    version,
    codec,
    hashCode,
    digest: digest.length === 0 ? digest : new Uint8Array(digest),
    bytes,
    toString(): string {
      return version === 0 ? base58Encode(bytes) : 'b' + base32Encode(bytes);
    },
  };
}

/** Build a CIDv1 from a raw sha2-256 digest (or an arbitrary hash code). */
export function cidFromDigest(codec: number, digest: Uint8Array, hashCode = 0x12): Cid {
  return makeCid(1, codec, hashCode, digest);
}

/** Parse one binary CID starting at `offset`; returns it and the next offset. */
export function parseCidBytes(bytes: Uint8Array, offset = 0): { cid: Cid; consumed: number } {
  const start = offset;
  const [first, afterFirst] = readUnsignedVarint(bytes, offset, 'CID version');

  if (first === 1) {
    const [codec, p1] = readUnsignedVarint(bytes, afterFirst, 'CID codec');
    const [hashCode, p2] = readUnsignedVarint(bytes, p1, 'CID multihash code');
    const [hashLength, p3] = readUnsignedVarint(bytes, p2, 'CID multihash length');
    if (p3 + hashLength > bytes.length) {
      throw new Error('truncated CID multihash digest');
    }
    const digest = bytes.slice(p3, p3 + hashLength);
    const consumed = p3 + hashLength - start;
    return { cid: makeCid(1, codec, hashCode, digest), consumed };
  }

  if (first === 0x12) {
    // CIDv0 is a bare sha2-256 multihash (0x12 0x20 <32 bytes>).
    const [hashLength, p1] = readUnsignedVarint(bytes, afterFirst, 'CIDv0 multihash length');
    if (hashLength !== 32) {
      throw new Error(
        `malformed CIDv0: expected a 32-byte sha2-256 digest, got ${String(hashLength)}`,
      );
    }
    if (p1 + hashLength > bytes.length) {
      throw new Error('truncated CIDv0 multihash digest');
    }
    const digest = bytes.slice(p1, p1 + hashLength);
    const consumed = p1 + hashLength - start;
    return { cid: makeCid(0, 0x70, 0x12, digest), consumed };
  }

  throw new Error(`unsupported or malformed CID version ${String(first)}`);
}

/** Parse a canonical CID string (CIDv0 base58btc or CIDv1 base32lower). */
export function parseCidString(value: string): Cid {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('empty CID string');
  }
  if (value.startsWith('Qm')) {
    const bytes = base58Decode(value);
    const { cid, consumed } = parseCidBytes(bytes, 0);
    if (consumed !== bytes.length || cid.version !== 0) {
      throw new Error(`malformed CID "${value}"`);
    }
    if (cid.toString() !== value) {
      throw new Error(`malformed CID "${value}": non-canonical encoding`);
    }
    return cid;
  }
  if (value.startsWith('b')) {
    const bytes = base32Decode(value.slice(1));
    const { cid, consumed } = parseCidBytes(bytes, 0);
    if (consumed !== bytes.length || cid.version !== 1) {
      throw new Error(`malformed CID "${value}"`);
    }
    if (cid.toString() !== value) {
      throw new Error(`malformed CID "${value}": non-canonical encoding`);
    }
    return cid;
  }
  throw new Error(`malformed CID "${value}": expected a CIDv0 (Qm…) or CIDv1 base32 (b…) string`);
}

/** Canonical string for a CID input, refusing malformed or unsupported CIDs. */
export function canonicalCid(value: string, what = 'CID'): string {
  let cid: Cid;
  try {
    cid = parseCidString(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`invalid ${what} "${value}": ${message}`);
  }
  if (cid.hashCode !== 0x12) {
    throw new Error(
      `invalid ${what} "${value}": unsupported CID hash code 0x${cid.hashCode.toString(16)} (only sha2-256 0x12 is supported)`,
    );
  }
  if (cid.digest.length !== 32) {
    throw new Error(
      `invalid ${what} "${value}": sha2-256 digest must be 32 bytes, got ${String(cid.digest.length)}`,
    );
  }
  return cid.toString();
}
