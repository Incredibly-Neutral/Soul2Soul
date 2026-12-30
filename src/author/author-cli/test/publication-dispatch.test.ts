// ============================================================================
// `s2s publication list` dispatch — resolved as a store command, before
// `buildContext`, and without preparing the gateway.
//
// `cli.ts` runs `main` at import, so the test swaps the publication store and
// the gateway preparation, sets argv, and lets the real dispatch run. The
// context commands are swapped for fakes that record the args they were handed
// and reject in `validate`, so every alias case stops before `buildContext`.
// ============================================================================

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Call {
  command: string;
  flags: Record<string, string | boolean>;
  positionals: string[];
}

const state = vi.hoisted(() => ({
  events: [] as string[],
  exitCode: undefined as number | undefined,
  usageError: undefined as (new (message: string) => Error) | undefined,
  newArgs: undefined as
    | { flags: Record<string, string | boolean>; positionals: string[] }
    | undefined,
  calls: [] as Call[],
  stderr: [] as string[],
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
    flags: { name: { type: 'string', value: '<ens>', summary: 'target publication' } },
    validate: (args: {
      flags: Record<string, string | boolean>;
      positionals: string[];
    }) => {
      state.newArgs = args;
      state.calls.push({
        command: 'new',
        flags: { ...args.flags },
        positionals: [...args.positionals],
      });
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

vi.mock('../src/commands/publication-update', () => {
  const fake = {
    name: 'update',
    summary: 'fake update',
    params: '<name>',
    flags: { name: { type: 'string', value: '<ens>', summary: 'target publication' } },
    validate: (args: {
      flags: Record<string, string | boolean>;
      positionals: string[];
    }) => {
      state.calls.push({
        command: 'update',
        flags: { ...args.flags },
        positionals: [...args.positionals],
      });
      if (!state.usageError) throw new Error('test did not load UsageError');
      throw new state.usageError('fake update rejected');
    },
    run: () => {
      state.events.push('run');
    },
  };
  return { publicationUpdate: fake };
});

vi.mock('../src/commands/publication-manifest', () => {
  const fake = {
    name: 'manifest',
    summary: 'fake manifest',
    params: '<action>',
    flags: {},
    validate: (args: {
      flags: Record<string, string | boolean>;
      positionals: string[];
    }) => {
      state.calls.push({
        command: 'manifest',
        flags: { ...args.flags },
        positionals: [...args.positionals],
      });
      if (!state.usageError) throw new Error('test did not load UsageError');
      throw new state.usageError('fake manifest rejected');
    },
    run: () => {
      state.events.push('run');
    },
  };
  return { publicationManifest: fake };
});

vi.mock('../src/commands/publication-pending', () => {
  const fake = {
    name: 'pending',
    summary: 'fake pending',
    flags: {},
    validate: (args: {
      flags: Record<string, string | boolean>;
      positionals: string[];
    }) => {
      state.calls.push({
        command: 'pending',
        flags: { ...args.flags },
        positionals: [...args.positionals],
      });
      if (!state.usageError) throw new Error('test did not load UsageError');
      throw new state.usageError('fake pending rejected');
    },
    run: () => {
      state.events.push('run');
    },
  };
  return { publicationPending: fake };
});

vi.mock('../src/commands/publication-accept', () => {
  const fake = {
    name: 'accept',
    summary: 'fake accept',
    params: '<offer>',
    flags: {},
    validate: (args: {
      flags: Record<string, string | boolean>;
      positionals: string[];
    }) => {
      state.calls.push({
        command: 'accept',
        flags: { ...args.flags },
        positionals: [...args.positionals],
      });
      if (!state.usageError) throw new Error('test did not load UsageError');
      throw new state.usageError('fake accept rejected');
    },
    run: () => {
      state.events.push('run');
    },
  };
  return { publicationAccept: fake };
});

vi.mock('../src/commands/publication-lists', () => {
  const fake = (name: string) => ({
    name,
    summary: `fake ${name}`,
    params: '<add|remove> <address>[,<address>...]',
    flags: { name: { type: 'string', value: '<ens>', summary: 'target publication' } },
    validate: (args: {
      flags: Record<string, string | boolean>;
      positionals: string[];
    }) => {
      state.calls.push({
        command: name,
        flags: { ...args.flags },
        positionals: [...args.positionals],
      });
      if (!state.usageError) throw new Error('test did not load UsageError');
      throw new state.usageError(`fake ${name} rejected`);
    },
    run: () => {
      state.events.push('run');
    },
  });
  return {
    publicationAuthorList: fake('authorList'),
    publicationDevList: fake('devList'),
    publicationReviewerList: fake('reviewerList'),
  };
});

vi.mock('../src/commands/drafts-label', () => {
  const fake = {
    name: 'label',
    summary: 'fake label',
    params: '<genesis> <label>',
    flags: {},
    validate: (args: {
      flags: Record<string, string | boolean>;
      positionals: string[];
    }) => {
      state.calls.push({
        command: 'drafts-label',
        flags: { ...args.flags },
        positionals: [...args.positionals],
      });
      if (!state.usageError) throw new Error('test did not load UsageError');
      throw new state.usageError('fake label rejected');
    },
    run: () => {
      state.events.push('run');
    },
  };
  return { draftsLabel: fake };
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
  vi.spyOn(process.stderr, 'write').mockImplementation(((
    chunk: string | Uint8Array,
  ): boolean => {
    state.stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write);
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

/** One dispatch, with only that run's events and recorded calls. */
async function runCase(
  argv: string[],
  waitFor: 'run' | 'help' | 'exit' = 'run',
): Promise<{ text: string; events: string[]; calls: Call[] }> {
  state.events.length = 0;
  state.calls.length = 0;
  const text = await runCli(argv, waitFor);
  return {
    text,
    events: [...state.events],
    calls: state.calls.map((call) => ({
      command: call.command,
      flags: { ...call.flags },
      positionals: [...call.positionals],
    })),
  };
}

beforeEach(() => {
  state.events.length = 0;
  state.exitCode = undefined;
  state.usageError = undefined;
  state.newArgs = undefined;
  state.calls.length = 0;
  state.stderr.length = 0;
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

describe('a positional or flag value that is `pub`', () => {
  it('keeps a publication name `pub` through `publication new`', async () => {
    await runCase(['publication', 'new', 'pub'], 'exit');
    expect(state.newArgs?.positionals).toEqual(['pub']);
  });

  it('keeps a `--name` value `pub` through `publication update`', async () => {
    const run = await runCase(['publication', 'update', '--name', 'pub'], 'exit');
    expect(run.calls).toHaveLength(1);
    expect(run.calls[0]?.command).toBe('update');
    expect(run.calls[0]?.flags.name).toBe('pub');
    expect(run.calls[0]?.positionals).toEqual([]);
  });

  it('keeps the label `pub` through `drafts label`', async () => {
    const run = await runCase(['drafts', 'label', 'pub'], 'exit');
    expect(run.calls).toHaveLength(1);
    expect(run.calls[0]?.command).toBe('drafts-label');
    expect(run.calls[0]?.positionals).toEqual(['pub']);
  });
});

describe('the `pub` group alias', () => {
  it('runs `pub list` as the same store command as `publication list`', async () => {
    await runCli(['pub', 'list']);
    expect(state.events).toEqual(['list']);
  });

  it('shows the publication help for `pub --help`', async () => {
    const text = await runCli(['pub', '--help'], 'help');
    expect(text).toContain('s2s publication');
    expect(text).toContain('fake list');
  });

  it('shows the same help for bare `pub` as for `publication`', async () => {
    const alias = await runCase(['pub'], 'help');
    const full = await runCase(['publication'], 'help');
    expect(alias.text).toBe(full.text);
  });

  it('shows the same help for `pub --help` as for `publication --help`', async () => {
    const alias = await runCase(['pub', '--help'], 'help');
    const full = await runCase(['publication', '--help'], 'help');
    expect(alias.text).toBe(full.text);
  });

  it('reaches `new` with the offsets unchanged', async () => {
    await runCli(['pub', 'new', 'name'], 'exit');
    expect(state.events).toEqual(['validate']);
    expect(state.exitCode).toBe(2);
  });

  it('reaches `manifest get` with the same args as the full name', async () => {
    const alias = await runCase(['pub', 'manifest', 'get'], 'exit');
    const full = await runCase(['publication', 'manifest', 'get'], 'exit');
    expect(alias.calls).toEqual(full.calls);
    expect(alias.calls[0]?.command).toBe('manifest');
    expect(alias.calls[0]?.positionals).toEqual(['get']);
  });

  it('reaches `pending` with the same args as the full name', async () => {
    const alias = await runCase(['pub', 'pending'], 'exit');
    const full = await runCase(['publication', 'pending'], 'exit');
    expect(alias.calls).toEqual(full.calls);
    expect(alias.calls[0]?.command).toBe('pending');
    expect(alias.calls[0]?.positionals).toEqual([]);
  });

  it('reaches `accept` with the same args as the full name', async () => {
    const alias = await runCase(['pub', 'accept'], 'exit');
    const full = await runCase(['publication', 'accept'], 'exit');
    expect(alias.calls).toEqual(full.calls);
    expect(alias.calls[0]?.command).toBe('accept');
    expect(alias.calls[0]?.positionals).toEqual([]);
  });

  it('reaches `authorList add` under the pub alias with the same args as publication', async () => {
    const addr = '0x0000000000000000000000000000000000001111';
    const alias = await runCase(['pub', 'authorList', 'add', addr], 'exit');
    const full = await runCase(['publication', 'authorList', 'add', addr], 'exit');
    expect(alias.calls).toEqual(full.calls);
    expect(alias.calls[0]?.command).toBe('authorList');
    expect(alias.calls[0]?.positionals).toEqual(['add', addr]);
  });

  it('reaches `devList add` under the pub alias with the same args as publication', async () => {
    const addr = '0x0000000000000000000000000000000000002222';
    const alias = await runCase(['pub', 'devList', 'add', addr], 'exit');
    const full = await runCase(['publication', 'devList', 'add', addr], 'exit');
    expect(alias.calls).toEqual(full.calls);
    expect(alias.calls[0]?.command).toBe('devList');
    expect(alias.calls[0]?.positionals).toEqual(['add', addr]);
  });

  it('reaches `reviewerList add` under the pub alias with the same args as publication', async () => {
    const addr = '0x0000000000000000000000000000000000003333';
    const alias = await runCase(['pub', 'reviewerList', 'add', addr], 'exit');
    const full = await runCase(['publication', 'reviewerList', 'add', addr], 'exit');
    expect(alias.calls).toEqual(full.calls);
    expect(alias.calls[0]?.command).toBe('reviewerList');
    expect(alias.calls[0]?.positionals).toEqual(['add', addr]);
  });

  it('does not rewrite a flag value equal to `pub`', async () => {
    await runCli(['pub', 'new', 'name', '--name', 'pub'], 'exit');
    expect(state.events).toEqual(['validate']);
    expect(state.newArgs?.flags.name).toBe('pub');
  });

  it('still errors on an unknown group', async () => {
    await runCli(['pubx', 'list'], 'exit');
    expect(state.exitCode).toBe(2);
    expect(state.events).toEqual([]);
    expect(state.stderr.join('')).toContain("unknown command group 'pubx'");
  });
});
