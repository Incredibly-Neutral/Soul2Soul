// ============================================================================
// `scheduleDurability` — the shared fire-and-forget backup seam.
//
// No provider writes the bytes: a fake `backupToProviders` records the options
// the helper hands it. The tests pin the provider list and the rule that a
// missing publication skips only the Filecoin leg.
// ============================================================================

import type { Address } from 'viem';
import { describe, expect, it, vi } from 'vitest';

import { scheduleDurability } from '../src/core/durability';
import type { CliConfig } from '../src/core/config';
import type { CliContext } from '../src/core/context';
import type { CliOut } from '../src/lib/out';

const SAFE = '0x934E20411C9E8E92946BD8786D7c3E5bC4DB1387' as Address;

function context(backup: ReturnType<typeof vi.fn>, warnings: string[]): CliContext {
  return {
    config: { filecoin: { privateKey: '0xkey' } } as unknown as CliConfig,
    out: {
      json: false,
      log: () => undefined,
      warn: (message: string) => warnings.push(message),
      result: () => undefined,
    } as unknown as CliOut,
    ipfs: { backupToProviders: backup },
  } as unknown as CliContext;
}

describe('scheduleDurability', () => {
  it('pins Filebase and Pinata and runs the Filecoin leg when a publication is known', async () => {
    const warnings: string[] = [];
    const backup = vi.fn().mockResolvedValue({ filebase: true, pinata: true, filecoin: 'ok' });
    const ctx = context(backup, warnings);

    scheduleDurability(ctx, 'my.soul2soul.eth', { a: 1 }, 'bafycid', SAFE);
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));

    const opts = backup.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(backup.mock.calls[0]?.[0]).toBe('bafycid');
    expect(opts.providers).toEqual(['filebase', 'pinata']);
    expect(typeof opts.filecoin).toBe('function');
    expect(warnings).toEqual([]);
  });

  it('skips only the Filecoin leg when publication is null', async () => {
    const warnings: string[] = [];
    const backup = vi.fn().mockResolvedValue({ filebase: true, pinata: true, filecoin: 'skipped' });
    const ctx = context(backup, warnings);

    scheduleDurability(ctx, null, { a: 1 }, 'bafycid', SAFE);
    await vi.waitFor(() => expect(backup).toHaveBeenCalledTimes(1));

    const opts = backup.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(opts.providers).toEqual(['filebase', 'pinata']);
    expect(opts.filecoin).toBeUndefined();
    expect(warnings).toEqual([]);
  });
});
