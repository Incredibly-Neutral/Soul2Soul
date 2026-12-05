import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { COLLECTION_MANIFEST_FILENAME } from '@s2s/soul2soul-shared';

import { requireNotePath, resolvePublication } from '../src/commands/helpers';
import { UsageError } from '../src/lib/errors';
import type { CliContext } from '../src/core/context';
import type { ParsedArgs } from '../src/lib/args';

const ctx = {} as CliContext;
const dirs: string[] = [];

/** Write a note with the given frontmatter and return its path. */
function note(frontmatter: string): string {
  const dir = mkdtempSync(join(tmpdir(), 's2s-resolve-publication-'));
  dirs.push(dir);
  const path = join(dir, 'note.md');
  writeFileSync(path, `---\n${frontmatter}\n---\n\nBody.\n`);
  return path;
}

function args(publication?: string): ParsedArgs {
  return { flags: publication ? { publication } : {}, positionals: [] };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('resolvePublication', () => {
  it('lets the flag win over the tag and the frontmatter key', async () => {
    const path = note('tags:\n  - acme--s2s\npublications:\n  - frontmatter.soul2soul.eth');
    expect(await resolvePublication(ctx, args('flag.eth'), path)).toBe('flag.eth');
  });

  it('falls back to the first --s2s tag before frontmatter publications', async () => {
    const path = note('tags:\n  - acme--s2s\npublications:\n  - frontmatter.soul2soul.eth');
    expect(await resolvePublication(ctx, args(), path)).toBe('acme.soul2soul.eth');
  });

  it('accepts a full ENS entry and lowercases it', async () => {
    const path = note('publications:\n  - Mixed.Soul2Soul.eth');
    expect(await resolvePublication(ctx, args(), path)).toBe('mixed.soul2soul.eth');
  });

  it('appends the s2s suffix to a bare subdomain and lowercases it', async () => {
    const path = note('publications:\n  - Acme');
    expect(await resolvePublication(ctx, args(), path)).toBe('acme.soul2soul.eth');
  });

  it('reads a single-string frontmatter value', async () => {
    const path = note('publications: acme');
    expect(await resolvePublication(ctx, args(), path)).toBe('acme.soul2soul.eth');
  });

  it('skips blanks and non-strings before the first usable entry', async () => {
    const path = note('publications:\n  - ""\n  - 42\n  - "  other  "');
    expect(await resolvePublication(ctx, args(), path)).toBe('other.soul2soul.eth');
  });

  it('treats an empty sequence or null as absent', async () => {
    for (const value of ['[]', 'null']) {
      const path = note(`publications: ${value}`);
      await expect(resolvePublication(ctx, args(), path)).rejects.toThrow(UsageError);
    }
  });

  it('refuses a dotted name outside the s2s suffix, naming it', async () => {
    const path = note('publications:\n  - blog.example.com');
    let caught: unknown;
    try {
      await resolvePublication(ctx, args(), path);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UsageError);
    expect(caught instanceof Error ? caught.message : '').toContain('blog.example.com');
  });

  it('refuses an empty label before the s2s suffix', async () => {
    const path = note('publications:\n  - .soul2soul.eth');
    let caught: unknown;
    try {
      await resolvePublication(ctx, args(), path);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UsageError);
    expect(caught instanceof Error ? caught.message : '').toContain('.soul2soul.eth');
  });

  it('refuses more than one label before the s2s suffix', async () => {
    const path = note('publications:\n  - a.b.soul2soul.eth');
    let caught: unknown;
    try {
      await resolvePublication(ctx, args(), path);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UsageError);
    expect(caught instanceof Error ? caught.message : '').toContain('a.b.soul2soul.eth');
  });

  it('refuses whitespace inside a label', async () => {
    const path = note('publications:\n  - acme .soul2soul.eth');
    let caught: unknown;
    try {
      await resolvePublication(ctx, args(), path);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UsageError);
    expect(caught instanceof Error ? caught.message : '').toContain('acme .soul2soul.eth');
  });

  it('resolves a collection folder through requireNotePath', async () => {
    const folder = mkdtempSync(join(tmpdir(), 's2s-resolve-publication-dir-'));
    dirs.push(folder);
    writeFileSync(
      join(folder, COLLECTION_MANIFEST_FILENAME),
      '---\ntitle: Book\npublications:\n  - Acme\n---\n\n# Book\n',
    );
    const path = requireNotePath({ flags: {}, positionals: [folder] });
    expect(path).toBe(join(folder, COLLECTION_MANIFEST_FILENAME));
    expect(await resolvePublication(ctx, args(), path)).toBe('acme.soul2soul.eth');
  });

  it('names both sources when nothing resolves', async () => {
    const path = note('title: No publication');
    let caught: unknown;
    try {
      await resolvePublication(ctx, args(), path);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UsageError);
    expect(caught instanceof Error ? caught.message : '').toBe(
      'could not determine the publication: pass --publication <ens>, add a `--s2s` publication tag, or set `publications` in the note\'s frontmatter',
    );
  });
});
