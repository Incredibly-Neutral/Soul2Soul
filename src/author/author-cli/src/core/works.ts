// ============================================================================
// The authored works list — one JSON record on the author Safe's records module.
//
//   key   `works`
//   value {"v":1,"works":[{"genesis":"0x<64 hex>","publication":"0x<module>","path":"/slug/","title":"The Book"}]}
//
// `genesis` is the content identity the chain reports, `0x` + 64 lowercase hex;
// the publication is the publication module's address, never the publication Safe.
// `path` is the page path the preview returned and `title` the note's own title,
// so every entry this build writes carries both. An entry read from an older
// record without a path keeps the empty string and is serialised back without a
// `path` field; one without a title keeps no title and is serialised back
// without a `title` field. Reading or rewriting the list never repairs either in
// place. Entries are unique by (genesis, publication) and keep their order; an
// append replaces a pair's path and title in place and a new pair goes last.
//
// Everything here is pure except the cap: the command does the reads and writes,
// this module decides what the bytes are allowed to be.
// ============================================================================

import { getAddress, isAddress, type Address } from 'viem';

import { CliError, UsageError } from '../lib/errors';
import { WORKS_MAX_BYTES } from './author-records';

/** A page path longer than this is refused: it is a path, not a document. */
export const WORKS_PATH_MAX_BYTES = 256;

/** A title longer than this is refused: it is a byline, not a document. */
export const WORKS_TITLE_MAX_BYTES = 256;

export interface WorkEntry {
  /** `0x` + 64 hex, the shared `toBytes32Id` form of the content id. */
  genesis: string;
  /** The publication module that carries the work, not the publication Safe. */
  publication: Address;
  /**
   * Root-absolute page path the preview returned. The empty string is an entry
   * read from a record written before the path was required; it is not a value
   * this build writes.
   */
  path: string;
  /**
   * The note's own title, trimmed and non-empty. Absent is an entry read from a
   * record written before the title was recorded; it is not a value this build
   * writes.
   */
  title?: string;
}

export interface WorksRecord {
  v: 1;
  works: WorkEntry[];
}

/** The empty list. A missing record and a record with no works read the same. */
export function emptyWorks(): WorksRecord {
  return { v: 1, works: [] };
}

/**
 * Validate a genesis and return it lowercase: exactly `0x` + 64 hex digits.
 * A filename or any other string is refused, never keccaked into an id; the
 * command resolves a note path to its frontmatter genesis before calling this.
 */
export function normaliseGenesis(genesis: string): string {
  const trimmed = genesis.trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new UsageError(
      `not a genesis: ${genesis} — pass a note path whose frontmatter carries genesis, or the 0x id from \`s2s works list --json\``,
    );
  }
  return trimmed.toLowerCase();
}

/** Validate a page path and return it unchanged: a path, not a URL. */
export function normalisePath(path: string): string {
  if (!path.startsWith('/')) {
    throw new UsageError(`a works path must start with '/': ${path}`);
  }
  const bytes = Buffer.byteLength(path, 'utf8');
  if (bytes > WORKS_PATH_MAX_BYTES) {
    throw new UsageError(
      `a works path is at most ${String(WORKS_PATH_MAX_BYTES)} bytes: ${path} is ${String(bytes)}`,
    );
  }
  return path;
}

/** Validate a work's title and return it trimmed: non-empty, at most 256 bytes. */
export function normaliseTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed === '') {
    throw new UsageError('a works title must not be blank');
  }
  const bytes = Buffer.byteLength(trimmed, 'utf8');
  if (bytes > WORKS_TITLE_MAX_BYTES) {
    throw new UsageError(
      `a works title is at most ${String(WORKS_TITLE_MAX_BYTES)} bytes: the title is ${String(bytes)}`,
    );
  }
  return trimmed;
}

function entryFrom(value: unknown, index: number): WorkEntry {
  if (typeof value !== 'object' || value === null) {
    throw new CliError(`works[${String(index)}] is not an object`);
  }
  const row = value as Record<string, unknown>;
  if (typeof row.genesis !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(row.genesis)) {
    throw new CliError(`works[${String(index)}].genesis is not 0x and 64 hex digits`);
  }
  if (typeof row.publication !== 'string' || !isAddress(row.publication)) {
    throw new CliError(`works[${String(index)}].publication is not an address`);
  }
  const entry: WorkEntry = {
    genesis: row.genesis.toLowerCase(),
    publication: getAddress(row.publication),
    path: '',
  };
  if (row.path !== undefined) {
    if (typeof row.path !== 'string') {
      throw new CliError(`works[${String(index)}].path is not a string`);
    }
    if (!row.path.startsWith('/') || Buffer.byteLength(row.path, 'utf8') > WORKS_PATH_MAX_BYTES) {
      throw new CliError(
        `works[${String(index)}].path is not a root-absolute path of at most ${String(WORKS_PATH_MAX_BYTES)} bytes`,
      );
    }
    entry.path = row.path;
  }
  if (row.title !== undefined) {
    if (typeof row.title !== 'string') {
      throw new CliError(`works[${String(index)}].title is not a string`);
    }
    if (row.title.trim() === '') {
      throw new CliError(`works[${String(index)}].title is blank`);
    }
    if (Buffer.byteLength(row.title.trim(), 'utf8') > WORKS_TITLE_MAX_BYTES) {
      throw new CliError(
        `works[${String(index)}].title is longer than ${String(WORKS_TITLE_MAX_BYTES)} bytes`,
      );
    }
    entry.title = row.title;
  }
  return entry;
}

function pairKey(entry: Pick<WorkEntry, 'genesis' | 'publication'>): string {
  return `${entry.genesis}:${entry.publication.toLowerCase()}`;
}

/** Summarise what was found, so a refusal can name it without dumping kilobytes. */
function foundText(raw: string): string {
  const text = raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
  return text.trim() === '' ? 'an empty string' : `\`${text}\``;
}

/**
 * Parse a stored value. `null` is an absent record and reads as the empty list.
 * Anything else that is not exactly this shape is refused rather than repaired:
 * a malformed list may be another build's list, and overwriting it loses the
 * author's only curated record.
 */
export function parseWorks(raw: string | null): WorksRecord {
  if (raw === null) return emptyWorks();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError(
      `the works record is not JSON (found ${foundText(raw)}) — refusing to read or overwrite it`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new CliError(
      `the works record is not an object (found ${foundText(raw)}) — refusing to overwrite it`,
    );
  }
  const record = parsed as Record<string, unknown>;
  if (record.v !== 1) {
    throw new CliError(
      `the works record has an unknown version (found v=${JSON.stringify(record.v)}) — refusing to overwrite it`,
    );
  }
  if (!Array.isArray(record.works)) {
    throw new CliError(
      `the works record has no works array (found ${foundText(raw)}) — refusing to overwrite it`,
    );
  }
  const works = record.works.map((entry, index) => entryFrom(entry, index));
  const seen = new Set<string>();
  for (const entry of works) {
    const key = pairKey(entry);
    if (seen.has(key)) {
      throw new CliError(
        `the works record lists ${entry.genesis} for ${entry.publication} twice — refusing to overwrite it`,
      );
    }
    seen.add(key);
  }
  return { v: 1, works };
}

/**
 * Serialise the record, enforcing the byte cap. The cap is a usage error
 * because the author can fix it (drop an entry or a long path); nothing is
 * written when it throws.
 */
export function serialiseWorks(record: WorksRecord): string {
  // An entry from an older record carries no path or title; write it back
  // without one instead of turning the absence into a value it never had.
  const wire = {
    v: 1 as const,
    works: record.works.map((entry) => ({
      genesis: entry.genesis,
      publication: entry.publication,
      ...(entry.path === '' ? {} : { path: entry.path }),
      ...(entry.title === undefined || entry.title === '' ? {} : { title: entry.title }),
    })),
  };
  const text = JSON.stringify(wire);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > WORKS_MAX_BYTES) {
    throw new UsageError(
      `the works record would be ${String(bytes)} bytes; the records module accepts at most ${String(WORKS_MAX_BYTES)} — remove a work and retry`,
    );
  }
  return text;
}

/**
 * Add or update one work. An existing (genesis, publication) pair keeps its
 * position and takes the new path and title; a new pair is appended.
 */
export function upsertWork(record: WorksRecord, entry: WorkEntry): WorksRecord {
  const key = pairKey(entry);
  const works = record.works.slice();
  const index = works.findIndex((existing) => pairKey(existing) === key);
  if (index === -1) {
    works.push(entry);
  } else {
    works[index] = entry;
  }
  return { v: 1, works };
}

/** Drop every entry for a genesis, or only the pair for a publication. */
export function removeWorks(
  record: WorksRecord,
  genesis: string,
  publication: Address | undefined,
): WorksRecord {
  const filtered = record.works.filter((entry) => {
    if (entry.genesis !== genesis) return true;
    if (publication === undefined) return false;
    return entry.publication.toLowerCase() !== publication.toLowerCase();
  });
  return { v: 1, works: filtered };
}

/** Find the read-back entry for a pair, or throw an error naming what was read. */
export function findWork(record: WorksRecord, genesis: string, publication: Address): WorkEntry {
  const entry = record.works.find(
    (candidate) =>
      candidate.genesis === genesis &&
      candidate.publication.toLowerCase() === publication.toLowerCase(),
  );
  if (entry === undefined) {
    throw new CliError(
      `the read-back works record does not list ${genesis} for ${publication} — the write may not have landed`,
    );
  }
  return entry;
}
