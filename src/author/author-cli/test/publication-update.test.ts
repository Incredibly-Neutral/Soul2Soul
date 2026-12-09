// ============================================================================
// `s2s publication update` — rebuild the content config and repin its record.
//
// The chain and the builds are supplied through `PublicationUpdateSeams`, so no
// test reaches GitHub, IPFS or a bundler: the Safe and module resolvers, the
// record reads, the two builders and the runner are fakes. The only real I/O is
// the publications store in a temp XDG directory, because name resolution and
// the cached `configCid` read it.
// ============================================================================

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { S2SRecordsModuleV0_1 } from '@s2s/publication-contracts';

import {
  publicationUpdate,
  runPublicationUpdate,
  type PublicationUpdateSeams,
} from '../src/commands/publication-update';
import { parseCommandArgs } from '../src/lib/args';
import { CliError, UsageError } from '../src/lib/errors';
import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import {
  readPublications,
  upsertPublication,
  type PublicationRecord,
} from '../src/core/publications';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SAFE = '0x00000000000000000000000000000000000000aa';
const RECORDS = '0x00000000000000000000000000000000000000b1';
const PUBLICATION_MODULE = '0x00000000000000000000000000000000000000b2';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f2';
const RPC = 'http://127.0.0.1:0/test-rpc';
const BUNDLER = 'https://bundler.example';
const PAYMASTER = 'https://paymaster.example';
const NAME = 'demo.soul2soul.eth';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-publication-update-test-'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function record(name = NAME): PublicationRecord {
  return {
    name,
    safe: SAFE,
    recordsModule: RECORDS,
    publicationModule: PUBLICATION_MODULE,
    authors: [SAFE],
    owners: { l1: [SAFE], l2: [SAFE] },
    repo: 'soul2soul/blog',
    branch: 'main',
    configCid: null,
    feed: null,
    createdAt: '2026-01-02T03:04:05.000Z',
  };
}

interface Sink {
  out: CliOut;
  data: Record<string, unknown>;
  human: string;
  warnings: string[];
}

function capture(): Sink {
  const sink: Sink = {
    out: undefined as unknown as CliOut,
    data: {},
    human: '',
    warnings: [],
  };
  sink.out = {
    json: true,
    log: () => undefined,
    warn: (message: string) => {
      sink.warnings.push(message);
    },
    result: (data: unknown, human?: string) => {
      sink.data = data as Record<string, unknown>;
      sink.human = human ?? '';
    },
  };
  return sink;
}

interface ChainState {
  records: Record<string, unknown>;
  readError?: Error;
}

function context(sink: Sink, state: ChainState): CliContext {
  return {
    config: {
      privateKey: KEY,
      entryPoint: '0.7',
      bundler: { url: BUNDLER },
      paymaster: { url: PAYMASTER },
      gateway: { url: undefined, token: undefined },
      github: { token: 'token' },
    },
    out: sink.out,
    rpcs: { L1: [RPC], L2: [RPC] },
    protocolInfo: { version: '0.1.3', ensRegistry: ENS_REGISTRY },
    ensRegistry: ENS_REGISTRY,
    ipfs: {},
    l1: {},
    l2: {
      readContract: vi.fn((call: { args: [string] }) => {
        if (state.readError) return Promise.reject(state.readError);
        return Promise.resolve(state.records[call.args[0]]);
      }),
    },
  } as unknown as CliContext;
}

interface Harness {
  seams: PublicationUpdateSeams;
  createRunner: ReturnType<typeof vi.fn>;
  genericTx: ReturnType<typeof vi.fn>;
  buildAssets: ReturnType<typeof vi.fn>;
  buildConfig: ReturnType<typeof vi.fn>;
}

function harness(
  state: ChainState,
  options: {
    assets?: { cid: string; commitSha: string };
    configCid?: string;
    onTx?: (key: string, value: string) => void;
  } = {},
): Harness {
  const genericTx = vi.fn((_address, _abi, _method, args: unknown[]) => {
    const [key, value] = args as [string, string];
    options.onTx?.(key, value);
    return Promise.resolve('0xfeed');
  });
  const createRunner = vi.fn(() =>
    Promise.resolve({
      connectToExistingSafe: vi.fn(() => Promise.resolve(SAFE)),
      genericTx,
    }),
  );
  const buildAssets = vi.fn(() =>
    Promise.resolve(options.assets ?? { cid: 'bafyassets', commitSha: 'sha-1' }),
  );
  const buildConfig = vi.fn(() =>
    Promise.resolve({ cid: options.configCid ?? 'bafynew' }),
  );

  return {
    seams: {
      resolveSafe: () => Promise.resolve({ address: SAFE }),
      resolveModules: () =>
        Promise.resolve({ configModule: RECORDS, publicationModule: PUBLICATION_MODULE }),
      buildAssets,
      buildConfig,
      createRunner,
      requestSupport: () => Promise.resolve({ token: 'publication-session' }),
      readNestedOwner: () => Promise.resolve(undefined),
    } as unknown as PublicationUpdateSeams,
    createRunner,
    genericTx,
    buildAssets,
    buildConfig,
  };
}

async function run(argv: string[], ctx: CliContext, seams: PublicationUpdateSeams) {
  const parsed = parseCommandArgs(argv, publicationUpdate.flags);
  await runPublicationUpdate(ctx, parsed, seams);
}

describe('publication update resolution', () => {
  it('resolves the name from --name without the store', async () => {
    const state: ChainState = { records: { config: 'bafyold', repo: 'soul2soul/blog' } };
    const sink = capture();
    const h = harness(state, { configCid: 'bafyold' });

    await run(['--name', NAME], context(sink, state), h.seams);

    expect(sink.data).toMatchObject({ name: NAME, changed: false });
    expect(h.buildAssets).toHaveBeenCalledTimes(1);
  });

  it('refuses zero recorded rows with no --name', async () => {
    const state: ChainState = { records: {} };
    const sink = capture();
    const h = harness(state);

    const failure = await run([], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toContain('no publications recorded');
    expect(h.buildAssets).not.toHaveBeenCalled();
  });

  it('refuses several recorded rows with no --name', async () => {
    upsertPublication(record(NAME));
    upsertPublication(record('other.soul2soul.eth'));
    const state: ChainState = { records: {} };
    const sink = capture();
    const h = harness(state);

    const failure = await run([], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toContain(NAME);
    expect((failure as UsageError).message).toContain('other.soul2soul.eth');
    expect((failure as UsageError).message).toContain('--name');
    expect(h.buildAssets).not.toHaveBeenCalled();
  });

  it('treats an empty stored branch as the repo default', async () => {
    upsertPublication({ ...record(), branch: '' });
    const state: ChainState = { records: { config: 'bafyold' } };
    const sink = capture();
    const h = harness(state, { configCid: 'bafyold' });

    await run([], context(sink, state), h.seams);

    expect(h.buildAssets).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ repo: 'blog', branch: 'main' }),
    );
    expect(sink.data.branch).toBe('main');
  });

  it('lets --repo and --branch override the stored row without changing it', async () => {
    upsertPublication({
      ...record(),
      repo: 'stored-owner/stored-repo',
      branch: 'stored-branch',
    });
    const state: ChainState = { records: { config: 'bafyold' } };
    const sink = capture();
    const h = harness(state, { configCid: 'bafyold' });

    await run(
      ['--name', NAME, '--repo', 'flag-owner/flag-repo', '--branch', 'flag-branch'],
      context(sink, state),
      h.seams,
    );

    expect(h.buildAssets).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: 'flag-owner',
        repo: 'flag-repo',
        branch: 'flag-branch',
      }),
    );
    expect(h.buildConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        owner: 'flag-owner',
        repo: 'flag-repo',
        branch: 'flag-branch',
      }),
    );
    const stored = readPublications().publications[NAME];
    expect(stored?.repo).toBe('stored-owner/stored-repo');
    expect(stored?.branch).toBe('stored-branch');
  });

  it('falls back to the repo record when the stored row has no repo', async () => {
    upsertPublication({ ...record(), repo: '' });
    const state: ChainState = {
      records: { config: 'bafyold', repo: 'onchain-owner/onchain-repo' },
    };
    const sink = capture();
    const h = harness(state, { configCid: 'bafyold' });

    await run(['--name', NAME], context(sink, state), h.seams);

    expect(h.buildAssets).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ owner: 'onchain-owner', repo: 'onchain-repo' }),
    );
    expect(h.buildConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ owner: 'onchain-owner', repo: 'onchain-repo' }),
    );
  });
});

describe('publication update write', () => {
  it('writes setRecord once and reports the hash when the CID changed', async () => {
    upsertPublication(record());
    const state: ChainState = { records: { config: 'bafyold' } };
    const sink = capture();
    const h = harness(state, {
      configCid: 'bafynew',
      onTx: (_key, value) => {
        state.records.config = value;
      },
    });

    await run(['--name', NAME], context(sink, state), h.seams);

    expect(h.createRunner).toHaveBeenCalledTimes(1);
    expect(h.genericTx).toHaveBeenCalledTimes(1);
    expect(h.genericTx).toHaveBeenCalledWith(
      RECORDS,
      JSON.stringify(S2SRecordsModuleV0_1),
      'setRecord',
      ['config', 'bafynew'],
      false,
    );
    expect(sink.data).toEqual({
      action: 'publication.update',
      name: NAME,
      safe: SAFE,
      recordsModule: RECORDS,
      repo: 'soul2soul/blog',
      branch: 'main',
      configCid: 'bafynew',
      previousConfigCid: 'bafyold',
      changed: true,
      txHash: '0xfeed',
    });
    expect(sink.human.split('\n')).toEqual([
      `  publication : ${NAME}`,
      '  repo        : soul2soul/blog',
      '  branch      : main',
      '  config      : bafynew (was bafyold)',
      '  tx          : 0xfeed',
    ]);
  });

  it('hands the current config CID to the builders', async () => {
    upsertPublication(record());
    const state: ChainState = { records: { config: 'bafyold' } };
    const sink = capture();
    const h = harness(state, {
      onTx: (_key, value) => {
        state.records.config = value;
      },
    });

    await run(['--name', NAME], context(sink, state), h.seams);

    expect(h.buildAssets).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ currentConfig: 'bafyold' }),
    );
    expect(h.buildConfig).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ currentConfig: 'bafyold', assetsCid: 'bafyassets', commitSha: 'sha-1' }),
    );
  });

  it('sends no tx when the rebuilt CID is unchanged', async () => {
    upsertPublication(record());
    const state: ChainState = { records: { config: 'bafyold' } };
    const sink = capture();
    const h = harness(state, { configCid: 'bafyold' });

    await run(['--name', NAME], context(sink, state), h.seams);

    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.genericTx).not.toHaveBeenCalled();
    expect(sink.data).toMatchObject({
      configCid: 'bafyold',
      previousConfigCid: 'bafyold',
      changed: false,
    });
    expect(sink.data).not.toHaveProperty('txHash');
    expect(sink.human).toContain('  config      : bafyold (unchanged)');
  });

  it('builds fresh when the publication has no config record', async () => {
    upsertPublication(record());
    const state: ChainState = { records: {} };
    const sink = capture();
    const h = harness(state, {
      onTx: (_key, value) => {
        state.records.config = value;
      },
    });

    await run(['--name', NAME], context(sink, state), h.seams);

    expect(h.buildAssets).toHaveBeenCalledWith(
      expect.anything(),
      expect.not.objectContaining({ currentConfig: expect.anything() }),
    );
    expect(sink.warnings.join('\n')).toContain('building a fresh one');
    expect(sink.data).toMatchObject({ previousConfigCid: null, changed: true });
    expect(sink.human).toContain('  config      : bafynew (was none)');
  });

  it('moves the stored row configCid after the write', async () => {
    upsertPublication(record());
    const state: ChainState = { records: { config: 'bafyold' } };
    const sink = capture();
    const h = harness(state, {
      onTx: (_key, value) => {
        state.records.config = value;
      },
    });

    await run(['--name', NAME], context(sink, state), h.seams);

    expect(readPublications().publications[NAME]?.configCid).toBe('bafynew');
  });

  it('throws config_not_written when the read-back does not show the new CID', async () => {
    upsertPublication(record());
    const state: ChainState = { records: { config: 'bafyold' } };
    const sink = capture();
    const h = harness(state, { configCid: 'bafynew' });

    const failure = await run(['--name', NAME], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('config_not_written');
    expect((failure as CliError).message).toContain('did not land');
    expect(h.genericTx).toHaveBeenCalledTimes(1);
  });

  it('throws config_unreadable when the config record cannot be read', async () => {
    upsertPublication(record());
    const state: ChainState = { records: {}, readError: new Error('rpc down') };
    const sink = capture();
    const h = harness(state);

    const failure = await run(['--name', NAME], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('config_unreadable');
    expect((failure as CliError).message).toContain(RECORDS);
    expect((failure as CliError).message).toContain('rpc down');
    expect(h.buildAssets).not.toHaveBeenCalled();
  });
});
