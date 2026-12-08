// ============================================================================
// `s2s publication list` dispatch — resolved as a store command, before
// `buildContext`, and without preparing the gateway.
//
// `cli.ts` runs `main` at import, so the test swaps the publication store and
// the gateway preparation, sets argv, and lets the real dispatch run.
// ============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  events: [] as string[],
  exitCode: undefined as number | undefined,
  usageError: undefined as (new (message: string) => Error) | undefined,
}));

vi.mock('../src/core/support', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/support')>();
  return {
    ...actual,
    prepareGateway: async () => {
      state.events.push('prepare');
    },
  };
});

vi.mock('../src/commands/new', () => {
  const fake = {
    name: 'new',
    summary: 'fake new',
    params: '<name>',
    flags: {},
    validate: () => {
      state.events.push('validate');
      if (!state.usageError) throw new Error('test did not load UsageError');
      throw new state.usageError('fake new rejected');
    },
    run: () => {
      state.events.push('run');
    },
  };
  return { newPublication: fake };
});

vi.mock('../src/commands/publication-store', () => {
  const fake = {
    name: 'list',
    summary: 'fake list',
    flags: {},
    run: (out: { result: (data: unknown, text?: string) => void }) => {
      state.events.push('list');
      out.result({ publications: [] }, 'no publications recorded');
    },
  };
  return {
    publicationStoreCommands: [fake],
    findPublicationStoreCommand: (name: string) => (name === 'list' ? fake : undefined),
  };
});

async function runCli(argv: string[], waitFor: 'run' | 'help' | 'exit' = 'run'): Promise<string> {
  const oldArgv = process.argv;
  const oldExitCode = process.exitCode;
  const written: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation(((
    chunk: string | Uint8Array,
  ): boolean => {
    written.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  process.argv = ['node', 's2s', ...argv];
  vi.resetModules();
  // Load the error class from the same module registry `cli.ts` will use, so
  // its `instanceof CliError` sees the fake command's UsageError.
  state.usageError = (await import('../src/lib/errors')).UsageError;
  try {
    await import('../src/cli');
    if (waitFor === 'help') {
      await vi.waitFor(
        () => {
          expect(written.join('')).toContain('s2s publication');
        },
        { timeout: 5000 },
      );
    } else if (waitFor === 'exit') {
      await vi.waitFor(
        () => {
          expect(process.exitCode).toBe(2);
        },
        { timeout: 5000 },
      );
    } else {
      await vi.waitFor(
        () => {
          expect(state.events.length).toBeGreaterThan(0);
        },
        { timeout: 5000 },
      );
    }
    return written.join('');
  } finally {
    state.exitCode =
      typeof process.exitCode === 'number' ? process.exitCode : undefined;
    process.argv = oldArgv;
    process.exitCode = oldExitCode;
    vi.restoreAllMocks();
  }
}

beforeEach(() => {
  state.events.length = 0;
  state.exitCode = undefined;
  state.usageError = undefined;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('publication store dispatch', () => {
  it('runs `publication list` as a store command, with no gateway', async () => {
    await runCli(['publication', 'list']);
    expect(state.events).toEqual(['list']);
  });

  it('runs validate before prepareGateway and never runs the command', async () => {
    await runCli(['publication', 'new', 'name'], 'exit');
    expect(state.events).toEqual(['validate']);
    expect(state.exitCode).toBe(2);
  });

  it('lists `list` before `new` in `publication --help`', async () => {
    const text = await runCli(['publication', '--help'], 'help');
    expect(text).toContain('s2s publication');
    expect(text).toContain('fake list');
    expect(text.indexOf(' list ')).toBeLessThan(text.indexOf(' new '));
  });
});
