// ============================================================================
// `s2s author` store dispatch — only on-chain store commands prepare the gateway.
//
// `author bio` and `author rename` read and write through the routed RPC, so
// they need the session bearer before they run. `author new` self-manages
// support, and `switch` / `list` / `rm` stay offline.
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

function fake(name: string, needsGateway = false) {
  return {
    name,
    summary: `fake ${name}`,
    flags: {},
    ...(needsGateway ? { needsGateway: true as const } : {}),
    run: (out: { result: (data: unknown, text?: string) => void }) => {
      state.events.push(name);
      out.result({ ok: true }, 'ok');
    },
  };
}

vi.mock('../src/commands/author-bio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/commands/author-bio')>();
  return { ...actual, authorBio: fake('bio', true) };
});

vi.mock('../src/commands/author-rename', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/commands/author-rename')>();
  return { ...actual, authorRename: fake('rename', true) };
});

vi.mock('../src/commands/author-new', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/commands/author-new')>();
  return { ...actual, authorNew: fake('new') };
});

vi.mock('../src/commands/author-list', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/commands/author-list')>();
  return { ...actual, authorList: fake('list') };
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

describe('author store dispatch', () => {
  it('prepares the gateway before `author bio`', async () => {
    await runCli(['author', 'bio']);
    expect(state.events).toEqual(['prepare', 'bio']);
  });

  it('prepares the gateway before `author rename`', async () => {
    await runCli(['author', 'rename', 'new-name']);
    expect(state.events).toEqual(['prepare', 'rename']);
  });

  it('does not prepare the gateway for `author new`', async () => {
    await runCli(['author', 'new', 'zomi']);
    expect(state.events).toEqual(['new']);
  });

  it('does not prepare the gateway for `author list`', async () => {
    await runCli(['author', 'list']);
    expect(state.events).toEqual(['list']);
  });
});
