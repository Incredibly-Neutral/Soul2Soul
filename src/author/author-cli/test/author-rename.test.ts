// ============================================================================
// `s2s author rename` — the author, the store key and the registry name move
// together.
//
// The registry is faked (`AuthorRenameDeps`), including its state machine, so
// what is under test is the command's decisions:
//
//   * an invalid new name is a usage error before any read or write;
//   * renaming to the name already held sends and writes nothing;
//   * a free name on a solely-owned Safe is release-then-register, and the store
//     entry moves; the old name is reported as cooling down;
//   * a taken name costs nothing: no transaction, the old name still held, the
//     author still filed under it;
//   * a Safe holding no name registers only;
//   * a multisig gets one `pending-safe` proposal with release() then
//     register(next), and the store is not renamed;
//   * the removed `author handle` action is gone from the table and the help.
// ============================================================================

import type { Address } from 'viem';
import { encodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';

import {
  authorRename,
  runAuthorRename,
  type AuthorRenameDeps,
} from '../src/commands/author-rename';
import { authorStoreCommands, findAuthorStoreCommand } from '../src/commands/author-store';
import {
  authorRegistryAddress,
  ZERO_ADDRESS,
  type HandleCheck,
  type RegistryEntry,
} from '../src/core/author-registry';
import type { RecordsResolution } from '../src/core/author-records';
import { S2SRegistry } from '@s2s/author-contracts';
import type { AuthorsStore } from '../src/core/authors';
import type { CliConfig } from '../src/core/config';
import { CliError, UsageError } from '../src/lib/errors';
import { parseArgs } from '../src/lib/args';
import type { CliOut } from '../src/lib/out';

const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;
const OTHER = '0x1111111111111111111111111111111111111111' as Address;
const REGISTRY = '0x00000000000000000000000000000000000000c1' as Address;
const OTHER_REGISTRY = '0x00000000000000000000000000000000000000c2' as Address;
const RECORDS = '0x0000000000000000000000000000000000000d06' as Address;
const OTHER_RECORDS = '0x0000000000000000000000000000000000000d07' as Address;
const FACTORY = '0xC70eEA1E873DDa4D260f080e3b1698fBC8BD9f2E' as Address;
const IMPLEMENTATION = '0x0000000000000000000000000000000000000d08' as Address;
const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const RPC = 'http://127.0.0.1:8545';
const OWNER = privateKeyToAccount(PRIVATE_KEY).address;

const BOOLEANS = { booleanFlags: ['check'] } as const;

interface Captured {
  out: CliOut;
  results: Record<string, unknown>[];
  human: string[];
  logs: string[];
  warnings: string[];
}

function capture(): Captured {
  const results: Record<string, unknown>[] = [];
  const human: string[] = [];
  const logs: string[] = [];
  const warnings: string[] = [];
  const out: CliOut = {
    json: false,
    log: (message: string) => logs.push(message),
    warn: (message: string) => warnings.push(message),
    result: (data: unknown, text?: string) => {
      results.push(data as Record<string, unknown>);
      if (text !== undefined) human.push(text);
    },
  };
  return { out, results, human, logs, warnings };
}

function store(name = 'alice'): AuthorsStore {
  return {
    active: name,
    authors: {
      [name]: { privateKey: PRIVATE_KEY, safe: SAFE },
    },
  };
}

function config(registry: Address = REGISTRY): CliConfig {
  return {
    rpc: { l1: [], l2: [RPC] },
    contracts: { authorFactory: FACTORY, registry },
  } as unknown as CliConfig;
}

const ZERO_ENTRY: RegistryEntry = {
  safe: ZERO_ADDRESS,
  handle: '',
  version: 0,
  registeredAt: 0,
  recordsLocation: ZERO_ADDRESS,
};

interface FakeOptions {
  /** The name the Safe holds, or null when it holds none. */
  name?: string | null;
  /** The store the command reads; mutated in place by `rename`. */
  authors?: AuthorsStore;
  checks?: Record<string, HandleCheck>;
  resolution?: RecordsResolution;
  enabled?: Address[];
  code?: Address[];
  registry?: Address;
  /** The Safe's owners; default is a 1-of-1 Safe holding the signing key. */
  owners?: { owners: Address[]; threshold: number };
  revertWrites?: boolean;
}

function fakeDeps(options: FakeOptions = {}) {
  const registry = options.registry ?? REGISTRY;
  const authors = options.authors ?? store();
  const names = new Map<Address, string>();
  const entries = new Map<string, RegistryEntry>();
  const versions = new Map<string, number>();
  if (options.name) {
    names.set(SAFE, options.name);
    entries.set(options.name, {
      safe: SAFE,
      handle: options.name,
      version: 1,
      registeredAt: 1_700_000_000,
      recordsLocation: RECORDS,
    });
    versions.set(options.name, 1);
  }

  const code = new Set(
    (options.code ?? [REGISTRY, OTHER_REGISTRY, RECORDS, OTHER_RECORDS]).map((address) =>
      address.toLowerCase(),
    ),
  );
  const sent: { to: Address; abi: string; method: string; args: unknown[] }[] = [];
  const opened: number[] = [];
  const renames: { from: string; to: string }[] = [];
  const checkCalls: string[] = [];
  const resolveCalls: { safe: Address; rpcUrl: string }[] = [];
  const readHasCodeCalls: Address[] = [];

  const resolution: RecordsResolution = options.resolution ?? {
    factory: FACTORY,
    deployed: true,
    implementation: IMPLEMENTATION,
    address: RECORDS,
    recorded: RECORDS,
  };

  const deps: AuthorRenameDeps = {
    store: () => authors,
    config: () => config(registry),
    readHasCode: ({ address }) => {
      readHasCodeCalls.push(address);
      return Promise.resolve(code.has(address.toLowerCase()));
    },
    check: ({ handle }) => {
      checkCalls.push(handle);
      return Promise.resolve(
        options.checks?.[handle] ??
          (entries.has(handle) ? { available: false, reason: 7 } : { available: true, reason: 0 }),
      );
    },
    nameOf: ({ safe }) => Promise.resolve(names.get(safe) ?? null),
    entry: ({ handle }) => Promise.resolve(entries.get(handle) ?? ZERO_ENTRY),
    versionOf: ({ handle }) => Promise.resolve(versions.get(handle) ?? 0),
    resolve: ({ handle }) => Promise.resolve(entries.get(handle)?.safe ?? null),
    resolveRecords: (opts) => {
      resolveCalls.push(opts);
      return Promise.resolve(resolution);
    },
    readEnabled: () => Promise.resolve(options.enabled ?? [SAFE, RECORDS]),
    readOwners: () => Promise.resolve(options.owners ?? { owners: [OWNER], threshold: 1 }),
    openRunner: () => {
      opened.push(1);
      return Promise.resolve({
        genericTx: (to: Address, abi: string, method: string, args: unknown[]): Promise<string> => {
          sent.push({ to, abi, method, args });
          if (options.revertWrites) return Promise.resolve('0xreverted');

          if (method === 'release') {
            const current = names.get(SAFE);
            if (current !== undefined) {
              entries.delete(current);
              names.delete(SAFE);
            }
          }
          if (method === 'register') {
            const [handle, records] = args as [string, Address];
            const version = (versions.get(handle) ?? 0) + 1;
            versions.set(handle, version);
            entries.set(handle, {
              safe: SAFE,
              handle,
              version,
              registeredAt: 1_700_000_001,
              recordsLocation: records,
            });
            names.set(SAFE, handle);
          }
          return Promise.resolve('0xdeadbeef');
        },
      });
    },
    rename: (from, to) => {
      renames.push({ from, to });
      const next: Record<string, AuthorsStore['authors'][string]> = {};
      for (const [key, value] of Object.entries(authors.authors)) {
        next[key === from ? to : key] = value;
      }
      authors.authors = next;
      if (authors.active === from) authors.active = to;
    },
  };

  return {
    deps,
    authors,
    sent,
    opened,
    renames,
    checkCalls,
    resolveCalls,
    readHasCodeCalls,
    names,
    entries,
    versions,
  };
}

describe('s2s author rename (validation)', () => {
  it('refuses an invalid name before any read or write', async () => {
    const { deps, authors, sent, renames, readHasCodeCalls } = fakeDeps();
    const sink = capture();

    await expect(
      runAuthorRename(sink.out, parseArgs(['Alice'], BOOLEANS), deps),
    ).rejects.toBeInstanceOf(UsageError);
    expect(renames).toHaveLength(0);
    expect(sent).toHaveLength(0);
    // The rule is local: no registry read was made to reach the refusal.
    expect(readHasCodeCalls).toHaveLength(0);
    expect(authors.active).toBe('alice');
    expect(Object.keys(authors.authors)).toEqual(['alice']);
  });

  it('--check asks about a spelling the byte rules would refuse', async () => {
    const { deps, checkCalls, sent } = fakeDeps({
      checks: { AB: { available: false, reason: 1 } },
    });
    const sink = capture();

    await runAuthorRename(sink.out, parseArgs(['AB', '--check'], BOOLEANS), deps);

    expect(checkCalls).toEqual(['AB']);
    expect(sink.results[0]).toMatchObject({ available: false, reason: 1, changed: false });
    expect(sink.human[0]).toContain('reason      : invalid character (1)');
    expect(sent).toHaveLength(0);
  });

  it('refuses more than one name, and a rename with no name', async () => {
    const { deps } = fakeDeps();
    const sink = capture();

    await expect(
      runAuthorRename(sink.out, parseArgs(['bob', 'carol'], BOOLEANS), deps),
    ).rejects.toBeInstanceOf(UsageError);
    await expect(runAuthorRename(sink.out, parseArgs([], BOOLEANS), deps)).rejects.toBeInstanceOf(
      UsageError,
    );
  });

  it('refuses when no author is active', async () => {
    const empty: AuthorsStore = { active: null, authors: {} };
    const { deps } = fakeDeps({ authors: empty });
    const sink = capture();

    await expect(
      runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps),
    ).rejects.toThrow(/no active author/);
  });
});

describe('s2s author rename --check', () => {
  it('reports availability and sends nothing', async () => {
    const { deps, sent, renames } = fakeDeps();
    const sink = capture();

    await runAuthorRename(sink.out, parseArgs(['bob', '--check'], BOOLEANS), deps);

    expect(sink.results[0]).toEqual({
      action: 'author.rename.check',
      safe: SAFE,
      name: 'bob',
      previous: 'alice',
      handle: null,
      version: null,
      records: null,
      available: true,
      reason: 0,
      changed: false,
    });
    expect(sink.human[0]).toContain('available   : yes');
    expect(sink.human[0]).toContain('reason      : free (0)');
    expect(sent).toHaveLength(0);
    expect(renames).toHaveLength(0);
  });

  it('reports a taken name with its registry reason', async () => {
    const { deps } = fakeDeps({ checks: { bob: { available: false, reason: 7 } } });
    const sink = capture();

    await runAuthorRename(sink.out, parseArgs(['bob', '--check'], BOOLEANS), deps);

    expect(sink.results[0]).toMatchObject({ available: false, reason: 7 });
    expect(sink.human[0]).toContain('reason      : registered (7)');
  });
});

describe('s2s author rename (write)', () => {
  it('moves the store row when the registry already holds the new name', async () => {
    const { deps, authors, sent, opened, renames, checkCalls } = fakeDeps({ name: 'bob' });
    const sink = capture();

    await runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps);

    expect(renames).toEqual([{ from: 'alice', to: 'bob' }]);
    expect(authors.active).toBe('bob');
    expect(Object.keys(authors.authors)).toEqual(['bob']);
    expect(sink.results[0]).toMatchObject({
      action: 'author.rename',
      name: 'bob',
      previous: 'alice',
      handle: 'bob',
      version: 1,
      changed: true,
    });
    expect(sink.human[0]).toContain(
      "(the registry already holds 'bob'; renamed the author from 'alice')",
    );
    // Catching the store up is a local move: nothing is sent or checked.
    expect(sent).toHaveLength(0);
    expect(opened).toHaveLength(0);
    expect(checkCalls).toHaveLength(0);
  });

  it('refuses while a rotation is in flight, before anything is sent', async () => {
    const authors = store('alice');
    authors.authors['alice-next'] = {
      privateKey: '0x0000000000000000000000000000000000000000000000000000000000000002',
      safe: SAFE,
      replaces: 'alice',
      proposal: `0x${'11'.repeat(32)}`,
    };
    const { deps, sent, renames } = fakeDeps({ authors });
    const sink = capture();

    await expect(runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps)).rejects.toThrow(
      /a rotation is in flight.*'alice-next' is filed to replace 'alice'.*nothing was renamed/,
    );
    expect(sent).toHaveLength(0);
    expect(renames).toHaveLength(0);
    expect(authors.active).toBe('alice');
    expect(Object.keys(authors.authors)).toEqual(['alice', 'alice-next']);
  });

  it('renames to the name already held without sending or writing', async () => {
    const { deps, authors, sent, opened, renames, checkCalls } = fakeDeps({ name: 'alice' });
    const sink = capture();

    await runAuthorRename(sink.out, parseArgs(['alice'], BOOLEANS), deps);

    expect(sink.results[0]).toMatchObject({
      action: 'author.rename',
      name: 'alice',
      previous: 'alice',
      handle: 'alice',
      changed: false,
    });
    expect(sink.human[0]).toContain("(nothing to do — the author is already 'alice')");
    expect(sent).toHaveLength(0);
    expect(opened).toHaveLength(0);
    expect(renames).toHaveLength(0);
    expect(checkCalls).toHaveLength(0);
    expect(authors.active).toBe('alice');
  });

  it('releases the old name then registers the new one, and moves the store row', async () => {
    const { deps, authors, sent, renames } = fakeDeps({ name: 'alice' });
    const sink = capture();

    await runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps);

    expect(sent.map((call) => call.method)).toEqual(['release', 'register']);
    expect(sent[1]?.args.map(String).map((arg) => arg.toLowerCase())).toEqual([
      'bob',
      RECORDS.toLowerCase(),
    ]);
    expect(renames).toEqual([{ from: 'alice', to: 'bob' }]);
    expect(authors.active).toBe('bob');
    expect(Object.keys(authors.authors)).toEqual(['bob']);
    expect(sink.results[0]).toMatchObject({
      action: 'author.rename',
      safe: SAFE,
      name: 'bob',
      previous: 'alice',
      handle: 'bob',
      version: 1,
      changed: true,
    });
    expect(sink.human[0]).toContain("(renamed 'alice' to 'bob')");
    expect(sink.human[0]).toContain('cooling down for 90 days');
  });

  it('registers only when the Safe holds no name', async () => {
    const { deps, authors, sent, renames } = fakeDeps();
    const sink = capture();

    await runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps);

    expect(sent.map((call) => call.method)).toEqual(['register']);
    expect(renames).toEqual([{ from: 'alice', to: 'bob' }]);
    expect(authors.active).toBe('bob');
    expect(sink.human[0]).toContain("(registered 'bob' and renamed the author)");
    expect(sink.human[0]).not.toContain('cooling down');
  });

  it('refuses a taken name with nothing sent and the old name still held', async () => {
    const { deps, authors, sent, renames, names } = fakeDeps({
      name: 'alice',
      checks: { bob: { available: false, reason: 7 } },
    });
    const sink = capture();

    await expect(
      runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps),
    ).rejects.toThrow(/cannot rename to 'bob'.*already registered.*nothing was sent.*still 'alice'/);
    expect(sent).toHaveLength(0);
    expect(renames).toHaveLength(0);
    expect(names.get(SAFE)).toBe('alice');
    expect(authors.active).toBe('alice');
    expect(Object.keys(authors.authors)).toEqual(['alice']);
  });

  it('refuses a missing records module before releasing the old name', async () => {
    const { deps, authors, sent, renames, names } = fakeDeps({
      name: 'alice',
      resolution: {
        factory: FACTORY,
        deployed: true,
        implementation: IMPLEMENTATION,
        address: null,
        recorded: null,
      },
    });
    const sink = capture();

    await expect(runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps)).rejects.toThrow(
      /has no records module.*author init/,
    );
    expect(sent).toHaveLength(0);
    expect(renames).toHaveLength(0);
    expect(names.get(SAFE)).toBe('alice');
    expect(authors.active).toBe('alice');
  });

  it('proposes release then register on a multisig, and does not rename the store', async () => {
    const { deps, authors, sent, opened, renames } = fakeDeps({
      name: 'alice',
      owners: { owners: [OWNER, OTHER], threshold: 2 },
    });
    const sink = capture();

    await runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps);

    expect(sent).toHaveLength(0);
    expect(opened).toHaveLength(0);
    expect(renames).toHaveLength(0);
    expect(authors.active).toBe('alice');
    expect(sink.results[0]).toMatchObject({
      action: 'author.rename',
      name: 'bob',
      previous: 'alice',
      handle: 'alice',
      changed: false,
      state: 'pending-safe',
    });
    const calls = sink.results[0]?.safeTxs as { to: string; data: string }[];
    expect(calls).toHaveLength(2);
    expect(calls[0]?.data).toBe(
      encodeFunctionData({ abi: S2SRegistry, functionName: 'release', args: [] }),
    );
    expect(calls[1]?.data).toBe(
      encodeFunctionData({
        abi: S2SRegistry,
        functionName: 'register',
        args: ['bob', RECORDS],
      }),
    );
    expect(sink.human[0]).toContain('needs owner signatures (2-of-2)');
    expect(sink.human[0]).toContain('(Safe call 1 of 2)');
    expect(sink.human[0]).toContain('(Safe call 2 of 2)');
    expect(sink.human[0]).toContain("(the author store still files 'alice'");
  });

  it('proposes register only when a multisig Safe holds no name', async () => {
    const { deps, renames } = fakeDeps({ owners: { owners: [OWNER, OTHER], threshold: 2 } });
    const sink = capture();

    await runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps);

    const calls = sink.results[0]?.safeTxs as { to: string; data: string }[];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.data).toBe(
      encodeFunctionData({
        abi: S2SRegistry,
        functionName: 'register',
        args: ['bob', RECORDS],
      }),
    );
    expect(renames).toHaveLength(0);
  });

  it('--records overrides the resolved module when it has code', async () => {
    const { deps, sent, resolveCalls } = fakeDeps();
    const sink = capture();

    await runAuthorRename(
      sink.out,
      parseArgs(['bob', '--records', OTHER_RECORDS], BOOLEANS),
      deps,
    );

    expect(resolveCalls).toHaveLength(0);
    expect(sent[0]?.method).toBe('register');
    expect(sent[0]?.args.map(String).map((arg) => arg.toLowerCase())).toEqual([
      'bob',
      OTHER_RECORDS.toLowerCase(),
    ]);
  });

  it('names a read-back that did not register the new name', async () => {
    const { deps } = fakeDeps({ name: 'alice', revertWrites: true });
    const sink = capture();

    await expect(runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps)).rejects.toBeInstanceOf(
      CliError,
    );
  });
});

describe('s2s author rename (registry)', () => {
  it('says the zero default is not deployed yet', async () => {
    const { deps } = fakeDeps({ name: 'alice', registry: ZERO_ADDRESS });
    const sink = capture();

    await expect(runAuthorRename(sink.out, parseArgs(['bob'], BOOLEANS), deps)).rejects.toThrow(
      /no handle registry is configured yet.*not deployed/,
    );
  });

  it('uses --registry over contracts.registry', async () => {
    const { deps } = fakeDeps({ registry: OTHER_REGISTRY });
    const sink = capture();

    await runAuthorRename(
      sink.out,
      parseArgs(['bob', '--check', '--registry', OTHER_REGISTRY], BOOLEANS),
      deps,
    );

    expect(sink.human[0]?.toLowerCase()).toContain(
      `registry    : ${OTHER_REGISTRY.toLowerCase()}`,
    );
  });
});

describe('the author rename command spec', () => {
  it('declares the check, registry and records flags and one positional', () => {
    expect(authorRename.name).toBe('rename');
    expect(authorRename.params).toBe('<new>');
    expect(Object.keys(authorRename.flags).sort()).toEqual(['check', 'records', 'registry']);
  });

  it('replaces `author handle` in the store command table', () => {
    expect(authorStoreCommands.map((command) => command.name)).toEqual([
      'new',
      'switch',
      'list',
      'rm',
      'bio',
      'rename',
    ]);
    expect(findAuthorStoreCommand('handle')).toBeUndefined();
    expect(findAuthorStoreCommand('rename')).toBe(authorRename);
  });
});

describe('authorRegistryAddress', () => {
  it('prefers the flag, then contracts.registry, then the env var', () => {
    const previous = process.env.S2S_REGISTRY_ADDRESS;
    process.env.S2S_REGISTRY_ADDRESS = OTHER_REGISTRY;
    try {
      expect(authorRegistryAddress({ contracts: { registry: REGISTRY } }, OTHER)).toBe(OTHER);
      expect(authorRegistryAddress({ contracts: { registry: REGISTRY } }).toLowerCase()).toBe(
        REGISTRY.toLowerCase(),
      );
      expect(authorRegistryAddress({}).toLowerCase()).toBe(OTHER_REGISTRY.toLowerCase());
    } finally {
      if (previous === undefined) delete process.env.S2S_REGISTRY_ADDRESS;
      else process.env.S2S_REGISTRY_ADDRESS = previous;
    }
  });
});
