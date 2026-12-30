import { describe, expect, it } from 'vitest';

import { parseAuthorTreeCar, parseCarV1 } from './car';
import { cidFromDigest, encodeUnsignedVarint } from './cid';
import {
  assembleCar,
  blockSection,
  cidForBlock,
  concatBytes,
  encodeDagCbor,
  frameCar,
} from './test-helpers';

const HEADER = encodeDagCbor({ version: 1, roots: [] });

describe('tree/CAR v1 reader', () => {
  it('round-trips roots and blocks with deterministic CID keys', () => {
    const dataA = new Uint8Array([0x01, 0x02, 0x03]);
    const dataB = new Uint8Array([0xaa, 0xbb]);
    const cidA = cidForBlock(dataA, 0x71);
    const cidB = cidForBlock(dataB, 0x71);
    const carBytes = assembleCar(
      [cidA],
      [
        [cidB, dataB],
        [cidA, dataA],
      ],
    );

    const parsed = parseCarV1(carBytes);
    expect(parsed.roots).toEqual([cidA]);
    expect([...parsed.blocks.keys()].sort()).toEqual([cidA, cidB].sort());
    expect(parsed.blocks.get(cidA)).toEqual(dataA);
    expect(parsed.blocks.get(cidB)).toEqual(dataB);
    expect(parseAuthorTreeCar(carBytes)).toEqual(parsed);
  });

  it('accepts identical duplicate blocks and refuses conflicting duplicates', () => {
    const dataA = new Uint8Array([0x01, 0x02, 0x03]);
    const dataB = new Uint8Array([0x09, 0x09]);
    const cidA = cidForBlock(dataA, 0x71);

    const identical = frameCar(HEADER, [blockSection(cidA, dataA), blockSection(cidA, dataA)]);
    expect(parseCarV1(identical).blocks.get(cidA)).toEqual(dataA);

    const conflicting = frameCar(HEADER, [blockSection(cidA, dataA), blockSection(cidA, dataB)]);
    expect(() => parseCarV1(conflicting)).toThrow(/duplicate CID .* with differing block bytes/);
  });

  it('refuses a wrong version and non-dag-cbor or malformed headers', () => {
    expect(() => parseCarV1(frameCar(encodeDagCbor({ version: 2, roots: [] }), []))).toThrow(
      /unsupported CAR version 2/,
    );
    expect(() => parseCarV1(frameCar(new Uint8Array([0xff]), []))).toThrow(
      /malformed CAR header \(expected dag-cbor\)/,
    );
    expect(() => parseCarV1(frameCar(encodeDagCbor([1, 2]), []))).toThrow(
      /malformed CAR header: expected a dag-cbor map/,
    );
    expect(() => parseCarV1(frameCar(encodeDagCbor({ version: 1 }), []))).toThrow(
      /malformed CAR header: expected keys version, roots/,
    );
    expect(() => parseCarV1(frameCar(encodeDagCbor({ version: 1, roots: 'x' }), []))).toThrow(
      /roots must be an array/,
    );
    expect(() => parseCarV1(frameCar(encodeDagCbor({ version: 1, roots: ['nope'] }), []))).toThrow(
      /expected a \{ '\/': cid \} link/,
    );
    expect(() => parseCarV1(new Uint8Array([0x00]))).toThrow(/zero-length header/);
  });

  it('refuses non-minimal varint encodings', () => {
    expect(() => parseCarV1(new Uint8Array([0x80, 0x00]))).toThrow(/non-minimal varint/);
    const valid = assembleCar([], []);
    expect(() => parseCarV1(concatBytes(valid, new Uint8Array([0x80, 0x00])))).toThrow(
      /non-minimal varint/,
    );
  });

  it('refuses truncated headers, truncated blocks and trailing garbage', () => {
    const truncatedHeader = concatBytes(new Uint8Array([0x0a]), new Uint8Array([0x00]));
    expect(() => parseCarV1(truncatedHeader)).toThrow(/truncated CAR: header length/);

    const data = new Uint8Array([1, 2, 3]);
    const cid = cidForBlock(data, 0x71);
    const valid = assembleCar([cid], [[cid, data]]);
    expect(() => parseCarV1(concatBytes(valid, new Uint8Array([0x00])))).toThrow(
      /zero-length block section .*trailing garbage/,
    );
    expect(() => parseCarV1(concatBytes(valid, new Uint8Array([0xff])))).toThrow(
      /truncated CAR block length/,
    );

    const truncatedBlock = concatBytes(
      encodeUnsignedVarint(HEADER.length),
      HEADER,
      encodeUnsignedVarint(100),
      new Uint8Array([1, 2]),
    );
    expect(() => parseCarV1(truncatedBlock)).toThrow(/truncated CAR: block length/);
  });

  it('refuses malformed CIDs, unsupported hash codes and digest mismatches', () => {
    const badCidSection = new Uint8Array([0x09, 0x01, 0x02]);
    expect(() => parseCarV1(frameCar(HEADER, [badCidSection]))).toThrow(
      /malformed CID in CAR block/,
    );

    const sha512Cid = cidFromDigest(0x71, new Uint8Array(32).fill(1), 0x13);
    const unsupportedHash = concatBytes(sha512Cid.bytes, new Uint8Array([1]));
    expect(() => parseCarV1(frameCar(HEADER, [unsupportedHash]))).toThrow(
      /unsupported CID hash code 0x13/,
    );

    const shortDigestCid = cidFromDigest(0x71, new Uint8Array(16).fill(2), 0x12);
    expect(() =>
      parseCarV1(frameCar(HEADER, [concatBytes(shortDigestCid.bytes, new Uint8Array([1]))])),
    ).toThrow(/sha2-256 digest must be 32 bytes/);

    const expectedData = new Uint8Array([1, 2, 3]);
    const cid = cidForBlock(expectedData, 0x71);
    expect(() =>
      parseCarV1(frameCar(HEADER, [blockSection(cid, new Uint8Array([9, 9, 9]))])),
    ).toThrow(/digest mismatch/);
  });
});
