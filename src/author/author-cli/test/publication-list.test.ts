// ============================================================================
// `s2s publication list` — the recorded rows, the empty case and `--name`.
// ============================================================================

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { publicationList } from '../src/commands/publication-list';
import {
  publicationStoreCommands,
  findPublicationStoreCommand,
} from '../src/commands/publication-store';
import { findPublicationCommand } from '../src/commands/index';
import { upsertPublication, type PublicationRecord } from '../src/core/publications';
import { parseArgs } from '../src/lib/args';
import type { CliOut } from '../src/lib/out';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-publication-list-test-'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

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

interface CapturedOut {
  out: CliOut;
  results: unknown[];
  human: string[];
}

function capture(): CapturedOut {
  const results: unknown[] = [];
  const human: string[] = [];
  const out: CliOut = {
    json: true,
    log: () => undefined,
    warn: () => undefined,
    result: (data: unknown, text?: string) => {
      results.push(data);
      human.push(text ?? '');
    },
  };
  return { out, results, human };
}

describe('publication list', () => {
  it('prints the empty store and says so', async () => {
    const sink = capture();
    await publicationList.run(sink.out, parseArgs([]));

    expect(sink.results[0]).toEqual({ action: 'publication.list', publications: [] });
    expect(sink.human[0]).toContain('no publications recorded');
  });

  it('prints every recorded row', async () => {
    upsertPublication(record('blog.soul2soul.eth'));
    upsertPublication(record('notes.soul2soul.eth'));
    const sink = capture();
    await publicationList.run(sink.out, parseArgs([]));

    const rows = (sink.results[0] as { publications: PublicationRecord[] }).publications;
    expect(sink.results[0]).toMatchObject({ action: 'publication.list' });
    expect(rows.map((row) => row.name)).toEqual(['blog.soul2soul.eth', 'notes.soul2soul.eth']);
    expect(sink.human[0]).toContain('blog.soul2soul.eth');
    expect(sink.human[0]).toContain('safe 0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387');
    expect(sink.human[0]).toContain('repo soul2soul/blog branch main');
    expect(sink.human[0]).toContain('owners L2 0x00000000000000000000000000000000000000a5');
    expect(sink.human[0]?.split('\n')).toHaveLength(2);
  });

  it('narrows to one row by --name, with or without the suffix', async () => {
    upsertPublication(record('blog.soul2soul.eth'));
    upsertPublication(record('notes.soul2soul.eth'));

    const sink = capture();
    await publicationList.run(sink.out, parseArgs(['--name', 'Blog']));
    expect(sink.results[0]).toMatchObject({ action: 'publication.list' });
    const rows = (sink.results[0] as { publications: PublicationRecord[] }).publications;
    expect(rows.map((row) => row.name)).toEqual(['blog.soul2soul.eth']);
  });

  it('is a usage error when --name is not recorded', async () => {
    const sink = capture();
    expect(() => publicationList.run(sink.out, parseArgs(['--name', 'ghost']))).toThrow(
      "no recorded publication 'ghost'",
    );
  });
});

describe('publication store registry', () => {
  it('holds list and resolves it by name', () => {
    expect(publicationStoreCommands.map((command) => command.name)).toEqual(['list']);
    for (const command of publicationStoreCommands) {
      expect(findPublicationStoreCommand(command.name)).toBe(command);
      expect(command.flags).toBeTypeOf('object');
    }
    expect(findPublicationStoreCommand('new')).toBeUndefined();
  });

  it('still resolves `new` as a content command', () => {
    expect(findPublicationCommand('new')?.name).toBe('new');
  });
});
