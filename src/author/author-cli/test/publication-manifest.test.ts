// ============================================================================
// `s2s publication manifest` — the pin a publication renders, and the write
// that moves it.
//
// The chain work is supplied through `PublicationManifestSeams`, so no test
// builds a bundler client or reaches a network: the Safe and module resolvers,
// the manifest read and the runner are fakes. The only real I/O is the
// publications store in a temp XDG directory, because name resolution reads it.
// ============================================================================

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MANIFEST_VERSION_KEY } from '@s2s/soul2soul-shared';
import { S2SRecordsModuleV0_1 } from '@s2s/publication-contracts';

import {
  publicationManifest,
  runPublicationManifest,
  type PublicationManifestSeams,
} from '../src/commands/publication-manifest';
import { parseCommandArgs } from '../src/lib/args';
import { CliError, UsageError } from '../src/lib/errors';
import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import { upsertPublication, type PublicationRecord } from '../src/core/publications';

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
  dir = mkdtempSync(join(tmpdir(), 's2s-publication-manifest-test-'));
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
}

function capture(): Sink {
  const sink: Sink = {
    out: undefined as unknown as CliOut,
    data: {},
    human: '',
  };
  sink.out = {
    json: true,
    log: () => undefined,
    warn: () => undefined,
    result: (data: unknown, human?: string) => {
      sink.data = data as Record<string, unknown>;
      sink.human = human ?? '';
    },
  };
  return sink;
}

interface ChainState {
  pin: unknown;
}

function context(
  sink: Sink,
  state: ChainState,
  options: {
    manifestVersion?: string;
    bundlerUrl?: string | undefined;
    paymasterUrl?: string | undefined;
    gatewayUrl?: string | undefined;
    gatewayToken?: string | undefined;
  } = {},
): CliContext {
  return {
    config: {
      privateKey: KEY,
      entryPoint: '0.7',
      bundler: { url: 'bundlerUrl' in options ? options.bundlerUrl : BUNDLER },
      paymaster: { url: 'paymasterUrl' in options ? options.paymasterUrl : PAYMASTER },
      gateway: {
        url: options.gatewayUrl,
        token:
          'gatewayToken' in options
            ? options.gatewayToken
            : options.gatewayUrl === undefined
              ? undefined
              : 'author-session',
      },
    },
    out: sink.out,
    rpcs: { L1: [RPC], L2: [RPC] },
    protocolInfo: { version: '0.1.3', ensRegistry: ENS_REGISTRY },
    ensRegistry: ENS_REGISTRY,
    l1: {},
    l2: {
      readContract: vi.fn(() => Promise.resolve(state.pin)),
    },
    ...(options.manifestVersion === undefined ? {} : { manifestVersion: options.manifestVersion }),
  } as unknown as CliContext;
}

interface Harness {
  seams: PublicationManifestSeams;
  resolveSafe: ReturnType<typeof vi.fn>;
  getManifest: ReturnType<typeof vi.fn>;
  createRunner: ReturnType<typeof vi.fn>;
  genericTx: ReturnType<typeof vi.fn>;
  connectToExistingSafe: ReturnType<typeof vi.fn>;
  requestSupport: ReturnType<typeof vi.fn>;
}

function harness(
  state: ChainState,
  options: {
    getManifest?: (_l1: unknown, _l2: unknown, version?: string) => Promise<unknown>;
    onTx?: (version: string) => void;
    requestSupport?: (input: { safe: string }) => Promise<{ token: string }>;
  } = {},
): Harness {
  const genericTx = vi.fn((_address, _abi, _method, args: unknown[]) => {
    options.onTx?.(String(args[1]));
    return Promise.resolve('0xfeed');
  });
  const connectToExistingSafe = vi.fn(() => Promise.resolve(SAFE));
  const resolveSafe = vi.fn(() => Promise.resolve({ address: SAFE }));
  const getManifest = vi.fn(
    options.getManifest ?? (() => Promise.resolve({ version: 'd.0.24' })),
  );
  const createRunner = vi.fn(() =>
    Promise.resolve({
      connectToExistingSafe,
      genericTx,
    }),
  );
  const requestSupport = vi.fn(
    options.requestSupport ?? (() => Promise.resolve({ token: 'publication-session' })),
  );

  return {
    seams: {
      resolveSafe,
      resolveModules: () =>
        Promise.resolve({ configModule: RECORDS, publicationModule: PUBLICATION_MODULE }),
      getManifest,
      createRunner,
      requestSupport,
      readNestedOwner: () => Promise.resolve(undefined),
    } as unknown as PublicationManifestSeams,
    resolveSafe,
    getManifest,
    createRunner,
    genericTx,
    connectToExistingSafe,
    requestSupport,
  };
}

async function run(argv: string[], ctx: CliContext, seams: PublicationManifestSeams) {
  const parsed = parseCommandArgs(argv, publicationManifest.flags);
  await runPublicationManifest(ctx, parsed, seams);
}

describe('publication manifest get', () => {
  it('prints the pin and says the manifest module carries it', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: 'd.0.24' };
    const sink = capture();
    const h = harness(state);

    await run(['get', '--name', NAME], context(sink, state), h.seams);

    expect(sink.data).toEqual({
      action: 'publication.manifest',
      name: NAME,
      safe: SAFE,
      recordsModule: RECORDS,
      version: 'd.0.24',
      document: 'd.0.24',
      readable: true,
    });
    expect(h.getManifest).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'd.0.24');
    expect(sink.human.split('\n')).toEqual([
      '  publication : demo.soul2soul.eth',
      `  safe        : ${SAFE}`,
      `  records     : ${RECORDS}`,
      '  manifest    : d.0.24',
      '  document    : d.0.24 — readable',
    ]);
    expect(h.createRunner).not.toHaveBeenCalled();
  });

  it('prints no pin and the live document when the record is empty', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '' };
    const sink = capture();
    const h = harness(state);

    await run(['get', '--name', NAME], context(sink, state), h.seams);

    expect(sink.data).toMatchObject({
      version: null,
      document: '0.1.3',
      readable: true,
    });
    expect(h.getManifest).not.toHaveBeenCalled();
    expect(sink.human).toContain('  manifest    : (none — runs the live document)');
    expect(sink.human).toContain('  document    : 0.1.3 — live document');
  });

  it('tolerates a pin wrapped in an array', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: ['d.0.24'] };
    const sink = capture();
    const h = harness(state);

    await run(['get', '--name', NAME], context(sink, state), h.seams);

    expect(sink.data.version).toBe('d.0.24');
  });

  it('treats a null getRecord answer as no pin', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: null };
    const sink = capture();
    const h = harness(state);

    await run(['get', '--name', NAME], context(sink, state), h.seams);

    expect(sink.data).toMatchObject({ version: null, document: '0.1.3', readable: true });
    expect(h.getManifest).not.toHaveBeenCalled();
    expect(sink.human).toContain('  document    : 0.1.3 — live document');
  });

  it('reports a pin the manifest module does not carry as unreadable', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: 'd.0.77' };
    const sink = capture();
    const h = harness(state, {
      getManifest: () => Promise.reject(new Error('VersionNotFound(string version) (d.0.77)')),
    });

    await run(['get', '--name', NAME], context(sink, state), h.seams);

    expect(sink.data).toMatchObject({ version: 'd.0.77', document: 'd.0.77', readable: false });
    expect(h.getManifest).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'd.0.77');
    expect(sink.human).toContain(
      '  document    : d.0.77 — not carried by the manifest module',
    );
  });

  it('reads the live document under -v when the publication pins nothing', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '' };
    const sink = capture();
    const h = harness(state, {
      getManifest: (_l1, _l2, version) =>
        Promise.resolve(version === undefined ? { version: '0.1.4' } : { version }),
    });

    await run(
      ['get', '--name', NAME],
      context(sink, state, { manifestVersion: 'd.0.99' }),
      h.seams,
    );

    expect(sink.data).toMatchObject({ version: null, document: '0.1.4', readable: true });
    // No version argument: the live read, not the forced snapshot.
    expect(h.getManifest).toHaveBeenCalledWith(expect.anything(), expect.anything());
    expect(h.getManifest).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 'd.0.99');
    expect(sink.human).toContain('  document    : 0.1.4 — live document');
  });
});

describe('publication manifest set', () => {
  it('refuses a version the manifest module does not carry, before any runner', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '0.1.3' };
    const sink = capture();
    const h = harness(state, {
      getManifest: () =>
        Promise.reject(new Error('VersionNotFound(string version) (d.0.99)')),
    });

    const failure = await run(['set', 'd.0.99', '--name', NAME], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('manifest_version_unknown');
    expect((failure as CliError).message).toContain("'d.0.99'");
    expect((failure as CliError).message).toContain('VersionNotFound');
    expect((failure as CliError).message).toContain('--force');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.genericTx).not.toHaveBeenCalled();
  });

  it('pins with --force when the version is unknown, and reports the tx', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '0.1.3' };
    const sink = capture();
    const h = harness(state, {
      getManifest: () => Promise.reject(new Error('VersionNotFound(string version) (d.0.99)')),
      onTx: (version) => {
        state.pin = version;
      },
    });

    await run(['set', 'd.0.99', '--force', '--name', NAME], context(sink, state), h.seams);

    expect(h.createRunner).toHaveBeenCalledTimes(1);
    expect(h.connectToExistingSafe).toHaveBeenCalledWith(SAFE);
    expect(h.genericTx).toHaveBeenCalledWith(
      RECORDS,
      JSON.stringify(S2SRecordsModuleV0_1),
      'setRecord',
      [MANIFEST_VERSION_KEY, 'd.0.99'],
      false,
    );
    expect(sink.data).toMatchObject({
      action: 'publication.manifest',
      name: NAME,
      safe: SAFE,
      recordsModule: RECORDS,
      version: 'd.0.99',
      readable: false,
      changed: true,
      txHash: '0xfeed',
    });
    expect(sink.human).toContain('  manifest    : d.0.99 (was 0.1.3)');
    expect(sink.human).toContain('  tx          : 0xfeed');
  });

  it('sends nothing when the pin already names the version', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: 'd.0.24' };
    const sink = capture();
    const h = harness(state);

    await run(['set', 'd.0.24', '--name', NAME], context(sink, state), h.seams);

    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.genericTx).not.toHaveBeenCalled();
    expect(sink.data).toMatchObject({ version: 'd.0.24', changed: false });
    expect(sink.human).toContain('  manifest    : d.0.24 (unchanged)');
    expect(sink.human).not.toContain('  tx          :');
  });

  it('fails when the read-back shows the write did not land', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '0.1.3' };
    const sink = capture();
    const h = harness(state);

    const failure = await run(['set', 'd.0.24', '--name', NAME], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('manifest_version_not_written');
    expect((failure as CliError).message).toContain('did not land');
    expect(h.genericTx).toHaveBeenCalledTimes(1);
  });

  it('refuses an empty version before any chain read', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '0.1.3' };
    const sink = capture();
    const h = harness(state);

    const failure = await run(['set', ' ', '--name', NAME], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    expect(h.getManifest).not.toHaveBeenCalled();
    expect(h.createRunner).not.toHaveBeenCalled();
  });

  it('mints a session for the publication Safe when the gateway routes the run', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '0.1.3' };
    const sink = capture();
    const h = harness(state, {
      onTx: (version) => {
        state.pin = version;
      },
      requestSupport: (input) =>
        Promise.resolve({ token: `session-for-${input.safe.toLowerCase()}` }),
    });

    await run(
      ['set', 'd.0.24', '--name', NAME],
      context(sink, state, {
        bundlerUrl: undefined,
        paymasterUrl: undefined,
        gatewayUrl: 'https://gateway.example/',
      }),
      h.seams,
    );

    // The signup names the publication Safe on Base, not the author Safe.
    expect(h.requestSupport).toHaveBeenCalledWith({
      privateKey: KEY,
      safe: SAFE,
      origin: 'https://gateway.example',
      chainId: 8453,
    });
    const runnerOptions = h.createRunner.mock.calls[0]?.[0] as {
      bundlerUrl: string;
      paymasterUrl: string | undefined;
      authToken?: string;
    };
    expect(runnerOptions.bundlerUrl).toBe('https://gateway.example/pimlico/rpc/8453');
    expect(runnerOptions.paymasterUrl).toBe('https://gateway.example/pimlico/rpc/8453');
    expect(runnerOptions.authToken).toBe(`session-for-${SAFE}`);
    expect(h.connectToExistingSafe).toHaveBeenCalledWith(SAFE);
    expect(sink.data).toMatchObject({ changed: true, version: 'd.0.24' });
  });

  it('mints a session when only one role routes, and leaves the explicit role alone', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '0.1.3' };
    const sink = capture();
    const h = harness(state, {
      onTx: (version) => {
        state.pin = version;
      },
      requestSupport: (input) =>
        Promise.resolve({ token: `session-for-${input.safe.toLowerCase()}` }),
    });

    await run(
      ['set', 'd.0.24', '--name', NAME],
      context(sink, state, {
        bundlerUrl: undefined,
        paymasterUrl: PAYMASTER,
        gatewayUrl: 'https://gateway.example/',
      }),
      h.seams,
    );

    // The routed bundler names the publication Safe; the explicit paymaster
    // URL stays the user's own account and is passed through unchanged.
    expect(h.requestSupport).toHaveBeenCalledWith({
      privateKey: KEY,
      safe: SAFE,
      origin: 'https://gateway.example',
      chainId: 8453,
    });
    const runnerOptions = h.createRunner.mock.calls[0]?.[0] as {
      bundlerUrl: string;
      paymasterUrl: string | undefined;
      authToken?: string;
    };
    expect(runnerOptions.bundlerUrl).toBe('https://gateway.example/pimlico/rpc/8453');
    expect(runnerOptions.paymasterUrl).toBe(PAYMASTER);
    expect(runnerOptions.authToken).toBe(`session-for-${SAFE}`);
  });

  it('keeps an explicit paymaster when the bundler routes and no session is stored', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '0.1.3' };
    const sink = capture();
    const h = harness(state, {
      onTx: (version) => {
        state.pin = version;
      },
      requestSupport: (input) =>
        Promise.resolve({ token: `session-for-${input.safe.toLowerCase()}` }),
    });

    // No stored author session: the bundler has no fallback except the
    // configured gateway, and the explicit paymaster must not be overwritten.
    await run(
      ['set', 'd.0.24', '--name', NAME],
      context(sink, state, {
        bundlerUrl: undefined,
        paymasterUrl: PAYMASTER,
        gatewayUrl: 'https://gateway.example/',
        gatewayToken: undefined,
      }),
      h.seams,
    );

    expect(h.requestSupport).toHaveBeenCalledWith({
      privateKey: KEY,
      safe: SAFE,
      origin: 'https://gateway.example',
      chainId: 8453,
    });
    const runnerOptions = h.createRunner.mock.calls[0]?.[0] as {
      bundlerUrl: string;
      paymasterUrl: string | undefined;
      authToken?: string;
    };
    expect(runnerOptions.bundlerUrl).toBe('https://gateway.example/pimlico/rpc/8453');
    expect(runnerOptions.paymasterUrl).toBe(PAYMASTER);
    expect(runnerOptions.authToken).toBe(`session-for-${SAFE}`);
  });

  it('routes a gateway-only machine with no stored session and mints for the publication Safe', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '0.1.3' };
    const sink = capture();
    const h = harness(state, {
      onTx: (version) => {
        state.pin = version;
      },
      requestSupport: (input) =>
        Promise.resolve({ token: `session-for-${input.safe.toLowerCase()}` }),
    });

    await run(
      ['set', 'd.0.24', '--name', NAME],
      context(sink, state, {
        bundlerUrl: undefined,
        paymasterUrl: undefined,
        gatewayUrl: 'https://gateway.example/',
        gatewayToken: undefined,
      }),
      h.seams,
    );

    expect(h.requestSupport).toHaveBeenCalledWith({
      privateKey: KEY,
      safe: SAFE,
      origin: 'https://gateway.example',
      chainId: 8453,
    });
    const runnerOptions = h.createRunner.mock.calls[0]?.[0] as {
      bundlerUrl: string;
      paymasterUrl: string | undefined;
      authToken?: string;
    };
    expect(runnerOptions.bundlerUrl).toBe('https://gateway.example/pimlico/rpc/8453');
    expect(runnerOptions.paymasterUrl).toBe('https://gateway.example/pimlico/rpc/8453');
    expect(runnerOptions.authToken).toBe(`session-for-${SAFE}`);
  });

  it('keeps explicit endpoints and mints no session', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '0.1.3' };
    const sink = capture();
    const h = harness(state, {
      onTx: (version) => {
        state.pin = version;
      },
    });

    await run(
      ['set', 'd.0.24', '--name', NAME],
      context(sink, state, { gatewayUrl: 'https://gateway.example' }),
      h.seams,
    );

    expect(h.requestSupport).not.toHaveBeenCalled();
    const runnerOptions = h.createRunner.mock.calls[0]?.[0] as {
      bundlerUrl: string;
      paymasterUrl: string | undefined;
      authToken?: string;
    };
    expect(runnerOptions.bundlerUrl).toBe(BUNDLER);
    expect(runnerOptions.paymasterUrl).toBe(PAYMASTER);
    expect(runnerOptions.authToken).toBeUndefined();
  });

  it('is fatal before any userOp when the routed signup is refused', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: '0.1.3' };
    const sink = capture();
    const h = harness(state, {
      requestSupport: () => Promise.reject(new Error('sender mismatch')),
    });

    const failure = await run(
      ['set', 'd.0.24', '--name', NAME],
      context(sink, state, {
        bundlerUrl: undefined,
        paymasterUrl: undefined,
        gatewayUrl: 'https://gateway.example',
      }),
      h.seams,
    )
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).code).toBe('gateway_signup_failed');
    expect((failure as CliError).message).toContain(SAFE);
    expect((failure as CliError).message).toContain('8453');
    expect((failure as CliError).message).toContain('sender mismatch');
    expect(h.createRunner).not.toHaveBeenCalled();
    expect(h.genericTx).not.toHaveBeenCalled();
  });
});

describe('publication manifest name resolution', () => {
  it('uses the single recorded publication without --name', async () => {
    upsertPublication(record());
    const state: ChainState = { pin: 'd.0.24' };
    const sink = capture();
    const h = harness(state);

    await run(['get'], context(sink, state), h.seams);

    expect(sink.data.name).toBe(NAME);
  });

  it('is a usage error when several rows exist and --name is absent', async () => {
    upsertPublication(record('demo.soul2soul.eth'));
    upsertPublication(record('notes.soul2soul.eth'));
    const state: ChainState = { pin: 'd.0.24' };
    const sink = capture();
    const h = harness(state);

    const failure = await run(['get'], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    const message = (failure as UsageError).message;
    expect(message).toContain('demo.soul2soul.eth');
    expect(message).toContain('notes.soul2soul.eth');
    expect(message).toContain('--name');
    expect(h.resolveSafe).not.toHaveBeenCalled();
  });

  it('is a usage error when no row is recorded and --name is absent', async () => {
    const state: ChainState = { pin: 'd.0.24' };
    const sink = capture();
    const h = harness(state);

    const failure = await run(['get'], context(sink, state), h.seams)
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(UsageError);
    expect((failure as UsageError).message).toContain('--name');
  });

  it('is a usage error for an unknown subverb', async () => {
    const state: ChainState = { pin: 'd.0.24' };
    const sink = capture();
    const h = harness(state);

    await expect(run(['pin'], context(sink, state), h.seams)).rejects.toThrow(/get or set/);
  });
});
