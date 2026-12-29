// ============================================================================
// `s2s tree` dispatch — the store branch prepares the gateway, the group
// resolves both actions, and no action prints the group help.
// ============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface DispatchState {
  events: string[];
}

const state = vi.hoisted(() => ({ events: [] as string[] }) as DispatchState);

vi.mock('../src/core/support', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/support')>();
  return {
    ...actual,
    prepareGateway: async () => {
      state.events.push('prepare');
    },
  };
});

vi.mock('../src/commands/tree', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/commands/tree')>();
  const fake = (name: string) => ({
    name,
    summary: `fake ${name}`,
    flags: {},
    run: (out: { result: (data: unknown, text?: string) => void }) => {
      state.events.push(name);
      out.result({ ok: true }, 'ok');
    },
  });
  return { ...actual, treeShow: fake('show'), treeAdd: fake('add') };
});

async function runCli(argv: string[], options: { waitForEvent?: boolean } = {}): Promise<string> {
  const oldArgv = process.argv;
  const oldExitCode = process.exitCode;
  let stdout = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  process.argv = ['node', 's2s', ...argv];
  vi.resetModules();
  try {
    await import('../src/cli');
    if (options.waitForEvent !== false) {
      await vi.waitFor(
        () => {
          expect(state.events.length).toBeGreaterThan(0);
        },
        { timeout: 5000 },
      );
    } else {
      await vi.waitFor(
        () => {
          expect(stdout.length).toBeGreaterThan(0);
        },
        { timeout: 5000 },
      );
    }
    return stdout;
  } finally {
    process.argv = oldArgv;
    process.exitCode = oldExitCode;
    vi.restoreAllMocks();
  }
}

beforeEach(() => {
  state.events.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('tree group dispatch', () => {
  it('prepares the gateway before `tree show`', async () => {
    await runCli(['tree', 'show']);
    expect(state.events).toEqual(['prepare', 'show']);
  });

  it('prints the group help for bare `tree`', async () => {
    const stdout = await runCli(['tree'], { waitForEvent: false });
    expect(stdout).toContain('s2s tree —');
    expect(stdout).toContain('fake add');
    expect(stdout).toContain('fake show');
  });

  it('rejects an unknown tree action', async () => {
    const oldArgv = process.argv;
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    process.argv = ['node', 's2s', 'tree', 'nope'];
    vi.resetModules();
    try {
      await import('../src/cli');
      await vi.waitFor(
        () => {
          expect(process.exitCode).toBe(2);
        },
        { timeout: 5000 },
      );
    } finally {
      process.argv = oldArgv;
      process.exitCode = undefined;
      vi.restoreAllMocks();
    }
  });
});
