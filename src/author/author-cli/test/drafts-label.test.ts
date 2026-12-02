// ============================================================================
// `s2s drafts label` — the backfill for a manuscript's public title.
//
// The module and the Safe are faked at the command's own seam; the label write's
// owners read and send are replaced, so what is under test is the decision: a
// V1 module is skipped, a multisig proposes instead of sending, the contract's
// own refusal is surfaced, and the cap is applied before any chain call.
// ============================================================================

import type { Address, Hex } from 'viem';
import { describe, expect, it, vi } from 'vitest';

import { toBytes32Id } from '@s2s/soul2soul-shared';

import { runDraftsLabel } from '../src/commands/drafts-label';
import type { CliContext } from '../src/core/context';
import type { DraftsSeam } from '../src/core/drafts';
import { CliError, UsageError } from '../src/lib/errors';
import { successEnvelope, type CliOut } from '../src/lib/out';

const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;
const EOA = '0x1111111111111111111111111111111111111111' as Address;
const OTHER = '0x2222222222222222222222222222222222222222' as Address;
const MODULE = '0x0000000000000000000000000000000000000011' as Address;
const FACTORY = '0xC70eEA1E873DDa4D260f080e3b1698fBC8BD9f2E' as Address;
const RPC = 'http://127.0.0.1:8545';
const GENESIS: Hex = `0x${'ab'.repeat(32)}`;

interface Captured {
  out: CliOut;
  results: Record<string, unknown>[];
  human: string[];
  warnings: string[];
}

function capture(): Captured {
  const results: Record<string, unknown>[] = [];
  const human: string[] = [];
  const warnings: string[] = [];
  const out: CliOut = {
    json: false,
    log: () => undefined,
    warn: (message: string) => warnings.push(message),
    result: (data: unknown, text?: string) => {
      results.push(data as Record<string, unknown>);
      if (text !== undefined) human.push(text);
    },
  };
  return { out, results, human, warnings };
}

function context(out: CliOut): CliContext {
  return {
    out,
    config: { author: { name: 'zomi' }, contracts: {} },
    rpcs: { L1: [], L2: [RPC] },
    eoaAddress: EOA,
  } as unknown as CliContext;
}

/** A seam that answers `labelOf`; a V1 module answers null instead. */
function seam(label: string | null): DraftsSeam {
  return {
    readEnabled: () =>
      Promise.resolve({
        modules: [],
        byRole: { drafts: [], ownerHistory: [] },
        drafts: null,
        ownerHistory: null,
      }),
    readModuleSafe: () => Promise.resolve(null),
    readFactory: () =>
      Promise.resolve({ factory: FACTORY, drafts: null, ownerHistory: null, guard: null }),
    readCount: () => Promise.resolve(0n),
    readPage: () => Promise.resolve([]),
    readVersionCount: () => Promise.resolve(0n),
    readLabel: () => Promise.resolve(label),
  };
}

const soleOwner = () => Promise.resolve({ owners: [EOA], threshold: 1 });
const multisig = () => Promise.resolve({ owners: [EOA, OTHER], threshold: 2 });
const deployed = () => Promise.resolve({ address: SAFE, deployed: true });
const base = {
  module: { address: MODULE, source: 'enabled' as const, onEnabledList: true },
  safeState: deployed,
};

describe('runDraftsLabel', () => {
  it('sends setLabel with the V2 ABI, trimmed, after the module answers', async () => {
    const cap = capture();
    const send = vi.fn(() => Promise.resolve('0x' + '33'.repeat(32)));
    const simulate = vi.fn(() => Promise.resolve());

    const result = await runDraftsLabel(context(cap.out), GENESIS, '  A field guide  ', {
      ...base,
      seam: seam(''),
      readOwners: soleOwner,
      simulate,
      send,
    });

    expect(result.state).toBe('written');
    expect(result.label).toBe('A field guide');
    expect(send).toHaveBeenCalledWith(expect.anything(), {
      module: MODULE,
      safe: SAFE,
      genesis: GENESIS,
      id: toBytes32Id(GENESIS),
      label: 'A field guide',
    });
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(successEnvelope(cap.results[0])).toMatchObject({
      action: 'drafts.label',
      state: 'written',
      txHash: '0x' + '33'.repeat(32),
    });
    expect(cap.warnings).toEqual([]);
  });

  it('skips a V1 module with one warning and sends nothing', async () => {
    const cap = capture();
    const send = vi.fn(() => Promise.resolve('0x' + '33'.repeat(32)));

    const result = await runDraftsLabel(context(cap.out), GENESIS, 'Hello', {
      ...base,
      seam: seam(null),
      readOwners: soleOwner,
      send,
    });

    expect(result.state).toBe('skipped');
    expect(result.note).toBe('v1');
    expect(send).not.toHaveBeenCalled();
    expect(cap.warnings).toEqual([expect.stringContaining('needs the V2 upgrade')]);
  });

  it('proposes the self-call on a multisig instead of sending it', async () => {
    const cap = capture();
    const send = vi.fn(() => Promise.resolve('0x' + '33'.repeat(32)));

    const result = await runDraftsLabel(context(cap.out), GENESIS, 'Hello', {
      ...base,
      seam: seam(''),
      readOwners: multisig,
      simulate: () => Promise.resolve(),
      send,
    });

    expect(result.state).toBe('pending-safe');
    expect(result.safeTx?.to).toBe(MODULE);
    expect(result.safeTx?.data).toMatch(/^0x/);
    expect(send).not.toHaveBeenCalled();
    expect(cap.human[0]).toContain('pending-safe');
  });

  it('surfaces the module’s own refusal for an unknown genesis', async () => {
    const cap = capture();

    const error = await runDraftsLabel(context(cap.out), GENESIS, 'Hello', {
      ...base,
      seam: seam(''),
      readOwners: soleOwner,
      simulate: () => {
        throw new CliError(
          `the drafts module ${MODULE} refused the label for ${GENESIS} — UnknownGenesis(${GENESIS})`,
          1,
          'drafts_label_refused',
        );
      },
      send: vi.fn(),
    }).catch((err: unknown) => err);

    expect((error as CliError).code).toBe('drafts_label_refused');
    expect((error as Error).message).toContain('UnknownGenesis');
    expect(cap.results).toEqual([]);
  });

  it('refuses a label over 128 bytes before touching the chain', async () => {
    const cap = capture();
    const send = vi.fn();
    const readLabel = vi.fn();

    const error = await runDraftsLabel(context(cap.out), GENESIS, 'x'.repeat(129), {
      ...base,
      seam: { ...seam(''), readLabel },
      send,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(UsageError);
    expect((error as Error).message).toContain('128 bytes');
    expect(readLabel).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses an empty label before touching the chain', async () => {
    const cap = capture();
    const readLabel = vi.fn();

    const error = await runDraftsLabel(context(cap.out), GENESIS, '   ', {
      ...base,
      seam: { ...seam(''), readLabel },
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(UsageError);
    expect((error as Error).message).toContain('empty');
    expect(readLabel).not.toHaveBeenCalled();
  });

  it('names the module it would have written to in the result', async () => {
    const cap = capture();
    const result = await runDraftsLabel(context(cap.out), GENESIS, 'Hello', {
      ...base,
      seam: seam(''),
      readOwners: soleOwner,
      simulate: () => Promise.resolve(),
      send: () => Promise.resolve('0x' + '44'.repeat(32)),
    });

    expect(result).toMatchObject({
      action: 'drafts.label',
      author: 'zomi',
      safe: SAFE,
      module: MODULE,
      genesis: GENESIS,
      label: 'Hello',
      state: 'written',
    });
  });
});
