import { sha256 } from '@noble/hashes/sha2';

import { cidFromDigest, encodeUnsignedVarint, parseCidString } from './cid';

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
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

function encodeHead(major: number, value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`unsupported head value ${String(value)}`);
  }
  if (value < 24) return new Uint8Array([(major << 5) | value]);
  if (value <= 0xff) return new Uint8Array([(major << 5) | 24, value]);
  if (value <= 0xffff) {
    return new Uint8Array([(major << 5) | 25, (value >>> 8) & 0xff, value & 0xff]);
  }
  if (value <= 0xffffffff) {
    return new Uint8Array([
      (major << 5) | 26,
      (value >>> 24) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 8) & 0xff,
      value & 0xff,
    ]);
  }
  const high = Math.floor(value / 2 ** 32);
  const low = value - high * 2 ** 32;
  return new Uint8Array([
    (major << 5) | 27,
    (high >>> 24) & 0xff,
    (high >>> 16) & 0xff,
    (high >>> 8) & 0xff,
    high & 0xff,
    (low >>> 24) & 0xff,
    (low >>> 16) & 0xff,
    (low >>> 8) & 0xff,
    low & 0xff,
  ]);
}

const TEXT_ENCODER = new TextEncoder();

/** Minimal DAG-CBOR encoder for test fixtures (including tag 42 links). */
export function encodeDagCbor(value: unknown, opts: { plainLinks?: boolean } = {}): Uint8Array {
  if (value === null) return new Uint8Array([0xf6]);
  if (value === false) return new Uint8Array([0xf4]);
  if (value === true) return new Uint8Array([0xf5]);
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new Error('test encoder: floats not supported');
    if (value >= 0) return encodeHead(0, value);
    return encodeHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = TEXT_ENCODER.encode(value);
    return concatBytes(encodeHead(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) {
    return concatBytes(encodeHead(2, value.length), value);
  }
  if (Array.isArray(value)) {
    return concatBytes(
      encodeHead(4, value.length),
      ...value.map((item) => encodeDagCbor(item, opts)),
    );
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      !opts.plainLinks &&
      keys.length === 1 &&
      keys[0] === '/' &&
      typeof record['/'] === 'string'
    ) {
      const cidBytes = parseCidString(record['/']).bytes;
      const linkBytes = concatBytes(new Uint8Array([0x00]), cidBytes);
      return concatBytes(encodeHead(6, 42), encodeHead(2, linkBytes.length), linkBytes);
    }
    const entries = keys.map((key) => {
      const encodedKey = encodeDagCbor(key, opts);
      return { encodedKey, encodedValue: encodeDagCbor(record[key], opts) };
    });
    entries.sort((a, b) => {
      if (a.encodedKey.length !== b.encodedKey.length) {
        return a.encodedKey.length - b.encodedKey.length;
      }
      for (let i = 0; i < a.encodedKey.length; i++) {
        if (a.encodedKey[i] !== b.encodedKey[i]) return a.encodedKey[i] - b.encodedKey[i];
      }
      return 0;
    });
    return concatBytes(
      encodeHead(5, entries.length),
      ...entries.flatMap((entry) => [entry.encodedKey, entry.encodedValue]),
    );
  }
  throw new Error(`test encoder: unsupported value of type ${typeof value}`);
}

export function cidForBlock(bytes: Uint8Array, codec = 0x71): string {
  return cidFromDigest(codec, sha256(bytes)).toString();
}

/** Wrap raw header bytes and raw block sections in CAR framing. */
export function frameCar(headerBytes: Uint8Array, sections: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [encodeUnsignedVarint(headerBytes.length), headerBytes];
  for (const section of sections) {
    parts.push(encodeUnsignedVarint(section.length), section);
  }
  return concatBytes(...parts);
}

export function blockSection(cid: string, data: Uint8Array): Uint8Array {
  return concatBytes(parseCidString(cid).bytes, data);
}

/** Assemble a normal CAR v1 from a root list and (cid, bytes) blocks. */
export function assembleCar(roots: string[], blocks: Iterable<[string, Uint8Array]>): Uint8Array {
  const header = encodeDagCbor({
    version: 1,
    roots: roots.map((root) => ({ '/': root })),
  });
  const sections = [...blocks].map(([cid, data]) => blockSection(cid, data));
  return frameCar(header, sections);
}

/** In-memory dag-cbor node builder matching buildAuthorTree's putNode seam. */
export function dagCborNodeStore() {
  const blocks = new Map<string, Uint8Array>();
  return {
    blocks,
    putNode: (node: unknown): Promise<string> => {
      const bytes = encodeDagCbor(node);
      const cid = cidForBlock(bytes, 0x71);
      blocks.set(cid, bytes);
      return Promise.resolve(cid);
    },
  };
}
