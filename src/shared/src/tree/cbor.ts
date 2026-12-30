// ============================================================================
// Minimal DAG-CBOR decoder.
//
// Covers the shapes the author tree and the CAR header use: unsigned and
// negative integers, byte strings, text strings, arrays, string-keyed maps,
// booleans, null, and tag 42 links (0x00 + binary CID) decoded to dag-json
// `{ '/': '<cid>' }`. Indefinite lengths, floats, other tags/simple values,
// non-string map keys and trailing bytes are refused. Pure, no dependencies.
// ============================================================================

import { parseCidBytes } from './cid';

export interface DagJsonLink {
  '/': string;
}

let utf8Decoder: TextDecoder | undefined;
const MAX_DEPTH = 512;

interface DecodeState {
  bytes: Uint8Array;
  pos: number;
  depth: number;
}

function readByte(state: DecodeState, what: string): number {
  if (state.pos >= state.bytes.length) {
    throw new Error(`truncated dag-cbor while reading ${what}`);
  }
  return state.bytes[state.pos++];
}

function readUintArgument(state: DecodeState, additional: number, what: string): number {
  if (additional < 24) return additional;
  if (additional === 24) return readByte(state, what);
  if (additional === 25) {
    const hi = readByte(state, what);
    const lo = readByte(state, what);
    return hi * 256 + lo;
  }
  if (additional === 26) {
    const b0 = readByte(state, what);
    const b1 = readByte(state, what);
    const b2 = readByte(state, what);
    const b3 = readByte(state, what);
    return ((b0 * 256 + b1) * 256 + b2) * 256 + b3;
  }
  if (additional === 27) {
    let value = 0;
    for (let i = 0; i < 8; i++) {
      value = value * 256 + readByte(state, what);
      if (value > Number.MAX_SAFE_INTEGER) {
        throw new Error(`${what}: 64-bit integer exceeds safe integer range`);
      }
    }
    return value;
  }
  if (additional === 31) {
    throw new Error(`${what}: indefinite lengths are not supported`);
  }
  throw new Error(`${what}: unsupported additional information ${String(additional)}`);
}

function readLengthArgument(state: DecodeState, additional: number, what: string): number {
  const length = readUintArgument(state, additional, what);
  if (length > state.bytes.length - state.pos) {
    throw new Error(
      `truncated dag-cbor: ${what} length ${String(length)} exceeds remaining ${String(state.bytes.length - state.pos)} bytes`,
    );
  }
  return length;
}

function decodeUtf8Fallback(bytes: Uint8Array): string {
  const out: string[] = [];
  let i = 0;
  const continuation = (min: number, max: number): number => {
    if (i >= bytes.length) throw new Error('invalid UTF-8 in dag-cbor text string');
    const byte = bytes[i++];
    if (byte < min || byte > max) throw new Error('invalid UTF-8 in dag-cbor text string');
    return byte;
  };
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out.push(String.fromCharCode(b0));
      continue;
    }
    let codePoint: number;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = continuation(0x80, 0xbf);
      codePoint = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      const b1 = continuation(b0 === 0xe0 ? 0xa0 : 0x80, b0 === 0xed ? 0x9f : 0xbf);
      const b2 = continuation(0x80, 0xbf);
      codePoint = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      const b1 = continuation(b0 === 0xf0 ? 0x90 : 0x80, b0 === 0xf4 ? 0x8f : 0xbf);
      const b2 = continuation(0x80, 0xbf);
      const b3 = continuation(0x80, 0xbf);
      codePoint = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
    } else {
      throw new Error('invalid UTF-8 in dag-cbor text string');
    }
    out.push(String.fromCodePoint(codePoint));
  }
  return out.join('');
}

function decodeUtf8(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    utf8Decoder ??= new TextDecoder('utf-8', { fatal: true });
    try {
      return utf8Decoder.decode(bytes);
    } catch {
      throw new Error('invalid UTF-8 in dag-cbor text string');
    }
  }
  return decodeUtf8Fallback(bytes);
}

function decodeText(state: DecodeState, length: number): string {
  const slice = state.bytes.subarray(state.pos, state.pos + length);
  state.pos += length;
  return decodeUtf8(slice);
}

function decodeItem(state: DecodeState): unknown {
  if (state.depth > MAX_DEPTH) {
    throw new Error(`dag-cbor nesting exceeds depth limit ${String(MAX_DEPTH)}`);
  }
  state.depth++;
  try {
    const initial = readByte(state, 'value');
    const major = initial >>> 5;
    const additional = initial & 0x1f;

    switch (major) {
      case 0: // unsigned integer
        return readUintArgument(state, additional, 'unsigned integer');
      case 1: // negative integer
        return -1 - readUintArgument(state, additional, 'negative integer');
      case 2: {
        // byte string
        const length = readLengthArgument(state, additional, 'byte string');
        const value = state.bytes.slice(state.pos, state.pos + length);
        state.pos += length;
        return value;
      }
      case 3: {
        // text string
        const length = readLengthArgument(state, additional, 'text string');
        return decodeText(state, length);
      }
      case 4: {
        // array
        const length = readUintArgument(state, additional, 'array');
        if (length > state.bytes.length - state.pos) {
          throw new Error(
            `truncated dag-cbor: array length ${String(length)} exceeds remaining ${String(state.bytes.length - state.pos)} bytes`,
          );
        }
        const out: unknown[] = [];
        for (let i = 0; i < length; i++) out.push(decodeItem(state));
        return out;
      }
      case 5: {
        // map
        const length = readUintArgument(state, additional, 'map');
        if (length > state.bytes.length - state.pos) {
          throw new Error(
            `truncated dag-cbor: map length ${String(length)} exceeds remaining ${String(state.bytes.length - state.pos)} bytes`,
          );
        }
        const out: Record<string, unknown> = {};
        const seen = new Set<string>();
        for (let i = 0; i < length; i++) {
          const keyInitial = readByte(state, 'map key');
          if (keyInitial >>> 5 !== 3) {
            throw new Error('dag-cbor map keys must be text strings');
          }
          const keyLength = readLengthArgument(state, keyInitial & 0x1f, 'map key text string');
          const key = decodeText(state, keyLength);
          if (seen.has(key)) {
            throw new Error(`duplicate dag-cbor map key "${key}"`);
          }
          seen.add(key);
          const value = decodeItem(state);
          Object.defineProperty(out, key, {
            value,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
        return out;
      }
      case 6: {
        // tag
        const tag = readUintArgument(state, additional, 'tag');
        if (tag !== 42) {
          throw new Error(`unsupported dag-cbor tag ${String(tag)}`);
        }
        const contentInitial = readByte(state, 'tag 42 link');
        if (contentInitial >>> 5 !== 2) {
          throw new Error('dag-cbor tag 42 must wrap a byte string link');
        }
        const length = readLengthArgument(state, contentInitial & 0x1f, 'tag 42 link byte string');
        const linkBytes = state.bytes.slice(state.pos, state.pos + length);
        state.pos += length;
        if (linkBytes.length === 0 || linkBytes[0] !== 0x00) {
          throw new Error('malformed dag-cbor tag 42 link: expected a 0x00 multibase prefix');
        }
        let cidText: string;
        try {
          const { cid, consumed } = parseCidBytes(linkBytes, 1);
          if (consumed !== linkBytes.length - 1) {
            throw new Error('trailing bytes after CID in tag 42 link');
          }
          cidText = cid.toString();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(`malformed dag-cbor tag 42 link: ${message}`);
        }
        return { '/': cidText };
      }
      case 7: {
        // simple values / floats
        if (additional === 20) return false;
        if (additional === 21) return true;
        if (additional === 22) return null;
        if (additional === 31) {
          throw new Error('dag-cbor: indefinite lengths are not supported');
        }
        if (additional === 25 || additional === 26 || additional === 27) {
          throw new Error(`dag-cbor floats are not supported (additional ${String(additional)})`);
        }
        if (additional === 24) {
          throw new Error('dag-cbor simple values beyond false/true/null are not supported');
        }
        throw new Error(`dag-cbor simple value ${String(additional)} is not supported`);
      }
      default:
        throw new Error(`unsupported dag-cbor major type ${String(major)}`);
    }
  } finally {
    state.depth--;
  }
}

/** Decode one complete DAG-CBOR value, refusing trailing bytes. */
export function decodeDagCbor(bytes: Uint8Array): unknown {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('dag-cbor input must be a Uint8Array');
  }
  const state: DecodeState = { bytes, pos: 0, depth: 0 };
  const value = decodeItem(state);
  if (state.pos !== bytes.length) {
    throw new Error(
      `trailing bytes after dag-cbor value: ${String(bytes.length - state.pos)} byte(s)`,
    );
  }
  return value;
}
