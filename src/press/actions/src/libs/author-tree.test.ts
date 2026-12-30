import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as ethers from 'ethers5';
import { AUTHOR_TREE_FORMAT, buildAuthorTree } from '@s2s/soul2soul-shared/lit-actions';
import {
  assembleCar,
  cidForBlock,
  dagCborNodeStore,
} from '../../../../shared/src/tree/test-helpers';

vi.mock('./evm', () => ({ evmRead: vi.fn() }));
vi.mock('./ipfs.factory', () => ({ catFile: vi.fn() }));

import { evmRead } from './evm';
import { catFile } from './ipfs.factory';
import {
  AUTHOR_TREE_MIN_ENTRIES,
  S2S_RECORDS_MODULE_INTERFACE_ID,
  createAuthorTreeLoader,
  readItemTextWithFallback,
  type TreeItemEntry,
} from './author-tree';

const SAFE = '0x' + 'aa'.repeat(20);
const OTHER_MODULE = '0x' + 'bb'.repeat(20);
const RECORDS_MODULE = '0x' + 'cc'.repeat(20);
const AMBIGUOUS_MODULE = '0x' + 'dd'.repeat(20);
const SENTINEL = '0x0000000000000000000000000000000000000001';
const END = '0x' + '00'.repeat(20);
const GATEWAY = 'https://ipfs.example';
const RPCS = ['https://rpc.l2'];
const PUBLICATION = 'alice.soul2soul.eth';

const GENESIS = '0x' + 'ab'.repeat(32);
const OTHER_GENESIS = '0x' + 'cd'.repeat(32);

interface ChainOptions {
  enabled?: string[];
  recordsModules?: string[];
  record?: string | null;
  failModules?: boolean;
  failRecord?: boolean;
  supportsThrows?: string[];
}

const mockChain = (options: ChainOptions = {}): void => {
  const enabled = options.enabled ?? [OTHER_MODULE, RECORDS_MODULE];
  const recordsModules = (options.recordsModules ?? [RECORDS_MODULE]).map((value) =>
    value.toLowerCase(),
  );
  vi.mocked(evmRead).mockImplementation(((
    _chain: string,
    target: string,
    _abi: unknown,
    method: string,
    args: unknown[],
  ): Promise<unknown> => {
    if (method === 'getModulesPaginated') {
      if (options.failModules) return Promise.reject(new Error('rpc down'));
      return Promise.resolve([enabled, END]);
    }
    if (method === 'supportsInterface') {
      if (options.supportsThrows?.includes(target)) {
        return Promise.reject(new Error('reverted'));
      }
      return Promise.resolve(
        args[0] === S2S_RECORDS_MODULE_INTERFACE_ID &&
          recordsModules.includes(target.toLowerCase()),
      );
    }
    if (method === 'getRecord') {
      if (options.failRecord) return Promise.reject(new Error('KeyNotFound'));
      if (target.toLowerCase() !== RECORDS_MODULE.toLowerCase()) {
        return Promise.reject(new Error(`unexpected record module ${target}`));
      }
      return Promise.resolve(options.record ?? null);
    }
    return Promise.reject(new Error(`unexpected evmRead: ${method}`));
  }) as never);
};

interface FixtureItem {
  genesis: string;
  cid?: string;
  text?: string;
  key: string;
}

interface Fixture {
  rootCid: string;
  branchCid: string;
  carBytes: Uint8Array;
  record: string;
  items: { key: string; genesis: string; cid: string; text: string }[];
}

const buildFixture = async (
  requested: FixtureItem[],
  options: { publication?: string; includeLeafBlocks?: boolean } = {},
): Promise<Fixture> => {
  const publication = options.publication ?? PUBLICATION;
  const store = dagCborNodeStore();
  const items = requested.map((item, index) => {
    const text = item.text ?? JSON.stringify({ title: `title-${String(index)}` });
    const bytes = new TextEncoder().encode(text);
    const cid = item.cid ?? cidForBlock(bytes, 0x55);
    return { key: item.key, genesis: item.genesis, cid, text, bytes };
  });
  const result = await buildAuthorTree(
    {
      branches: [
        {
          name: publication,
          collections: [
            {
              name: 'posts',
              items: items.map((item) => ({
                key: item.key,
                genesis: item.genesis,
                cid: item.cid,
              })),
            },
          ],
        },
      ],
    },
    store.putNode,
  );
  const branchCid = result.branches[publication].cid;
  const blocks = new Map(store.blocks);
  if (options.includeLeafBlocks !== false) {
    for (const item of items) blocks.set(item.cid, item.bytes);
  }
  const carBytes = assembleCar([branchCid], blocks);
  const record = JSON.stringify({
    format: AUTHOR_TREE_FORMAT,
    root: result.rootCid,
    branches: { [publication]: branchCid },
    updated: '2026-01-01T00:00:00.000Z',
  });
  return { rootCid: result.rootCid, branchCid, carBytes, record, items };
};

const arrayBufferOf = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

let fetchMock: ReturnType<typeof vi.fn>;

const respondWithCar = (bytes: Uint8Array): void => {
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    statusText: 'OK',
    arrayBuffer: () => Promise.resolve(arrayBufferOf(bytes)),
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  vi.mocked(catFile).mockResolvedValue('{"from":"cat"}');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const entryFor = (item: FixtureItem | Fixture['items'][number]): TreeItemEntry => ({
  genesis: item.genesis,
  author: SAFE,
  cid: item.cid ?? '',
});

describe('records module interface id', () => {
  it('matches the selector XOR of IS2SRecordsModuleV0_1', () => {
    const signatures = [
      'NAME()',
      'VERSION()',
      'safe()',
      'moduleKind()',
      'setRecord(string,string)',
      'setRecords(string[],string[])',
      'deleteRecord(string)',
      'getRecord(string)',
      'getRecords(string[])',
      'recordExists(string)',
      'getAllKeys()',
      'getAllRecords()',
      'getRecordCount()',
      'getKeyAtIndex(uint256)',
      'supportsInterface(bytes4)',
    ];
    const interfaceId =
      '0x' +
      (
        signatures
          .map((signature) => parseInt(ethers.utils.id(signature).slice(2, 10), 16))
          .reduce((a, b) => a ^ b, 0) >>> 0
      )
        .toString(16)
        .padStart(8, '0');
    expect(interfaceId).toBe(S2S_RECORDS_MODULE_INTERFACE_ID);
    expect(S2S_RECORDS_MODULE_INTERFACE_ID).not.toBe('0x01ffc9a7');
    expect(AUTHOR_TREE_MIN_ENTRIES).toBe(4);
  });
});

describe('createAuthorTreeLoader — module resolution', () => {
  it('resolves the one enabled records module and reads its tree record', async () => {
    const fixture = await buildFixture([{ key: 'k1', genesis: GENESIS, text: '{"a":1}' }]);
    mockChain({ record: fixture.record });
    respondWithCar(fixture.carBytes);

    const loader = createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS);
    const item = fixture.items[0];
    expect(await loader(entryFor(item))).toBe(item.text);

    expect(vi.mocked(evmRead)).toHaveBeenCalledWith(
      'L2',
      SAFE,
      expect.any(Array),
      'getModulesPaginated',
      [SENTINEL, 100],
      RPCS,
    );
    expect(vi.mocked(evmRead)).toHaveBeenCalledWith(
      'L2',
      RECORDS_MODULE,
      expect.any(Array),
      'supportsInterface',
      [S2S_RECORDS_MODULE_INTERFACE_ID],
      RPCS,
    );
    expect(vi.mocked(evmRead)).toHaveBeenCalledWith(
      'L2',
      RECORDS_MODULE,
      expect.any(Array),
      'getRecord',
      ['tree'],
      RPCS,
    );
  });

  it('fails open on zero enabled modules, zero claimants, ambiguous claimants and a failed read', async () => {
    const fixture = await buildFixture([{ key: 'k1', genesis: GENESIS }]);
    const item = fixture.items[0];
    const entry = entryFor(item);

    mockChain({ enabled: [], record: fixture.record });
    expect(await createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS)(entry)).toBeNull();

    mockChain({
      enabled: [OTHER_MODULE, RECORDS_MODULE],
      recordsModules: [],
      record: fixture.record,
    });
    expect(await createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS)(entry)).toBeNull();

    mockChain({
      enabled: [RECORDS_MODULE, AMBIGUOUS_MODULE],
      recordsModules: [RECORDS_MODULE, AMBIGUOUS_MODULE],
      record: fixture.record,
    });
    expect(await createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS)(entry)).toBeNull();

    mockChain({ failModules: true, record: fixture.record });
    expect(await createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS)(entry)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still resolves when one module probe reverts and another answers', async () => {
    const fixture = await buildFixture([{ key: 'k1', genesis: GENESIS, text: '{"ok":1}' }]);
    mockChain({
      enabled: [OTHER_MODULE, RECORDS_MODULE],
      record: fixture.record,
      supportsThrows: [OTHER_MODULE],
    });
    respondWithCar(fixture.carBytes);

    const loader = createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS);
    expect(await loader(entryFor(fixture.items[0]))).toBe('{"ok":1}');
  });
});

describe('createAuthorTreeLoader — tree record and branch selection', () => {
  it('returns null for a missing/invalid record or a missing publication branch', async () => {
    const fixture = await buildFixture([{ key: 'k1', genesis: GENESIS }]);
    const entry = entryFor(fixture.items[0]);

    mockChain({ failRecord: true, record: fixture.record });
    expect(await createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS)(entry)).toBeNull();

    mockChain({ record: 'not-json' });
    expect(await createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS)(entry)).toBeNull();

    mockChain({ record: JSON.stringify({ format: 'wrong', root: fixture.rootCid, branches: {} }) });
    expect(await createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS)(entry)).toBeNull();

    const recordWithoutPub = JSON.parse(fixture.record) as {
      branches: Record<string, string>;
    };
    recordWithoutPub.branches = {};
    mockChain({ record: JSON.stringify(recordWithoutPub) });
    expect(await createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS)(entry)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('createAuthorTreeLoader — CAR item reads', () => {
  it('serves item text from the branch CAR, matching genesis case-insensitively', async () => {
    const fixture = await buildFixture([
      { key: 'k1', genesis: GENESIS, text: '{"served":"from-car"}' },
    ]);
    mockChain({ record: fixture.record });
    respondWithCar(fixture.carBytes);

    const loader = createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS);
    const item = fixture.items[0];
    const entry: TreeItemEntry = {
      genesis: '0x' + GENESIS.slice(2).toUpperCase(),
      author: SAFE,
      cid: item.cid,
    };

    expect(await loader(entry)).toBe(item.text);
    expect(catFile).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      `${GATEWAY}/api/v0/dag/export?arg=${fixture.branchCid}`,
      expect.objectContaining({ method: 'POST' }),
    );
    const init = fetchMock.mock.calls[0]?.[1] as { signal?: AbortSignal } | undefined;
    expect(init?.signal).toBeDefined();
  });

  it('loads one branch CAR and resolves modules once for multiple entries', async () => {
    const fixture = await buildFixture([
      { key: 'k1', genesis: GENESIS, text: '{"n":1}' },
      { key: 'k2', genesis: OTHER_GENESIS, text: '{"n":2}' },
      { key: 'k3', genesis: '0x' + 'ef'.repeat(32), text: '{"n":3}' },
    ]);
    mockChain({ record: fixture.record });
    respondWithCar(fixture.carBytes);

    const loader = createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS);
    const texts = await Promise.all(fixture.items.map((item) => loader(entryFor(item))));
    expect(texts).toEqual(fixture.items.map((item) => item.text));

    const methods = vi.mocked(evmRead).mock.calls.map((call) => call[3]);
    expect(methods.filter((method) => method === 'getModulesPaginated')).toHaveLength(1);
    expect(methods.filter((method) => method === 'supportsInterface')).toHaveLength(2);
    expect(methods.filter((method) => method === 'getRecord')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(catFile).not.toHaveBeenCalled();
  });

  it('falls back to catFile on stale genesis or cid mismatch', async () => {
    const fixture = await buildFixture([{ key: 'k1', genesis: GENESIS, text: '{"tree":true}' }]);
    mockChain({ record: fixture.record });
    respondWithCar(fixture.carBytes);

    const item = fixture.items[0];
    const wrongGenesis: TreeItemEntry = { genesis: OTHER_GENESIS, author: SAFE, cid: item.cid };
    const wrongCid: TreeItemEntry = {
      genesis: GENESIS,
      author: SAFE,
      cid: cidForBlock(new TextEncoder().encode('other bytes'), 0x55),
    };

    const loader = createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS);
    expect(await loader(wrongGenesis)).toBeNull();
    expect(await loader(wrongCid)).toBeNull();

    expect(await readItemTextWithFallback(wrongGenesis, GATEWAY, loader)).toBe('{"from":"cat"}');
    expect(catFile).toHaveBeenCalledWith(GATEWAY, item.cid);
  });

  it('falls back to catFile when the CAR export or CAR parse fails, and caches the negative load', async () => {
    const fixture = await buildFixture([{ key: 'k1', genesis: GENESIS, text: '{"tree":true}' }]);
    mockChain({ record: fixture.record });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    fetchMock.mockResolvedValue({ ok: false, status: 502, statusText: 'Bad Gateway' });
    const loader = createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS);
    const entry = entryFor(fixture.items[0]);
    expect(await readItemTextWithFallback(entry, GATEWAY, loader)).toBe('{"from":"cat"}');
    expect(await loader(entry)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(catFile).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      arrayBuffer: () => Promise.resolve(arrayBufferOf(new TextEncoder().encode('garbage-car'))),
    });
    const parseLoader = createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS);
    expect(await readItemTextWithFallback(entry, GATEWAY, parseLoader)).toBe('{"from":"cat"}');

    const warnings = warn.mock.calls.map((call) => String(call[0])).join(' ');
    expect(warnings).not.toContain(GATEWAY);
    warn.mockRestore();
  });

  it('decodes item text without TextDecoder', async () => {
    const fixture = await buildFixture([
      { key: 'k1', genesis: GENESIS, text: '{"title":"caf\u00e9"}' },
    ]);
    mockChain({ record: fixture.record });
    respondWithCar(fixture.carBytes);

    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'TextDecoder');
    try {
      Object.defineProperty(globalThis, 'TextDecoder', { configurable: true, value: undefined });
      const loader = createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS);
      expect(await loader(entryFor(fixture.items[0]))).toBe(fixture.items[0].text);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'TextDecoder', descriptor);
      else Reflect.deleteProperty(globalThis, 'TextDecoder');
    }
  });

  it('falls back to catFile when the item block is absent from the CAR', async () => {
    const fixture = await buildFixture([{ key: 'k1', genesis: GENESIS, text: '{"tree":true}' }], {
      includeLeafBlocks: false,
    });
    mockChain({ record: fixture.record });
    respondWithCar(fixture.carBytes);

    const loader = createAuthorTreeLoader(PUBLICATION, GATEWAY, RPCS);
    const entry = entryFor(fixture.items[0]);
    expect(await loader(entry)).toBeNull();
    expect(await readItemTextWithFallback(entry, GATEWAY, loader)).toBe('{"from":"cat"}');
  });
});

describe('readItemTextWithFallback', () => {
  it('uses catFile when no loader is given, or when the loader returns null or throws', async () => {
    const entry: TreeItemEntry = { genesis: GENESIS, author: SAFE, cid: 'bafycid' };

    expect(await readItemTextWithFallback(entry, GATEWAY)).toBe('{"from":"cat"}');
    expect(await readItemTextWithFallback(entry, GATEWAY, () => Promise.resolve(null))).toBe(
      '{"from":"cat"}',
    );
    expect(
      await readItemTextWithFallback(entry, GATEWAY, () =>
        Promise.reject(new Error('loader failed')),
      ),
    ).toBe('{"from":"cat"}');
    expect(
      await readItemTextWithFallback(entry, GATEWAY, () => Promise.resolve('{"preloaded":true}')),
    ).toBe('{"preloaded":true}');
  });
});
