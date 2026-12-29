// ============================================================================
// The publication store — what `s2s publication new` created, and where it lives.
//
//   ~/.config/s2s/publications.json   (XDG_CONFIG_HOME honored), mode 0600
//   { "v": 1,
//     "publications": { "<full ensemble name>": { name, safe, recordsModule,
//       publicationModule, authors, owners: { l1, l2 }, repo, branch,
//       configCid, feed, createdAt } } }
//
// The file carries no secret, but it is written 0600 like the author store: the
// shape, the path and the atomic write are the same so there is one store
// recipe to reason about, not two.
//
// The map is keyed by the FULL ENS name (`blog.soul2soul.eth`), not by a pet
// name: two publications under one author are told apart by the name the chain
// knows. `findPublication` therefore accepts the spelling the user typed —
// exact, any case, with or without the suffix — and returns the stored row.
//
// Reads are tolerant (missing/corrupt/malformed → empty store) because the
// list verb runs on a machine that may have never published anything, and a
// broken file must not brick it. A row this build cannot read is skipped, not
// guessed at: the rest of the store still lists.
// ============================================================================

import { randomUUID } from 'node:crypto';
import { S2S_ENS_SUFFIX } from '@s2s/soul2soul-shared';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { CliError, UsageError } from '../lib/errors';
import { withStoreLock } from './authors';

/** The ENS suffix a publication name carries. */
const ENS_SUFFIX = '.soul2soul.eth';

/** One recorded publication: the Safe, its modules, and where it renders from. */
export interface PublicationRecord {
  /** Full ENS, e.g. `blog.soul2soul.eth`. */
  name: string;
  /** The publication Safe address (L1 == L2). */
  safe: string;
  recordsModule: string;
  publicationModule: string;
  authors: string[];
  owners: { l1: string[]; l2: string[] };
  /** `owner/repo`. */
  repo: string;
  branch: string;
  configCid: string | null;
  feed: string | null;
  /** ISO 8601. */
  createdAt: string;
}

export interface PublicationsStore {
  v: 1;
  publications: Record<string, PublicationRecord>;
}

/**
 * The first usable entry of a note's frontmatter `publications` key: a YAML
 * sequence of strings or a single string. Entries are trimmed and lowercased;
 * blanks and non-strings are skipped. A dot-free entry is a bare subdomain and
 * gains the s2s ENS suffix. An entry under `.soul2soul.eth` is kept only when
 * exactly one non-empty, dot-free, whitespace-free label precedes the suffix:
 * a deeper name would lose everything but its leftmost label in the ENS lookup.
 * A dot-free entry is likewise refused when it contains whitespace. Any other
 * dotted name is refused. This normalisation is CLI policy, not shared policy.
 */
export function frontmatterPublication(value: unknown): string | undefined {
  const entries = Array.isArray(value) ? value : [value];
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed === '') continue;
    const name = trimmed.toLowerCase();
    if (name.endsWith(S2S_ENS_SUFFIX)) {
      const label = name.slice(0, -S2S_ENS_SUFFIX.length);
      if (label !== '' && !label.includes('.') && !/\s/.test(label)) return name;
    } else if (!name.includes('.') && !/\s/.test(name)) {
      return name + S2S_ENS_SUFFIX;
    }
    throw new UsageError(
      `invalid publications entry "${trimmed}": use a bare subdomain or exactly one label under ${S2S_ENS_SUFFIX}`,
    );
  }
  return undefined;
}

/**
 * Where the store lives: `$XDG_CONFIG_HOME/s2s/publications.json`, else
 * `~/.config/s2s/publications.json`. A blank XDG value falls back, like
 * `authorsFilePath`.
 */
export function publicationsFilePath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && xdg.trim().length > 0 ? xdg.trim() : join(home, '.config');
  return join(base, 's2s', 'publications.json');
}

/** A non-empty trimmed string, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * A string that may be empty, or undefined when the field is not a string at
 * all. A stored `branch` is normally the branch `new` resolved (the repo's
 * default, `main`, when the flag was omitted), but a hand-edited row may carry
 * an empty branch, and dropping it on read would lose that publication.
 */
function stringOrEmpty(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined;
}

/** A nullable string: absent/null is null, a string is trimmed, anything else is bad. */
function nullableText(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return undefined;
  return value.trim().length > 0 ? value.trim() : null;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return undefined;
    out.push(entry);
  }
  return out;
}

function parseRecord(value: unknown): PublicationRecord | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = text(record.name);
  const safe = text(record.safe);
  const recordsModule = text(record.recordsModule);
  const publicationModule = text(record.publicationModule);
  const authors = stringArray(record.authors);
  const repo = text(record.repo);
  const branch = stringOrEmpty(record.branch);
  const createdAt = text(record.createdAt);
  const configCid = nullableText(record.configCid);
  const feed = nullableText(record.feed);
  if (
    name === undefined ||
    safe === undefined ||
    recordsModule === undefined ||
    publicationModule === undefined ||
    authors === undefined ||
    repo === undefined ||
    branch === undefined ||
    createdAt === undefined ||
    configCid === undefined ||
    feed === undefined
  ) {
    return undefined;
  }

  const ownersRaw = record.owners;
  if (ownersRaw === null || typeof ownersRaw !== 'object' || Array.isArray(ownersRaw)) {
    return undefined;
  }
  const owners = ownersRaw as Record<string, unknown>;
  const l1 = stringArray(owners.l1);
  const l2 = stringArray(owners.l2);
  if (l1 === undefined || l2 === undefined) return undefined;

  return {
    name,
    safe,
    recordsModule,
    publicationModule,
    authors,
    owners: { l1, l2 },
    repo,
    branch,
    configCid,
    feed,
    createdAt,
  };
}

/** Read the store tolerantly — missing, unparsable or malformed → empty store. */
export function readPublications(path: string = publicationsFilePath()): PublicationsStore {
  const empty: PublicationsStore = { v: 1, publications: {} };
  if (!path) return empty;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return empty;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;

  const raw = parsed as Record<string, unknown>;
  // A store written by a later version is not this build's to reinterpret.
  if ('v' in raw && raw.v !== 1) return empty;

  const publications: Record<string, PublicationRecord> = {};
  const rawPublications = raw.publications;
  if (
    rawPublications !== null &&
    typeof rawPublications === 'object' &&
    !Array.isArray(rawPublications)
  ) {
    for (const [key, value] of Object.entries(rawPublications as Record<string, unknown>)) {
      const record = parseRecord(value);
      // A hand-edited row that cannot be read is skipped; the rest still lists.
      if (record !== undefined) publications[key] = record;
    }
  }
  return { v: 1, publications };
}

/**
 * Write the store atomically (unique tmp + rename) at mode 0600. Returns the
 * path. Same recipe as `writeAuthors`.
 */
export function writePublications(
  store: PublicationsStore,
  path: string = publicationsFilePath(),
): string {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${String(process.pid)}.${randomUUID()}.tmp`;
  const next: PublicationsStore = { v: 1, publications: store.publications };
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // nothing to clean up
    }
    throw err;
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // perms are best-effort (e.g. some filesystems)
  }
  return path;
}

/** The `v` a file on disk carries, when it is readable as a JSON object. */
function documentVersion(path: string): unknown {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return (parsed as Record<string, unknown>).v;
  } catch {
    return undefined;
  }
}

/**
 * Read, replace the row whose name matches case-insensitively (keeping the
 * stored key's spelling), or append it, then write. The insertion order of the
 * other rows is kept.
 *
 * A read-modify-write of the whole file, so it holds the same store lock the
 * author store uses. A file from a later version is refused rather than
 * rewritten as v1: the rows this build cannot read would be dropped.
 */
export function upsertPublication(
  record: PublicationRecord,
  path: string = publicationsFilePath(),
): string {
  return withStoreLock(path, () => upsertPublicationLocked(record, path));
}

function upsertPublicationLocked(record: PublicationRecord, path: string): string {
  const version = documentVersion(path);
  if (version !== undefined && version !== 1) {
    throw new CliError(
      `publications file ${path} is version ${JSON.stringify(version)}; this build reads and writes version 1 — refusing to overwrite it`,
      1,
      'store_version',
    );
  }
  const store = readPublications(path);
  const publications: Record<string, PublicationRecord> = {};
  const needle = record.name.toLowerCase();
  let replaced = false;
  for (const [key, row] of Object.entries(store.publications)) {
    if (!replaced && key.toLowerCase() === needle) {
      publications[key] = record;
      replaced = true;
    } else {
      publications[key] = row;
    }
  }
  if (!replaced) publications[record.name] = record;
  return writePublications({ v: 1, publications }, path);
}

/**
 * Exact name, then any case, then the input with or without the
 * `.soul2soul.eth` suffix — again exact first, then any case.
 */
export function findPublication(
  store: PublicationsStore,
  name: string,
): PublicationRecord | undefined {
  const lookup = (candidate: string): PublicationRecord | undefined => {
    const exact = store.publications[candidate];
    if (exact) return exact;
    const needle = candidate.toLowerCase();
    for (const [key, row] of Object.entries(store.publications)) {
      if (key.toLowerCase() === needle) return row;
    }
    return undefined;
  };

  const direct = lookup(name);
  if (direct) return direct;

  const lower = name.toLowerCase();
  const bare = lower.endsWith(ENS_SUFFIX) ? name.slice(0, -ENS_SUFFIX.length) : name;
  const full = lower.endsWith(ENS_SUFFIX) ? name : `${name}${ENS_SUFFIX}`;
  return lookup(bare) ?? lookup(full);
}
