// ============================================================================
// `s2s works` — read, append and remove on the author's curated works record.
//
// The chain seam, the store, the config, the runner and the render are faked
// (`WorksDeps`), so what is under test is the command's own decisions: one
// `getRecord('works')` for the read, the exact value written, the read-back that
// proves it, the cap, the refusal to overwrite a record it cannot parse, and the
// multisig path where the call is returned and nothing is sent.
// ============================================================================

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decodeFunctionData, getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { S2SRecordsModuleV0_1 } from '@s2s/publication-contracts';
import { COLLECTION_MANIFEST_FILENAME } from '@s2s/soul2soul-shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  runWorksAppend,
  runWorksRead,
  runWorksRemove,
  worksAppend,
  worksRead,
  worksRemove,
  type WorksDeps,
} from '../src/commands/works';
import { worksHelpEntries, resolveWorksAction, worksUnknownActionMessage } from '../src/commands/index';
import type { AuthorWriteResult } from '../src/core/author';
import {
  defaultRecordsSeam,
  readRecordsImplementation,
  resolveRecords,
  WORKS_KEY,
  WORKS_MAX_BYTES,
  type RecordsResolution,
} from '../src/core/author-records';
import type { AuthorsStore } from '../src/core/authors';
import type { CliConfig } from '../src/core/config';
import type { CliContext } from '../src/core/context';
import { commandHelp, parseArgs } from '../src/lib/args';
import { ActionError, CliError, UsageError } from '../src/lib/errors';
import type { CliOut } from '../src/lib/out';
import { normaliseGenesis, normalisePath, parseWorks, serialiseWorks } from '../src/core/works';

const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;
const RECORDS = '0x0000000000000000000000000000000000000d06' as Address;
const FACTORY = '0xC70eEA1E873DDa4D260f080e3b1698fBC8BD9f2E' as Address;
const IMPLEMENTATION = '0x0000000000000000000000000000000000000d07' as Address;
const PUBLICATION = getAddress('0x0000000000000000000000000000000000000abc');
const OTHER_PUBLICATION = getAddress('0x0000000000000000000000000000000000000def');
const PRIVATE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const OTHER = '0x1111111111111111111111111111111111111111' as Address;
const GENESIS = `0x${'ab'.repeat(32)}`;
const NOTE = (() => {
  const dir = mkdtempSync(join(tmpdir(), 's2s-works-'));
  const path = join(dir, 'note.md');
  writeFileSync(path, '---\ntitle: A note\n---\n\nbody\n');
  return path;
})();

interface Captured {
  out: CliOut;
  results: Record<string, unknown>[];
  human: string[];
  logs: string[];
}

function capture(): Captured {
  const results: Record<string, unknown>[] = [];
  const human: string[] = [];
  const logs: string[] = [];
  const out: CliOut = {
    json: false,
    log: (message: string) => logs.push(message),
    warn: () => undefined,
    result: (data: unknown, text?: string) => {
      results.push(data as Record<string, unknown>);
      if (text !== undefined) human.push(text);
    },
  };
  return { out, results, human, logs };
}

function store(): AuthorsStore {
  return {
    active: 'zomi',
    authors: { zomi: { privateKey: PRIVATE_KEY, safe: SAFE } },
  };
}

const CONFIG = { rpc: { l1: [], l2: ['http://127.0.0.1:8545'] } } as unknown as CliConfig;

/** A local RPC that answers every call with a revert, as an old factory does. */
async function revertingRpc(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      const id = (JSON.parse(body) as { id?: number | string }).id ?? 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: 'execution reverted', data: '0x' },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}

/**
 * A URL where nothing listens: bind an ephemeral port, close it, and hand back
 * the address so the connection is refused rather than answered.
 */
async function refusingRpc(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  await new Promise<void>((resolve, reject) => {
    server.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
  return `http://127.0.0.1:${String(address.port)}`;
}

function writeResult(overrides: Partial<AuthorWriteResult> = {}): AuthorWriteResult {
  return {
    objectId: GENESIS,
    title: 'A note',
    kuboCid: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
    publication: 'test.soul2soul.eth',
    subdomain: 'test',
    module: PUBLICATION,
    txHash: undefined,
    render: {
      cid: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
      path: '/a-note/',
      remove: [],
      previewUrl: 'https://preview.example/a-note/',
      prodUrl: undefined,
      ipfsUrl: 'ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi',
      rootTx: undefined,
      trace: [],
    },
    frontmatterWritten: false,
    draft: undefined,
    ...overrides,
  };
}

interface FakeOptions {
  records?: Record<string, string>;
  enabled?: Address[];
  resolution?: RecordsResolution;
  revertWrites?: boolean;
  multisig?: boolean;
  write?: AuthorWriteResult;
}

function fakeDeps(options: FakeOptions = {}) {
  const state = {
    records: { ...(options.records ?? {}) },
    enabled: [...(options.enabled ?? [SAFE, RECORDS])],
    resolution: options.resolution,
    revertWrites: options.revertWrites ?? false,
    multisig: options.multisig ?? false,
    reads: 0,
  };
  const sent: { to: Address; method: string; args: unknown[] }[] = [];
  const writes: { notePath: string; publication: string; opts: unknown }[] = [];
  const eoa = privateKeyToAccount(PRIVATE_KEY).address;

  const deps: WorksDeps = {
    store,
    config: () => CONFIG,
    resolve: () =>
      Promise.resolve(
        state.resolution ?? {
          factory: FACTORY,
          deployed: true,
          implementation: IMPLEMENTATION,
          address: RECORDS,
          recorded: RECORDS,
        },
      ),
    readRecord: ({ key }) => {
      state.reads += 1;
      return Promise.resolve(state.records[key] ?? null);
    },
    readEnabled: () => Promise.resolve(state.enabled),
    readOwners: () =>
      Promise.resolve(
        state.multisig ? { owners: [eoa, OTHER], threshold: 2 } : { owners: [eoa], threshold: 1 },
      ),
    openRunner: () =>
      Promise.resolve({
        genericTx: (
          to: Address,
          _abi: string,
          method: string,
          args: unknown[],
        ): Promise<string> => {
          sent.push({ to, method, args });
          if (!state.revertWrites) {
            const [key, value] = args as [string, string];
            state.records[key] = value;
          }
          return Promise.resolve('0xdeadbeef');
        },
      }),
    safe: () => Promise.resolve({ address: SAFE, privateKey: PRIVATE_KEY }),
    write: (_ctx, notePath, publication, opts) => {
      writes.push({ notePath, publication, opts });
      return Promise.resolve(options.write ?? writeResult());
    },
  };
  return { deps, sent, writes, state };
}

const ctx = (out: CliOut): CliContext => ({ out }) as unknown as CliContext;

describe('s2s works (read)', () => {
  it('says "no works yet" when the record is absent', async () => {
    const { deps, sent, state } = fakeDeps();
    const sink = capture();

    await runWorksRead(sink.out, deps);

    expect(sent).toHaveLength(0);
    expect(state.reads).toBe(1);
    expect(sink.results[0]).toEqual({
      action: 'works',
      safe: SAFE,
      records: RECORDS,
      works: [],
    });
    expect(sink.human[0]).toBe('no works yet');
  });

  it('prints each entry with its title, publication and path', async () => {
    const { deps } = fakeDeps({
      records: {
        [WORKS_KEY]: serialiseWorks({
          v: 1,
          works: [
            { genesis: GENESIS, publication: PUBLICATION, path: '/a-note/', title: 'A note' },
          ],
        }),
      },
    });
    const sink = capture();

    await runWorksRead(sink.out, deps);

    expect(sink.results[0]).toMatchObject({
      works: [{ genesis: GENESIS, publication: PUBLICATION, path: '/a-note/', title: 'A note' }],
    });
    expect(sink.human[0]).toContain('1 work on');
    expect(sink.human[0]).toContain(`  A note  ${PUBLICATION}  /a-note/`);
  });

  it('prints the genesis for an entry from an older record without a title', async () => {
    const { deps } = fakeDeps({
      records: {
        [WORKS_KEY]: serialiseWorks({
          v: 1,
          works: [{ genesis: GENESIS, publication: PUBLICATION, path: '/a-note/' }],
        }),
      },
    });
    const sink = capture();

    await runWorksRead(sink.out, deps);

    expect(sink.human[0]).toContain(`  ${GENESIS}  ${PUBLICATION}  /a-note/`);
  });

  it('refuses a record it cannot parse instead of rewriting it', async () => {
    const { deps } = fakeDeps({ records: { [WORKS_KEY]: '{"v":2,"works":[]}' } });
    const sink = capture();

    await expect(runWorksRead(sink.out, deps)).rejects.toThrow(/unknown version/);
  });

  it('names `s2s author init` when the module is not installed', async () => {
    const { deps } = fakeDeps({ enabled: [SAFE] });
    const sink = capture();

    await expect(runWorksRead(sink.out, deps)).rejects.toThrow(/s2s author init/);
  });

  it('treats a factory whose recordsImplementation() reverts as no implementation', async () => {
    const rpc = await revertingRpc();
    try {
      const resolution = await resolveRecords(
        { safe: SAFE, rpcUrl: rpc.url, factory: FACTORY },
        { ...defaultRecordsSeam, readHasCode: () => Promise.resolve(true) },
      );
      expect(resolution).toEqual({
        factory: FACTORY,
        deployed: true,
        implementation: null,
        address: null,
        recorded: null,
      });

      const config = { rpc: { l1: [], l2: [rpc.url] } } as unknown as CliConfig;
      const deps: WorksDeps = {
        ...fakeDeps().deps,
        config: () => config,
        resolve: (opts) =>
          resolveRecords(
            { ...opts, factory: FACTORY },
            { ...defaultRecordsSeam, readHasCode: () => Promise.resolve(true) },
          ),
      };
      const sink = capture();
      const error = await runWorksRead(sink.out, deps).then(
        () => undefined,
        (err: unknown) => err as Error,
      );

      expect(error?.message).toContain('has no records implementation');
      expect(error?.message).toContain(FACTORY);
      expect(error?.message).not.toMatch(/ContractFunctionExecutionError|viem/i);
    } finally {
      await rpc.close();
    }
  });

  it('rejects on an unreachable RPC but resolves null on a revert', async () => {
    const rpc = await revertingRpc();
    try {
      await expect(
        readRecordsImplementation({ factory: FACTORY, rpcUrl: rpc.url }),
      ).resolves.toBeNull();
    } finally {
      await rpc.close();
    }

    await expect(
      readRecordsImplementation({ factory: FACTORY, rpcUrl: await refusingRpc() }),
    ).rejects.toThrow();
  });
});

describe('s2s works append', () => {
  it('records the title, genesis, publication module and render path', async () => {
    const { deps, sent, writes, state } = fakeDeps();
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await runWorksAppend(ctx(sink.out), args, deps);

    expect(writes).toHaveLength(1);
    expect(writes[0]?.opts).toEqual({
      render: true,
      publish: false,
      offer: false,
      allowPlaintext: false,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method).toBe('setRecord');
    expect(JSON.parse(state.records[WORKS_KEY] ?? '')).toEqual({
      v: 1,
      works: [{ genesis: GENESIS, publication: PUBLICATION, path: '/a-note/', title: 'A note' }],
    });
    expect(sink.results[0]).toMatchObject({
      action: 'works.append',
      genesis: GENESIS,
      title: 'A note',
      publication: PUBLICATION,
      path: '/a-note/',
      count: 1,
      entry: { genesis: GENESIS, publication: PUBLICATION, path: '/a-note/', title: 'A note' },
    });
    expect(sink.human[0]).toContain('A note');
  });

  it('refuses a blank title before any record write', async () => {
    const { deps, sent, state } = fakeDeps({ write: writeResult({ title: '   ' }) });
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await expect(runWorksAppend(ctx(sink.out), args, deps)).rejects.toBeInstanceOf(UsageError);
    expect(sent).toHaveLength(0);
    expect(state.records[WORKS_KEY]).toBeUndefined();
  });

  it('refuses a title over 256 bytes before any record write', async () => {
    const { deps, sent, state } = fakeDeps({ write: writeResult({ title: 'a'.repeat(257) }) });
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await expect(runWorksAppend(ctx(sink.out), args, deps)).rejects.toThrow(/256 bytes/);
    expect(sent).toHaveLength(0);
    expect(state.records[WORKS_KEY]).toBeUndefined();
  });

  it('updates the title in place on a re-append without duplicating', async () => {
    const options: FakeOptions = { write: writeResult({ title: 'First' }) };
    const { deps, state } = fakeDeps(options);
    const sink = capture();
    const args = () => parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await runWorksAppend(ctx(sink.out), args(), deps);
    options.write = writeResult({ title: 'Second' });
    await runWorksAppend(ctx(sink.out), args(), deps);

    const stored = parseWorks(state.records[WORKS_KEY] ?? null);
    expect(stored.works).toHaveLength(1);
    expect(stored.works[0]?.title).toBe('Second');
    expect(sink.results[1]).toMatchObject({ count: 1, entry: { title: 'Second' } });
  });

  it('replaces a pair in place and appends a new pair last', async () => {
    const { deps, state } = fakeDeps({
      records: {
        [WORKS_KEY]: serialiseWorks({
          v: 1,
          works: [
            { genesis: GENESIS, publication: PUBLICATION, path: '/' + 'old'.repeat(20) + '/' },
            { genesis: `0x${'cd'.repeat(32)}`, publication: OTHER_PUBLICATION, path: '/other/' },
          ],
        }),
      },
    });
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await runWorksAppend(ctx(sink.out), args, deps);

    const stored = parseWorks(state.records[WORKS_KEY] ?? null);
    expect(stored.works).toHaveLength(2);
    expect(stored.works[0]?.path).toBe('/a-note/');
    expect(stored.works[1]?.genesis).toBe(`0x${'cd'.repeat(32)}`);
    expect(stored.works[1]?.path).toBe('/other/');
    expect(sink.results[0]).toMatchObject({ count: 2 });
  });

  it('passes --allow-plaintext through to the render', async () => {
    const { deps, writes } = fakeDeps();
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth', '--allow-plaintext']);

    await runWorksAppend(ctx(sink.out), args, deps);

    expect(writes[0]?.opts).toMatchObject({ render: true, publish: false, allowPlaintext: true });
  });

  it('does not duplicate a work appended twice', async () => {
    const { deps, sent, state } = fakeDeps();
    const sink = capture();
    const args = () => parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await runWorksAppend(ctx(sink.out), args(), deps);
    await runWorksAppend(ctx(sink.out), args(), deps);

    expect(sent).toHaveLength(2);
    expect(parseWorks(state.records[WORKS_KEY] ?? null).works).toHaveLength(1);
    expect(sink.results[1]).toMatchObject({ count: 1, entry: { genesis: GENESIS } });
  });

  it('refuses before any write when the render yields no path', async () => {
    const { deps, sent, writes, state } = fakeDeps({
      write: writeResult({ render: undefined }),
    });
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await expect(runWorksAppend(ctx(sink.out), args, deps)).rejects.toBeInstanceOf(ActionError);
    expect(writes).toHaveLength(1);
    expect(sent).toHaveLength(0);
    expect(state.records[WORKS_KEY]).toBeUndefined();
  });

  it('refuses a render path that is not root-absolute', async () => {
    const render = writeResult().render;
    if (render === undefined) throw new Error('expected a render descriptor');
    const { deps, sent } = fakeDeps({
      write: writeResult({ render: { ...render, path: 'a-note/' } }),
    });
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await expect(runWorksAppend(ctx(sink.out), args, deps)).rejects.toThrow(/root-absolute/);
    expect(sent).toHaveLength(0);
  });

  it('refuses when the result would exceed the cap, naming it', async () => {
    const entries = Array.from({ length: 60 }, (_, index) => ({
      genesis: `0x${index.toString(16).padStart(64, '0')}`,
      publication: PUBLICATION,
      path: '/' + 'a'.repeat(250),
    }));
    const { deps, sent } = fakeDeps({
      records: { [WORKS_KEY]: JSON.stringify({ v: 1, works: entries }) },
    });
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await expect(runWorksAppend(ctx(sink.out), args, deps)).rejects.toThrow(
      new RegExp(String(WORKS_MAX_BYTES)),
    );
    expect(sent).toHaveLength(0);
  });

  it('refuses to overwrite a stored value it cannot parse', async () => {
    const { deps, sent } = fakeDeps({ records: { [WORKS_KEY]: 'not json' } });
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await expect(runWorksAppend(ctx(sink.out), args, deps)).rejects.toThrow(/not JSON/);
    expect(sent).toHaveLength(0);
  });

  it('returns the call and sends nothing on a multisig', async () => {
    const { deps, sent } = fakeDeps({ multisig: true });
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await runWorksAppend(ctx(sink.out), args, deps);

    expect(sent).toHaveLength(0);
    expect(sink.results[0]).toMatchObject({ state: 'pending-safe', count: 1 });

    const safeTxs = sink.results[0]?.safeTxs as { to: Address; data: Hex }[] | undefined;
    expect(safeTxs).toHaveLength(1);
    const call = safeTxs?.[0];
    if (!call) throw new Error('expected the proposed Safe call');
    expect(call.to).toBe(RECORDS);
    const decoded = decodeFunctionData({ abi: S2SRecordsModuleV0_1, data: call.data });
    expect(decoded.functionName).toBe('setRecord');
    expect(decoded.args).toEqual([
      WORKS_KEY,
      serialiseWorks({
        v: 1,
        works: [{ genesis: GENESIS, publication: PUBLICATION, path: '/a-note/', title: 'A note' }],
      }),
    ]);
  });

  it('fails when the read-back does not list the new work', async () => {
    const { deps, sent } = fakeDeps({ revertWrites: true });
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await expect(runWorksAppend(ctx(sink.out), args, deps)).rejects.toThrow(/may not have landed/);
    expect(sent).toHaveLength(1);
  });

  it('fails when the render resolved no publication module', async () => {
    const { deps, sent } = fakeDeps({ write: writeResult({ module: undefined }) });
    const sink = capture();
    const args = parseArgs([NOTE, '--publication', 'test.soul2soul.eth']);

    await expect(runWorksAppend(ctx(sink.out), args, deps)).rejects.toBeInstanceOf(CliError);
    expect(sent).toHaveLength(0);
  });
});

describe('s2s works remove', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 's2s-works-remove-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const writeNote = (name: string, text: string): string => {
    const path = join(dir, name);
    writeFileSync(path, text, 'utf8');
    return path;
  };

  const NOTE_WITH_GENESIS = `---\ntitle: A note\ngenesis: "${GENESIS}"\n---\n\nbody\n`;
  const NOTE_WITHOUT_GENESIS = '---\ntitle: A note\n---\n\nbody\n';

  const record = {
    v: 1 as const,
    works: [
      { genesis: GENESIS, publication: PUBLICATION, path: '/one/' },
      { genesis: GENESIS, publication: OTHER_PUBLICATION, path: '/two/' },
      { genesis: `0x${'cd'.repeat(32)}`, publication: PUBLICATION, path: '/three/' },
    ],
  };

  it('drops every entry for a genesis', async () => {
    const { deps, sent, state } = fakeDeps({ records: { [WORKS_KEY]: serialiseWorks(record) } });
    const sink = capture();

    await runWorksRemove(sink.out, parseArgs([GENESIS]), deps);

    expect(sent).toHaveLength(1);
    expect(parseWorks(state.records[WORKS_KEY] ?? null).works).toHaveLength(1);
    expect(sink.results[0]).toMatchObject({ action: 'works.remove', removed: 2, count: 1 });
  });

  it("removes by the genesis in a note path's frontmatter", async () => {
    const { deps, sent, state } = fakeDeps({ records: { [WORKS_KEY]: serialiseWorks(record) } });
    const sink = capture();
    const path = writeNote('note.md', NOTE_WITH_GENESIS);

    await runWorksRemove(sink.out, parseArgs([path]), deps);

    expect(sent).toHaveLength(1);
    expect(parseWorks(state.records[WORKS_KEY] ?? null).works).toHaveLength(1);
    expect(sink.results[0]).toMatchObject({ genesis: GENESIS, removed: 2, count: 1 });
  });

  it('resolves a directory to its collection manifest', async () => {
    const { deps, sent, state } = fakeDeps({ records: { [WORKS_KEY]: serialiseWorks(record) } });
    const sink = capture();
    const book = join(dir, 'book');
    mkdirSync(book);
    writeFileSync(join(book, COLLECTION_MANIFEST_FILENAME), NOTE_WITH_GENESIS, 'utf8');

    await runWorksRemove(sink.out, parseArgs([book]), deps);

    expect(sent).toHaveLength(1);
    expect(parseWorks(state.records[WORKS_KEY] ?? null).works).toHaveLength(1);
    expect(sink.results[0]).toMatchObject({ genesis: GENESIS, removed: 2 });
  });

  it('refuses a directory with no collection manifest before any chain read or write', async () => {
    const { deps, sent, state } = fakeDeps({ records: { [WORKS_KEY]: serialiseWorks(record) } });
    const sink = capture();
    const book = join(dir, 'book');
    mkdirSync(book);

    const error = await runWorksRemove(sink.out, parseArgs([book]), deps).then(
      () => undefined,
      (err: unknown) => err as Error,
    );

    expect(error).toBeInstanceOf(UsageError);
    expect(error?.message).toBe(`no ${COLLECTION_MANIFEST_FILENAME} in ${book}`);
    expect(state.reads).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('refuses a note with no genesis before any chain read or write', async () => {
    const { deps, sent, state } = fakeDeps({ records: { [WORKS_KEY]: serialiseWorks(record) } });
    const sink = capture();
    const path = writeNote('plain.md', NOTE_WITHOUT_GENESIS);

    const error = await runWorksRemove(sink.out, parseArgs([path]), deps).then(
      () => undefined,
      (err: unknown) => err as Error,
    );

    expect(error).toBeInstanceOf(UsageError);
    expect(error?.message).toContain(path);
    expect(error?.message).toContain('no genesis');
    expect(state.reads).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('refuses a non-hex argument that is not an existing path, naming both forms', async () => {
    const { deps, sent, state } = fakeDeps({ records: { [WORKS_KEY]: serialiseWorks(record) } });
    const sink = capture();

    const error = await runWorksRemove(sink.out, parseArgs(['not-a-file.md']), deps).then(
      () => undefined,
      (err: unknown) => err as Error,
    );

    expect(error).toBeInstanceOf(UsageError);
    expect(error?.message).toContain('note path whose frontmatter carries genesis');
    expect(error?.message).toContain('s2s works list --json');
    expect(state.reads).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('drops one publication pair when --publication is given', async () => {
    const { deps, state } = fakeDeps({ records: { [WORKS_KEY]: serialiseWorks(record) } });
    const sink = capture();

    await runWorksRemove(sink.out, parseArgs([GENESIS, '--publication', PUBLICATION]), deps);

    expect(parseWorks(state.records[WORKS_KEY] ?? null).works).toHaveLength(2);
    expect(sink.results[0]).toMatchObject({ removed: 1, count: 2 });
  });

  it('sends nothing when the genesis is not listed', async () => {
    const { deps, sent } = fakeDeps({ records: { [WORKS_KEY]: serialiseWorks(record) } });
    const sink = capture();

    await runWorksRemove(sink.out, parseArgs([`0x${'ee'.repeat(32)}`]), deps);

    expect(sent).toHaveLength(0);
    expect(sink.results[0]).toMatchObject({ removed: 0 });
  });

  it('refuses to overwrite a stored value it cannot parse', async () => {
    const { deps, sent } = fakeDeps({ records: { [WORKS_KEY]: 'not json' } });
    const sink = capture();

    await expect(runWorksRemove(sink.out, parseArgs([GENESIS]), deps)).rejects.toThrow(/not JSON/);
    expect(sent).toHaveLength(0);
  });

  it('refuses a --publication that is not an address', async () => {
    const { deps } = fakeDeps({ records: { [WORKS_KEY]: serialiseWorks(record) } });
    const sink = capture();

    await expect(
      runWorksRemove(sink.out, parseArgs([GENESIS, '--publication', 'nope']), deps),
    ).rejects.toBeInstanceOf(UsageError);
  });

  it('fails when the read-back still lists the work', async () => {
    const { deps } = fakeDeps({
      records: { [WORKS_KEY]: serialiseWorks(record) },
      revertWrites: true,
    });
    const sink = capture();

    await expect(runWorksRemove(sink.out, parseArgs([GENESIS]), deps)).rejects.toThrow(
      /may not have landed/,
    );
  });
});

describe('the works record', () => {
  it('reads an absent record as the empty list', () => {
    expect(parseWorks(null)).toEqual({ v: 1, works: [] });
  });

  it('reads an older entry without a path and writes it back unchanged', () => {
    const older = JSON.stringify({
      v: 1,
      works: [{ genesis: GENESIS, publication: PUBLICATION }],
    });
    const parsed = parseWorks(older);
    expect(parsed.works[0]?.path).toBe('');
    expect(serialiseWorks(parsed)).toBe(older);
  });

  it('normalises a genesis to 0x and 64 lowercase hex digits', () => {
    expect(normaliseGenesis(`0x${'AB'.repeat(32)}`)).toBe(GENESIS);
  });

  it('no longer keccaks a filename into a genesis', () => {
    expect(() => normaliseGenesis('note.md')).toThrow(UsageError);
    expect(() => normaliseGenesis('note.md')).toThrow(/s2s works list --json/);
  });

  it('refuses a path that does not start with /', () => {
    expect(() => normalisePath('a-note/')).toThrow(UsageError);
  });

  it('refuses a path over 256 bytes', () => {
    expect(() => normalisePath('/' + 'a'.repeat(256))).toThrow(/256 bytes/);
  });

  it('refuses a duplicate (genesis, publication) pair', () => {
    expect(() =>
      parseWorks(
        JSON.stringify({
          v: 1,
          works: [
            { genesis: GENESIS, publication: PUBLICATION, path: '/one/' },
            { genesis: GENESIS, publication: PUBLICATION, path: '/two/' },
          ],
        }),
      ),
    ).toThrow(/twice/);
  });

  it('refuses a value that is not the documented shape', () => {
    expect(() => parseWorks('{"v":1,"works":"nope"}')).toThrow(CliError);
    expect(() => parseWorks('[]')).toThrow(/not an object/);
  });

  it('refuses a serialised record over the cap', () => {
    const works = Array.from({ length: 60 }, (_, index) => ({
      genesis: `0x${index.toString(16).padStart(64, '0')}`,
      publication: PUBLICATION,
      path: '/' + 'a'.repeat(250),
    }));
    expect(() => serialiseWorks({ v: 1, works })).toThrow(/16384/);
  });
});

describe('registration', () => {
  it('exposes the three actions without a path flag', () => {
    // The registry stays the single declaration of names; this just reads it.
    expect(worksRead.name).toBe('list');
    expect(worksAppend.name).toBe('append');
    expect(worksAppend.params).toBe('<note>');
    expect(worksAppend.flags).not.toHaveProperty('path');
    expect(worksRemove.name).toBe('remove');
    expect(worksRemove.params).toBe('<genesis|note>');
  });

  it('resolves both spellings of the read to the same command', () => {
    expect(resolveWorksAction(undefined)).toEqual({ kind: 'store', command: worksRead });
    expect(resolveWorksAction('list')).toEqual({ kind: 'store', command: worksRead });
    expect(resolveWorksAction('append')).toEqual({ kind: 'content', command: worksAppend });
    expect(resolveWorksAction('remove')).toEqual({ kind: 'store', command: worksRemove });
    expect(resolveWorksAction('nope')).toBeUndefined();
  });

  it('names list, append and remove when the action is unknown', () => {
    expect(worksUnknownActionMessage('nope')).toBe(
      "unknown works action 'nope' — expected 'list', 'append' or 'remove'",
    );
  });

  it('prints `s2s works list`, never `s2s works works`', () => {
    const labels = worksHelpEntries.map((entry) =>
      [entry.name, entry.params].filter(Boolean).join(' '),
    );
    expect(labels).toEqual(['list', 'append <note>', 'remove <genesis|note>']);

    const help = commandHelp(
      'works',
      worksRead.name,
      worksRead.summary,
      worksRead.flags,
      worksRead.params,
    );
    expect(help.startsWith('s2s works list ')).toBe(true);
    expect(help).not.toContain('works works');
  });
});
