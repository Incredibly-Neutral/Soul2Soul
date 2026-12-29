import { describe, expect, it } from 'vitest';

import { decodeDagCbor } from './cbor';
import { cidForBlock, concatBytes, encodeDagCbor } from './test-helpers';

function decodeRaw(bytes: number[] | Uint8Array): unknown {
  return decodeDagCbor(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
}

describe('tree/dag-cbor decoder', () => {
  it('round-trips the node shapes, including tag 42 links', () => {
    const linkCid = cidForBlock(new Uint8Array([1, 2, 3]), 0x71);
    const value = {
      format: 's2s-author-tree/1',
      count: 42,
      small: 23,
      big: 2 ** 40,
      negative: -25,
      bytes: new Uint8Array([0, 255, 7]),
      text: 'héllo — 世界',
      list: [true, false, null, 0, -1],
      nested: { a: 1, b: [{ '/': linkCid }] },
      link: { '/': linkCid },
    };
    expect(decodeDagCbor(encodeDagCbor(value))).toEqual(value);
  });

  it('decodes integers at the CBOR head boundaries', () => {
    for (const n of [0, 23, 24, 255, 256, 65535, 65536, 0xffffffff, 2 ** 40]) {
      expect(decodeRaw(encodeDagCbor(n))).toBe(n);
      expect(decodeRaw(encodeDagCbor(-1 - n))).toBe(-1 - n);
    }
    expect(decodeRaw([0x20])).toBe(-1);
    expect(decodeRaw([0x37])).toBe(-24);
  });

  it('decodes a tag 42 link to dag-json form', () => {
    const cid = cidForBlock(new Uint8Array([9, 8, 7]), 0x71);
    const encoded = encodeDagCbor({ '/': cid });
    expect(encoded[0]).toBe(0xd8);
    expect(encoded[1]).toBe(0x2a);
    expect(decodeDagCbor(encoded)).toEqual({ '/': cid });
  });

  it('refuses malformed tag 42 links', () => {
    const cidBytes = concatBytes(new Uint8Array([0x01, 0x71, 0x12, 0x20]), new Uint8Array(32));
    const tag42 = (payload: Uint8Array) =>
      concatBytes(
        new Uint8Array([0xd8, 0x2a]),
        payload.length < 24
          ? new Uint8Array([0x40 + payload.length])
          : new Uint8Array([0x58, payload.length]),
        payload,
      );

    expect(() => decodeRaw(tag42(concatBytes(new Uint8Array([0x01]), cidBytes)))).toThrow(/0x00/);
    expect(() =>
      decodeRaw(tag42(concatBytes(new Uint8Array([0x00]), cidBytes, new Uint8Array([0x00])))),
    ).toThrow(/trailing bytes after CID/);
    expect(() => decodeRaw([0xd8, 0x2a, 0x61, 0x61])).toThrow(/must wrap a byte string/);
  });

  it('refuses indefinite lengths', () => {
    expect(() => decodeRaw([0x9f, 0xff])).toThrow(/indefinite/);
    expect(() => decodeRaw([0x5f, 0xff])).toThrow(/indefinite/);
    expect(() => decodeRaw([0x7f, 0xff])).toThrow(/indefinite/);
    expect(() => decodeRaw([0xbf, 0xff])).toThrow(/indefinite/);
    expect(() => decodeRaw([0x1f])).toThrow(/indefinite/);
  });

  it('refuses floats, unsupported simple values and unsupported tags', () => {
    expect(() => decodeRaw([0xfb, 0, 0, 0, 0, 0, 0, 0, 0])).toThrow(/float/);
    expect(() => decodeRaw([0xf9, 0x00, 0x00])).toThrow(/float/);
    expect(() => decodeRaw([0xf7])).toThrow(/simple value 23/);
    expect(() => decodeRaw([0xf8, 0x20])).toThrow(/simple values/);
    expect(() => decodeRaw([0xc1, 0x00])).toThrow(/unsupported dag-cbor tag 1/);
    expect(() => decodeRaw([0x1c])).toThrow(/unsupported additional information/);
  });

  it('refuses non-string map keys and duplicate map keys', () => {
    expect(() => decodeRaw([0xa1, 0x01, 0x02])).toThrow(/map keys must be text strings/);
    expect(() => decodeRaw([0xa2, 0x61, 0x61, 0x01, 0x61, 0x61, 0x02])).toThrow(
      /duplicate dag-cbor map key "a"/,
    );
  });

  it('keeps a __proto__ map key as an own property rather than mutating the prototype', () => {
    const withProtoKey = (value: unknown): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      Object.defineProperty(out, '__proto__', {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      return out;
    };

    for (const value of [{ polluted: true }, 'primitive-value', 7]) {
      const decoded = decodeDagCbor(encodeDagCbor(withProtoKey(value))) as Record<string, unknown>;
      expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(decoded, '__proto__')).toBe(true);
      const descriptor = Object.getOwnPropertyDescriptor(decoded, '__proto__');
      expect(descriptor?.enumerable).toBe(true);
      expect(descriptor?.value).toEqual(value);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    }
  });

  it('decodes UTF-8 with the pure fallback when TextDecoder is absent', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'TextDecoder');
    const value = { text: 'héllo — 世界' };
    try {
      Object.defineProperty(globalThis, 'TextDecoder', {
        value: undefined,
        configurable: true,
        writable: true,
      });
      expect(decodeDagCbor(encodeDagCbor(value))).toEqual(value);
      expect(() => decodeRaw([0x62, 0xff, 0xfe])).toThrow(/invalid UTF-8/);
    } finally {
      if (descriptor === undefined) {
        Reflect.deleteProperty(globalThis, 'TextDecoder');
      } else {
        Object.defineProperty(globalThis, 'TextDecoder', descriptor);
      }
    }
  });

  it('refuses invalid UTF-8, trailing bytes and truncation', () => {
    expect(() => decodeRaw([0x62, 0xff, 0xfe])).toThrow(/invalid UTF-8/);
    expect(() => decodeRaw(concatBytes(encodeDagCbor(1), new Uint8Array([0x00])))).toThrow(
      /trailing bytes/,
    );
    expect(() => decodeRaw([])).toThrow(/truncated/);
    expect(() => decodeRaw([0x63, 0x61])).toThrow(/truncated/);
    expect(() => decodeRaw([0x82, 0x01])).toThrow(/truncated/);
  });
});
