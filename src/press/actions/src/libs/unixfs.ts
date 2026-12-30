// ============================================================================
// Minimal UnixFS content-item leaf decoder.
//
// Pure, dependency-free (no node builtins, no external runtime deps): it reads
// a content-item leaf directly out of the block index of an author-tree CAR.
// Supports raw leaves (0x55) and dag-pb/PBNode UnixFS files (0x70), including
// multi-chunk files whose PBNode links reference further dag-pb or raw blocks.
// ============================================================================

import { parseCidBytes, parseCidString } from '@s2s/soul2soul-shared/lit-actions';

const RAW_CODEC = 0x55;
const DAG_PB_CODEC = 0x70;

const UNIXFS_FILE = 2;

function readVarint(bytes: Uint8Array, offset: number, what: string): [number, number] {
  let value = 0;
  let scale = 1;
  let pos = offset;
  for (let i = 0; i < 10; i++) {
    if (pos >= bytes.length) throw new Error(`truncated ${what}`);
    const byte = bytes[pos++];
    value += (byte & 0x7f) * scale;
    if (value > Number.MAX_SAFE_INTEGER) throw new Error(`${what} exceeds safe integer range`);
    if ((byte & 0x80) === 0) return [value, pos];
    scale *= 128;
  }
  throw new Error(`${what} too long`);
}

function readLengthDelimited(
  bytes: Uint8Array,
  offset: number,
  what: string,
): [Uint8Array, number] {
  const [length, start] = readVarint(bytes, offset, `${what} length`);
  if (start + length > bytes.length) throw new Error(`truncated ${what}`);
  return [bytes.slice(start, start + length), start + length];
}

function skipField(bytes: Uint8Array, offset: number, wire: number, what: string): number {
  if (wire === 0) {
    const [, next] = readVarint(bytes, offset, what);
    return next;
  }
  if (wire === 1) {
    if (offset + 8 > bytes.length) throw new Error(`truncated ${what}`);
    return offset + 8;
  }
  if (wire === 2) {
    const [, next] = readLengthDelimited(bytes, offset, what);
    return next;
  }
  if (wire === 5) {
    if (offset + 4 > bytes.length) throw new Error(`truncated ${what}`);
    return offset + 4;
  }
  throw new Error(`malformed ${what}: unsupported wire type ${String(wire)}`);
}

function parseLinkCid(link: Uint8Array): string {
  let offset = 0;
  let hash: Uint8Array | undefined;
  while (offset < link.length) {
    const [tag, afterTag] = readVarint(link, offset, 'PBLink field');
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (field === 0) throw new Error('malformed PBLink: field number 0');
    if (field === 1 && wire === 2) {
      const [value, next] = readLengthDelimited(link, afterTag, 'PBLink Hash');
      hash = value;
      offset = next;
    } else if (field === 2 && wire === 2) {
      // Name: not needed to read a file leaf.
      offset = skipField(link, afterTag, wire, 'PBLink Name');
    } else if (field === 3 && wire === 0) {
      offset = skipField(link, afterTag, wire, 'PBLink Tsize');
    } else {
      offset = skipField(link, afterTag, wire, 'PBLink field');
    }
  }
  if (hash === undefined) throw new Error('malformed PBLink: missing Hash');
  const { cid, consumed } = parseCidBytes(hash, 0);
  if (consumed !== hash.length) throw new Error('malformed PBLink Hash: trailing bytes after CID');
  return cid.toString();
}

function parseUnixfsData(data: Uint8Array): { type: number; data: Uint8Array | undefined } {
  let offset = 0;
  let type: number | undefined;
  let payload: Uint8Array | undefined;
  while (offset < data.length) {
    const [tag, afterTag] = readVarint(data, offset, 'UnixFS Data field');
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (field === 0) throw new Error('malformed UnixFS Data: field number 0');
    if (field === 1 && wire === 0) {
      const [value, next] = readVarint(data, afterTag, 'UnixFS Data Type');
      type = value;
      offset = next;
    } else if (field === 2 && wire === 2) {
      const [value, next] = readLengthDelimited(data, afterTag, 'UnixFS Data');
      payload = value;
      offset = next;
    } else {
      offset = skipField(data, afterTag, wire, 'UnixFS Data field');
    }
  }
  if (type === undefined) throw new Error('malformed UnixFS Data: missing Type');
  return { type, data: payload };
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const chunk of chunks) length += chunk.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function decodeDagPbFile(
  blocks: ReadonlyMap<string, Uint8Array>,
  block: Uint8Array,
  ancestors: ReadonlySet<string>,
): Uint8Array {
  let offset = 0;
  let data: Uint8Array | undefined;
  const links: string[] = [];

  while (offset < block.length) {
    const [tag, afterTag] = readVarint(block, offset, 'PBNode field');
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (field === 0) throw new Error('malformed PBNode: field number 0');
    if (field === 1 && wire === 2) {
      const [value, next] = readLengthDelimited(block, afterTag, 'PBNode Data');
      data = value;
      offset = next;
    } else if (field === 2 && wire === 2) {
      const [value, next] = readLengthDelimited(block, afterTag, 'PBNode Links');
      links.push(parseLinkCid(value));
      offset = next;
    } else {
      offset = skipField(block, afterTag, wire, 'PBNode field');
    }
  }

  if (data === undefined) throw new Error('malformed PBNode: missing UnixFS Data');

  const unixfs = parseUnixfsData(data);
  if (unixfs.type !== UNIXFS_FILE) {
    throw new Error(`non-file UnixFS node: type ${String(unixfs.type)}`);
  }

  const chunks: Uint8Array[] = [];
  if (unixfs.data !== undefined) chunks.push(unixfs.data);
  for (const linkCid of links) {
    chunks.push(decodeBlock(blocks, linkCid, ancestors));
  }
  return concatChunks(chunks);
}

function decodeBlock(
  blocks: ReadonlyMap<string, Uint8Array>,
  cidText: string,
  ancestors: ReadonlySet<string>,
): Uint8Array {
  const parsed = parseCidString(cidText);
  const canonical = parsed.toString();
  if (ancestors.has(canonical)) {
    throw new Error(`cycle detected in UnixFS DAG at "${canonical}"`);
  }
  const block = blocks.get(canonical);
  if (block === undefined) {
    throw new Error(`missing block "${canonical}"`);
  }
  if (parsed.codec === RAW_CODEC) {
    return block;
  }
  if (parsed.codec !== DAG_PB_CODEC) {
    throw new Error(
      `unsupported UnixFS leaf codec 0x${parsed.codec.toString(16)} for "${canonical}"`,
    );
  }
  const next = new Set(ancestors);
  next.add(canonical);
  return decodeDagPbFile(blocks, block, next);
}

/** Decode the bytes of a UnixFS file leaf found by `cid` in a CAR block index. */
export function decodeContentItemLeaf(
  blocks: ReadonlyMap<string, Uint8Array>,
  cid: string,
): Uint8Array {
  if (!(blocks instanceof Map) && typeof (blocks as { get?: unknown }).get !== 'function') {
    throw new Error('block index must support get(cid)');
  }
  return decodeBlock(blocks, cid, new Set());
}
