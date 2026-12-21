// ============================================================================
// `s2s publication new` renders the starter homepage after creating the row.
//
// The chain create, service resolution and press render are mocked; the
// publications store is real in a temp XDG directory so the failure test can
// prove the row was stored before the render. The render spy sees the exact
// press arguments, and the signer spy sees which Safe the proof names.
// ============================================================================

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAddress, hashMessage, recoverAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { safeMessageHash } from '@s2s/soul2soul-shared';

import { SafeAuthorSigner } from '../src/adapters/safe-author-signer';

import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';
import { parseCommandArgs } from '../src/lib/args';
import { readPublications } from '../src/core/publications';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const EOA = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const AUTHOR_SAFE = '0x00000000000000000000000000000000000000a1';
const PUBLICATION_SAFE = '0x00000000000000000000000000000000000000aa';
const OTHER_CONTRACT = '0x00000000000000000000000000000000000000c1';
const FACTORY = '0x00000000000000000000000000000000000000f1';
const ENS_REGISTRY = '0x00000000000000000000000000000000000000f2';
const RPC = 'http://127.0.0.1:0/test-rpc';
const NAME = 'blog.soul2soul.eth';
const ROOT = 'bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';

const state = vi.hoisted(() => ({
  order: [] as string[],
  owners: [] as string[],
  listed: true,
  render: {
    success: true,
    cid: 'placeholder',
    trace: [] as unknown[],
  },
  renderThrows: undefined as Error | undefined,
  createResult: undefined as Record<string, unknown> | undefined,
  createInput: undefined as
    | { name: string; authors: string[]; repo: string; branch: string; owners: string[] }
    | undefined,
  serviceInit: vi.fn(),
  authorListing: vi.fn(),
  renderSpy: vi.fn(),
  safeAuthorSigner: vi.fn(),
}));

vi.mock('../src/adapters/tx-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/adapters/tx-runner')>();
  const create = (): Promise<unknown> =>
    Promise.resolve({
      address: () => PUBLICATION_SAFE,
      isDeployed: () => Promise.resolve(false),
      deploy: () => Promise.resolve('0x'),
      updateSigner: () => Promise.resolve(PUBLICATION_SAFE),
      connectToFreshSafe: () => Promise.resolve(PUBLICATION_SAFE),
      connectToExistingSafe: () => Promise.resolve(PUBLICATION_SAFE),
      genericRead: () => Promise.resolve(null),
      genericTx: () => Promise.resolve('0x'),
      batchGenericTx: () => Promise.resolve([]),
      sendCall: () => Promise.resolve('0x'),
    });
  return {
    ...actual,
    createSafeRunner: create as unknown as typeof actual.createSafeRunner,
  };
});

vi.mock('../src/core/publication-create', () => ({
  createPublication: (
    _deps: unknown,
    input: { name: string; authors: string[]; repo: string; branch: string; owners: string[] },
  ): Promise<unknown> => {
    state.order.push('create');
    state.createInput = input;
    // Mirror the handover: the EOA stays owner when it is the only named
    // owner, otherwise the named contract owner is the 1-of-1 owner.
    const extra = input.owners.filter((owner) => owner.toLowerCase() !== EOA.toLowerCase());
    const owner = extra[0] ?? EOA;
    return Promise.resolve({
      ...(state.createResult as Record<string, unknown>),
      owners: { l1: [owner], l2: [owner] },
    });
  },
}));

vi.mock('../src/core/author-safe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/author-safe')>();
  return {
    ...actual,
    authorSafeState: (): Promise<unknown> =>
      Promise.resolve({
        address: AUTHOR_SAFE as `0x${string}`,
        eoa: EOA as `0x${string}`,
        salt: null,
        chain: 'base',
        safeSource: 'given',
        deployed: true,
      }),
  };
});

vi.mock('../src/core/service', () => ({
  PublicationService: {
    init: (...args: unknown[]): Promise<unknown> => {
      state.serviceInit(...args);
      return Promise.resolve({
        subdomain: 'blog',
        manifestVersion: undefined,
        pinnedManifest: undefined,
        authorListing: (address: string) => state.authorListing(address),
        getMultiSig: () => PUBLICATION_SAFE,
      });
    },
  },
}));

vi.mock('@s2s/soul2soul-shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@s2s/soul2soul-shared')>();
  return {
    ...actual,
    renderwithLitActions: (...args: unknown[]): Promise<unknown> => {
      state.order.push('render');
      state.renderSpy(...args);
      if (state.renderThrows) return Promise.reject(state.renderThrows);
      return Promise.resolve(state.render);
    },
  };
});

import { newPublication } from '../src/commands/new';

interface Sink {
  out: CliOut;
  warnings: string[];
  data: Record<string, unknown>;
  human: string | undefined;
}

function recorder(): Sink {
  const sink: Sink = {
    out: undefined as unknown as CliOut,
    warnings: [],
    data: {},
    human: undefined,
  };
  sink.out = {
    json: false,
    log: () => undefined,
    warn: (msg) => sink.warnings.push(msg),
    result: (data, human) => {
      sink.data = data as Record<string, unknown>;
      sink.human = human;
    },
  };
  return sink;
}

function context(
  sink: Sink,
  backupToProviders = vi.fn(),
  signer?: CliContext['safeAuthorSigner'],
): CliContext {
  return {
    config: {
      privateKey: KEY,
      entryPoint: '0.7',
      gateway: {},
      bundler: { url: 'https://bundler.example' },
      paymaster: { url: 'https://paymaster.example' },
      github: { token: 'gh-token' },
      lit: { usageKey: 'usage-key' },
      author: { name: 'zomi', safe: AUTHOR_SAFE, source: 'store' },
    },
    out: sink.out,
    rpcs: { L1: [RPC], L2: [RPC] },
    l1: {},
    l2: {},
    lit: {},
    ipfs: {
      backupToProviders,
    },
    protocolInfo: { version: 'test', publicationFactory: FACTORY, ensRegistry: ENS_REGISTRY },
    ensRegistry: ENS_REGISTRY,
    l2Runner: {},
    safeAuthorSigner:
      signer ??
      ((safe: string, nestedOwner?: string) => {
        state.safeAuthorSigner(safe, nestedOwner);
        return {
          assertCanSign: () => Promise.resolve(),
          signAuth: () => Promise.resolve('0xsig'),
        };
      }),
  } as unknown as CliContext;
}

async function runNew(
  sink: Sink,
  backupToProviders = vi.fn(),
  extraArgs: string[] = [],
  signer?: CliContext['safeAuthorSigner'],
): Promise<void> {
  const parsed = parseCommandArgs(
    ['blog', '--repo', 'acme/site', '--branch', 'main', ...extraArgs],
    newPublication.flags,
  );
  await newPublication.run(context(sink, backupToProviders, signer), {
    flags: parsed.flags,
    positionals: parsed.positionals,
  });
}

function failureOf(value: Promise<unknown>): Promise<unknown> {
  return value.then(() => undefined).catch((error: unknown) => error);
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 's2s-publication-new-starter-'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
  state.order.length = 0;
  state.createInput = undefined;
  state.listed = true;
  state.render = {
    success: true,
    cid: ROOT,
    trace: [
      JSON.stringify({
        success: true,
        hash: '0xrootwrite',
        receipt: { status: 1, blockNumber: 7 },
      }),
    ],
  };
  state.renderThrows = undefined;
  state.createResult = {
    name: NAME,
    safe: PUBLICATION_SAFE,
    recordsModule: '0x00000000000000000000000000000000000000b1',
    publicationModule: '0x00000000000000000000000000000000000000b2',
    authors: [AUTHOR_SAFE],
    repo: 'acme/site',
    branch: 'main',
    configCid: 'bafyconfig',
    feed: '0x0000000000000000000000000000000000000000',
  };
  state.authorListing.mockReset();
  state.authorListing.mockImplementation(() =>
    Promise.resolve({ listed: state.listed, via: 'whitelist' }),
  );
  state.serviceInit.mockReset();
  state.renderSpy.mockReset();
  state.safeAuthorSigner.mockReset();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('publication new starter homepage', () => {
  it('renders init in publish mode as the publication Safe nested through the author Safe', async () => {
    const sink = recorder();
    const backup = vi.fn().mockResolvedValue({ filebase: true, pinata: true, filecoin: 'ok' });

    await runNew(sink, backup);

    expect(state.order).toEqual(['create', 'render']);
    expect(state.safeAuthorSigner).toHaveBeenCalledWith(
      getAddress(PUBLICATION_SAFE),
      AUTHOR_SAFE,
    );
    expect(state.renderSpy).toHaveBeenCalledTimes(1);
    const call = state.renderSpy.mock.calls[0] as unknown[];
    expect(call[0]).toBe('publish');
    expect(call[6]).toBe(getAddress(PUBLICATION_SAFE));
    expect(call[7]).toBe(NAME);
    expect(call[8]).toEqual(['init']);
    expect(call[16]).toBe('erc1271');
    await vi.waitFor(() => {
      expect(backup).toHaveBeenCalledWith(ROOT, expect.any(Object));
    });
  });

  it('reports rootCid in the result JSON and prints the contenthash line', async () => {
    const sink = recorder();

    await runNew(sink);

    expect(sink.data).toMatchObject({
      action: 'new',
      name: NAME,
      safeAddress: PUBLICATION_SAFE,
      configCid: 'bafyconfig',
      rootCid: ROOT,
    });
    expect(sink.human).toContain(`  contenthash  : ${ROOT}`);
    expect(sink.human).toContain(`  config       : bafyconfig`);
    expect(sink.human).toContain('  store        :');
  });

  it('keeps the stored publication row and fails clearly when the render fails', async () => {
    const sink = recorder();
    state.render = { success: false, cid: undefined as unknown as string, trace: [] };

    const failure = await failureOf(runNew(sink));

    expect(failure).toMatchObject({ code: 'starter_home_failed' });
    const message = (failure as Error).message;
    expect(message).toContain('was created and stored');
    expect(message).toContain('starter homepage failed');
    expect(message).not.toMatch(/contenthash.*written/i);
    expect(sink.data).toEqual({});

    const stored = readPublications();
    expect(stored.publications[NAME]).toMatchObject({
      name: NAME,
      safe: PUBLICATION_SAFE,
      configCid: 'bafyconfig',
    });
  });

  it('fails starter_home_failed when the render success has no root-CID write', async () => {
    const sink = recorder();
    const backup = vi.fn();
    state.render = { success: true, cid: ROOT, trace: [] };

    const failure = await failureOf(runNew(sink, backup));

    expect(failure).toMatchObject({ code: 'starter_home_failed' });
    const message = (failure as Error).message;
    expect(message).toContain('was created and stored');
    expect(message).toContain('no root-CID write result');
    expect(sink.data).toEqual({});
    expect(sink.human).toBeUndefined();
    expect(backup).not.toHaveBeenCalled();
    expect(readPublications().publications[NAME]).toBeDefined();
  });

  it('fails starter_home_failed when the root-CID write reports failure', async () => {
    const sink = recorder();
    const backup = vi.fn();
    state.render = {
      success: true,
      cid: ROOT,
      trace: [
        JSON.stringify({
          success: false,
          hash: '0xbadroot',
          error: 'reverted by records module',
          receipt: { status: 0, blockNumber: 8 },
        }),
      ],
    };

    const failure = await failureOf(runNew(sink, backup));

    expect(failure).toMatchObject({ code: 'starter_home_failed' });
    const message = (failure as Error).message;
    expect(message).toContain('root-CID write failed');
    expect(message).toContain('0xbadroot');
    expect(message).toContain('reverted by records module');
    expect(sink.data).toEqual({});
    expect(sink.human).toBeUndefined();
    expect(backup).not.toHaveBeenCalled();
    expect(readPublications().publications[NAME]).toBeDefined();
  });

  it('signs as the publication Safe directly when --owner is the creating EOA', async () => {
    const sink = recorder();

    await runNew(sink, vi.fn(), ['--owner', EOA]);

    expect(state.createInput?.owners).toEqual([EOA]);
    expect(sink.data.owners).toEqual([EOA]);
    expect(state.safeAuthorSigner).toHaveBeenCalledWith(
      getAddress(PUBLICATION_SAFE),
      undefined,
    );
    const call = state.renderSpy.mock.calls[0] as unknown[];
    expect(call[6]).toBe(getAddress(PUBLICATION_SAFE));
    expect(call[8]).toEqual(['init']);
  });

  it('threads --owner into creation and signs as the author Safe when whitelisted', async () => {
    const sink = recorder();

    await runNew(sink, vi.fn(), ['--owner', OTHER_CONTRACT]);

    expect(state.createInput?.owners).toEqual([OTHER_CONTRACT]);
    expect(sink.data.owners).toEqual([OTHER_CONTRACT]);
    expect(readPublications().publications[NAME]?.owners).toEqual({
      l1: [OTHER_CONTRACT],
      l2: [OTHER_CONTRACT],
    });
    expect(state.safeAuthorSigner).toHaveBeenCalledWith(AUTHOR_SAFE, undefined);
    const call = state.renderSpy.mock.calls[0] as unknown[];
    expect(call[6]).toBe(AUTHOR_SAFE);
    expect(call[8]).toEqual(['init']);
  });

  it('fails clearly when neither the --owner nor a whitelist admits a signer', async () => {
    state.listed = false;
    const sink = recorder();

    const failure = await failureOf(runNew(sink, vi.fn(), ['--owner', OTHER_CONTRACT]));

    expect(failure).toMatchObject({ code: 'starter_home_failed' });
    expect((failure as Error).message).toContain('not a whitelisted author');
    expect(state.createInput?.owners).toEqual([OTHER_CONTRACT]);
    expect(state.renderSpy).not.toHaveBeenCalled();
    expect(readPublications().publications[NAME]).toBeDefined();
  });

  it('fails starter_home_failed before rendering when the whitelist read fails', async () => {
    state.authorListing.mockRejectedValue(new Error('rpc unavailable'));
    const sink = recorder();

    const failure = await failureOf(runNew(sink, vi.fn(), ['--owner', OTHER_CONTRACT]));

    expect(failure).toMatchObject({ code: 'starter_home_failed' });
    expect((failure as Error).message).toContain('could not check whether author Safe');
    expect(state.renderSpy).not.toHaveBeenCalled();
    expect(readPublications().publications[NAME]).toBeDefined();
  });

  it('hands the render a real nested Safe proof as the publication Safe', async () => {
    const account = privateKeyToAccount(KEY as Hex);
    const publicationSafe = getAddress(PUBLICATION_SAFE);
    const authorSafe = getAddress(AUTHOR_SAFE);
    const signer = new SafeAuthorSigner({
      account,
      safe: publicationSafe,
      nestedOwner: authorSafe,
      chainId: 8453,
      read: {
        readContract: (call: { address: string; functionName: string }) => {
          const isAuthorSafe = call.address.toLowerCase() === authorSafe.toLowerCase();
          if (call.functionName === 'getOwners') {
            return Promise.resolve(isAuthorSafe ? [EOA] : [authorSafe]);
          }
          return Promise.resolve(1n);
        },
      } as never,
    });
    const sink = recorder();

    await runNew(sink, vi.fn(), [], () => signer);

    const call = state.renderSpy.mock.calls[0] as unknown[];
    const signature = call[2] as Hex;
    const digest = hashMessage('lit actions auth');
    const m1 = safeMessageHash({ chainId: 8453, safe: publicationSafe, digest });
    const m2 = safeMessageHash({ chainId: 8453, safe: authorSafe, digest: m1 });
    const blob = signature.slice(2);
    expect(`0x${blob.slice(24, 64)}`.toLowerCase()).toBe(authorSafe.toLowerCase());
    const payload = `0x${blob.slice(194)}`;
    const v = Number.parseInt(payload.slice(128), 16) - 4;
    const recovered = await recoverAddress({
      hash: hashMessage({ raw: m2 as Hex }),
      signature: `0x${payload.slice(2, 128)}${v.toString(16).padStart(2, '0')}` as Hex,
    });
    expect(recovered).toBe(EOA);
  });
});
