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
  prepared: number;
  runs: string[];
}

const state = vi.hoisted(
  () =>
    ({
      prepared: 0,
      runs: [] as string[],
    }) as DispatchState,
);

const prepareGateway = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('../src/core/support', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/support')>();
  return { ...actual, prepareGateway };
});

vi.mock('../src/commands/works', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/commands/works')>();
  const fake = (name: string) => ({
    name,
    summary: `fake ${name}`,
    flags: {},
    run: (out: { result: (data: unknown, text?: string) => void }) => {
      state.runs.push(name);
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
    await vi.waitFor(() => {
      expect(state.runs.length).toBeGreaterThan(0);
    });
  } finally {
    process.argv = oldArgv;
    process.exitCode = oldExitCode;
    vi.restoreAllMocks();
  }
}

beforeEach(() => {
  state.prepared = 0;
  state.runs.length = 0;
  prepareGateway.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('works store dispatch', () => {
  it('prepares the gateway before `works list`', async () => {
    state.runs.length = 0;
    await runCli(['works', 'list']);
    expect(prepareGateway).toHaveBeenCalledTimes(1);
    expect(state.runs).toEqual(['list']);
  });

  it('prepares the gateway before `works remove`', async () => {
    state.runs.length = 0;
    await runCli(['works', 'remove', '0xab']);
    expect(prepareGateway).toHaveBeenCalledTimes(1);
    expect(state.runs).toEqual(['remove']);
  });

  it('prepares the gateway before the bare `s2s works` read', async () => {
    state.runs.length = 0;
    await runCli(['works']);
    expect(prepareGateway).toHaveBeenCalledTimes(1);
    expect(state.runs).toEqual(['list']);
  });
});
