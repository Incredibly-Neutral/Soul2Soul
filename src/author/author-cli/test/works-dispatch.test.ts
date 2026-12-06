// ============================================================================
// `s2s works` dispatch — the store branch must prepare the gateway.
//
// `works list`, `works remove` and the bare `s2s works` read run without a
// context build: they need the routed RPC and, for remove, a Safe write. The
// old eager gateway install covered them; this pins that the dispatch still
// calls `prepareGateway` before it hands the command its turn.
//
// `cli.ts` runs `main` at import, so the test swaps the works commands and the
// gateway preparation, sets argv, and lets the real dispatch run.
// ============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface DispatchState {
  events: string[];
}

const state = vi.hoisted(
  () =>
    ({
      events: [] as string[],
    }) as DispatchState,
);

vi.mock('../src/core/support', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/support')>();
  return {
    ...actual,
    prepareGateway: async () => {
      state.events.push('prepare');
    },
  };
});

vi.mock('../src/commands/works', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/commands/works')>();
  const fake = (name: string) => ({
    name,
    summary: `fake ${name}`,
    flags: {},
    run: (out: { result: (data: unknown, text?: string) => void }) => {
      state.events.push(name);
      out.result({ ok: true }, 'ok');
    },
  });
  return { ...actual, worksRead: fake('list'), worksRemove: fake('remove') };
});

async function runCli(argv: string[]): Promise<void> {
  const oldArgv = process.argv;
  const oldExitCode = process.exitCode;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  process.argv = ['node', 's2s', ...argv];
  vi.resetModules();
  try {
    await import('../src/cli');
    await vi.waitFor(
      () => {
        expect(state.events.length).toBeGreaterThan(0);
      },
      { timeout: 5000 },
    );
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

describe('works store dispatch', () => {
  it('prepares the gateway before `works list`', async () => {
    await runCli(['works', 'list']);
    expect(state.events).toEqual(['prepare', 'list']);
  });

  it('prepares the gateway before `works remove`', async () => {
    await runCli(['works', 'remove', '0xab']);
    expect(state.events).toEqual(['prepare', 'remove']);
  });

  it('prepares the gateway before the bare `s2s works` read', async () => {
    await runCli(['works']);
    expect(state.events).toEqual(['prepare', 'list']);
  });
});
