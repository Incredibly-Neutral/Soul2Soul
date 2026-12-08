// ============================================================================
// The publication store — paths, tolerant reads, atomic writes, lookup.
// ============================================================================

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  findPublication,
  publicationsFilePath,
  readPublications,
  upsertPublication,
  writePublications,
  type PublicationRecord,
  type PublicationsStore,
} from '../src/core/publications';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-publications-test-'));
  // The store path resolves through XDG_CONFIG_HOME, so pointing that at the
  // temp dir keeps every test away from the real ~/.config/s2s.
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function localPath(name: string): string {
  return join(dir, `${name}.json`);
}

function storePath(): string {
  return join(dir, 'xdg', 's2s', 'publications.json');
}

function record(name = 'blog.soul2soul.eth', overrides: Partial<PublicationRecord> = {}) {
  return {
    name,
    safe: '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387',
    recordsModule: '0x00000000000000000000000000000000000000a1',
    publicationModule: '0x00000000000000000000000000000000000000a2',
    authors: ['0x00000000000000000000000000000000000000a3'],
    owners: {
      l1: ['0x00000000000000000000000000000000000000a4'],
      l2: ['0x00000000000000000000000000000000000000a5'],
    },
    repo: 'soul2soul/blog',
    branch: 'main',
    configCid: null,
    feed: null,
    createdAt: '2026-01-02T03:04:05.000Z',
    ...overrides,
  } satisfies PublicationRecord;
}

function store(publications: PublicationsStore['publications']): PublicationsStore {
  return { v: 1, publications };
}

describe('publications.json location', () => {
  it('honours XDG_CONFIG_HOME and falls back to ~/.config when blank', () => {
    expect(publicationsFilePath({ XDG_CONFIG_HOME: '/tmp/xdg' }, '/home/user')).toBe(
      '/tmp/xdg/s2s/publications.json',
    );
    expect(publicationsFilePath({ XDG_CONFIG_HOME: '   ' }, '/home/user')).toBe(
      '/home/user/.config/s2s/publications.json',
    );
    expect(publicationsFilePath({}, '/home/user')).toBe(
      '/home/user/.config/s2s/publications.json',
    );
  });

  it('resolves through the environment by default', () => {
    expect(publicationsFilePath()).toBe(join(dir, 'xdg', 's2s', 'publications.json'));
  });
});

describe('publication store file', () => {
  it('round-trips through the file at mode 0600', () => {
    const path = localPath('round-trip');
    writePublications(store({ 'blog.soul2soul.eth': record() }), path);

    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    // a trailing newline keeps the file diff-friendly
    expect(readFileSync(path, 'utf8').endsWith('\n')).toBe(true);
    expect(readPublications(path)).toEqual(store({ 'blog.soul2soul.eth': record() }));
  });

  it('keeps a row whose branch is the empty string', () => {
    const path = localPath('no-branch');
    const row = record('blog.soul2soul.eth', { branch: '' });
    writePublications(store({ 'blog.soul2soul.eth': row }), path);

    expect(readPublications(path)).toEqual(store({ 'blog.soul2soul.eth': row }));
  });

  it('tolerates a missing, corrupt or malformed file', () => {
    expect(readPublications(localPath('absent'))).toEqual(store({}));

    const corrupt = localPath('corrupt');
    writeFileSync(corrupt, '{ not json');
    expect(readPublications(corrupt)).toEqual(store({}));

    const array = localPath('array');
    writeFileSync(array, '[]');
    expect(readPublications(array)).toEqual(store({}));

    const wrongVersion = localPath('wrong-version');
    writeFileSync(wrongVersion, JSON.stringify({ v: 2, publications: {} }));
    expect(readPublications(wrongVersion)).toEqual(store({}));

    // A row this build cannot read is skipped; a readable neighbour survives.
    const malformed = localPath('malformed');
    writeFileSync(
      malformed,
      JSON.stringify({
        v: 1,
        publications: {
          good: record('good.soul2soul.eth'),
          'no-safe': { ...record('no-safe.soul2soul.eth'), safe: 42 },
          'bad-owners': { ...record('bad-owners.soul2soul.eth'), owners: { l1: 'x' } },
        },
      }),
    );
    expect(readPublications(malformed)).toEqual(
      store({ good: record('good.soul2soul.eth') }),
    );
  });
});

describe('upsertPublication', () => {
  it('adds a row, then replaces it by name and keeps the others in order', () => {
    const path = storePath();
    const first = record('a.soul2soul.eth');
    const second = record('b.soul2soul.eth');

    expect(upsertPublication(first, path)).toBe(path);
    upsertPublication(second, path);
    expect(Object.keys(readPublications(path).publications)).toEqual([
      'a.soul2soul.eth',
      'b.soul2soul.eth',
    ]);

    const updated = record('a.soul2soul.eth', { branch: 'next', configCid: 'bafyone' });
    upsertPublication(updated, path);
    const read = readPublications(path);
    expect(Object.keys(read.publications)).toEqual(['a.soul2soul.eth', 'b.soul2soul.eth']);
    expect(read.publications['a.soul2soul.eth']).toEqual(updated);
    expect(read.publications['b.soul2soul.eth']).toEqual(second);
  });

  it('replaces a case-variant row without adding a second key', () => {
    const path = storePath();
    upsertPublication(record('Blog.soul2soul.eth'), path);

    const updated = record('blog.soul2soul.eth', { branch: 'next' });
    upsertPublication(updated, path);

    const read = readPublications(path);
    expect(Object.keys(read.publications)).toEqual(['Blog.soul2soul.eth']);
    expect(read.publications['Blog.soul2soul.eth']).toEqual(updated);
  });

  it('refuses to rewrite a file from a later version', () => {
    const path = localPath('v2');
    const original = JSON.stringify({ v: 2, publications: { future: { shape: 'unknown' } } });
    writeFileSync(path, original);

    expect(() => upsertPublication(record('blog.soul2soul.eth'), path)).toThrow(
      /is version 2; this build reads and writes version 1/,
    );
    // The refusal leaves the newer file byte-identical.
    expect(readFileSync(path, 'utf8')).toBe(original);
  });
});

describe('findPublication', () => {
  const data = store({
    'blog.soul2soul.eth': record('blog.soul2soul.eth'),
    'notes.soul2soul.eth': record('notes.soul2soul.eth'),
  });

  it('finds an exact name', () => {
    expect(findPublication(data, 'blog.soul2soul.eth')?.name).toBe('blog.soul2soul.eth');
  });

  it('finds a name in any case', () => {
    expect(findPublication(data, 'BLOG.SOUL2SOUL.ETH')?.name).toBe('blog.soul2soul.eth');
  });

  it('tolerates the suffix being present or absent', () => {
    expect(findPublication(data, 'blog')?.name).toBe('blog.soul2soul.eth');
    expect(findPublication(data, 'Blog')?.name).toBe('blog.soul2soul.eth');
    expect(findPublication(data, 'notes')?.name).toBe('notes.soul2soul.eth');
    expect(findPublication(data, 'missing')).toBeUndefined();
    expect(findPublication(store({}), 'blog')).toBeUndefined();
  });
});
