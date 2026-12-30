import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { cidFromDigest, parseCidString } from '@s2s/soul2soul-shared/lit-actions';
import { decodeContentItemLeaf } from './unixfs';

const RAW = 0x55;
const DAG_PB = 0x70;

const concat = (...parts: Uint8Array[]): Uint8Array => {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const varint = (value: number): Uint8Array => {
  const out: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    out.push((remaining % 128) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  out.push(remaining);
  return new Uint8Array(out);
};

const bytesField = (field: number, bytes: Uint8Array): Uint8Array =>
  concat(varint(field * 8 + 2), varint(bytes.length), bytes);

const varintField = (field: number, value: number): Uint8Array =>
  concat(varint(field * 8), varint(value));

const digestOf = (bytes: Uint8Array): Uint8Array =>
  new Uint8Array(createHash('sha256').update(bytes).digest());

const cidOf = (bytes: Uint8Array, codec: number): string =>
  cidFromDigest(codec, digestOf(bytes)).toString();

const unixfsData = (type: number, data?: Uint8Array): Uint8Array =>
  concat(varintField(1, type), ...(data === undefined ? [] : [bytesField(2, data)]));

const pbLink = (cid: string, name?: string): Uint8Array =>
  concat(
    bytesField(1, parseCidString(cid).bytes),
    ...(name === undefined ? [] : [bytesField(2, new TextEncoder().encode(name))]),
  );

const pbNode = (data: Uint8Array | undefined, links: Uint8Array[] = []): Uint8Array =>
  concat(
    ...links.map((link) => bytesField(2, link)),
    ...(data === undefined ? [] : [bytesField(1, data)]),
  );

const dagPbFile = (
  blocks: Map<string, Uint8Array>,
  bytes: Uint8Array,
  links: string[] = [],
): string => {
  const node = pbNode(
    unixfsData(2, bytes),
    links.map((link) => pbLink(link)),
  );
  const cid = cidOf(node, DAG_PB);
  blocks.set(cid, node);
  return cid;
};

describe('decodeContentItemLeaf', () => {
  it('returns raw leaf bytes (0x55)', () => {
    const bytes = new TextEncoder().encode('{"title":"raw"}');
    const cid = cidOf(bytes, RAW);
    const blocks = new Map([[cid, bytes]]);

    expect(decodeContentItemLeaf(blocks, cid)).toEqual(bytes);
    expect(new TextDecoder().decode(decodeContentItemLeaf(blocks, cid))).toBe('{"title":"raw"}');
  });

  it('decodes a dag-pb single-block UnixFS file', () => {
    const blocks = new Map<string, Uint8Array>();
    const cid = dagPbFile(blocks, new TextEncoder().encode('{"title":"single"}'));

    expect(new TextDecoder().decode(decodeContentItemLeaf(blocks, cid))).toBe('{"title":"single"}');
  });

  it('decodes a multi-chunk dag-pb file in link order, following raw and dag-pb children', () => {
    const blocks = new Map<string, Uint8Array>();
    const first = new TextEncoder().encode('{"part":');
    const rawCid = cidOf(first, RAW);
    blocks.set(rawCid, first);
    const secondCid = dagPbFile(blocks, new TextEncoder().encode('"two"}'));

    const internal = pbNode(unixfsData(2), [pbLink(rawCid), pbLink(secondCid)]);
    const rootCid = cidOf(internal, DAG_PB);
    blocks.set(rootCid, internal);

    expect(new TextDecoder().decode(decodeContentItemLeaf(blocks, rootCid))).toBe('{"part":"two"}');
  });

  it('refuses malformed protobuf, missing Data, missing link Hash and non-file UnixFS', () => {
    const blocks = new Map<string, Uint8Array>();

    const directoryCid = (() => {
      const node = pbNode(unixfsData(1));
      const cid = cidOf(node, DAG_PB);
      blocks.set(cid, node);
      return cid;
    })();
    expect(() => decodeContentItemLeaf(blocks, directoryCid)).toThrow(/non-file/);

    const noDataCid = (() => {
      const node = pbNode(undefined);
      const cid = cidOf(node, DAG_PB);
      blocks.set(cid, node);
      return cid;
    })();
    expect(() => decodeContentItemLeaf(blocks, noDataCid)).toThrow(/missing UnixFS Data/);

    const noHashCid = (() => {
      const link = bytesField(2, new TextEncoder().encode('name'));
      const node = pbNode(unixfsData(2), [link]);
      const cid = cidOf(node, DAG_PB);
      blocks.set(cid, node);
      return cid;
    })();
    expect(() => decodeContentItemLeaf(blocks, noHashCid)).toThrow(/missing Hash/);

    const malformed = new Uint8Array([0x0a, 0x05, 0x01]);
    const malformedCid = cidOf(malformed, DAG_PB);
    blocks.set(malformedCid, malformed);
    expect(() => decodeContentItemLeaf(blocks, malformedCid)).toThrow(/malformed|truncated/);
  });

  it('refuses a non-minimal varint encoding', () => {
    const blocks = new Map<string, Uint8Array>();
    const node = pbNode(unixfsData(2, new TextEncoder().encode('x')));
    const nonMinimal = concat(new Uint8Array([0x8a, 0x00]), node.slice(1));
    const cid = cidOf(nonMinimal, DAG_PB);
    blocks.set(cid, nonMinimal);
    expect(() => decodeContentItemLeaf(blocks, cid)).toThrow(/non-minimal varint/);
  });

  it('refuses a cycle and a missing child block', () => {
    const blocks = new Map<string, Uint8Array>();
    const selfCid = cidFromDigest(DAG_PB, new Uint8Array(32).fill(7)).toString();
    const cyclic = pbNode(unixfsData(2), [pbLink(selfCid)]);
    blocks.set(selfCid, cyclic);
    expect(() => decodeContentItemLeaf(blocks, selfCid)).toThrow(/cycle/);

    const missingChild = cidOf(new Uint8Array([1, 2, 3]), RAW);
    const missingParent = pbNode(unixfsData(2), [pbLink(missingChild)]);
    const parentCid = cidOf(missingParent, DAG_PB);
    blocks.set(parentCid, missingParent);
    expect(() => decodeContentItemLeaf(blocks, parentCid)).toThrow(/missing block/);
  });
});
