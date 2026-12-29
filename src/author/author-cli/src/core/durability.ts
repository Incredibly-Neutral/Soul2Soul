// ============================================================================
// Durability — fire-and-forget provider backups for uploaded CIDs.
//
// Shared by the author write path (`authorWrite`) and the author tree
// (`addTreeNotes`): Kubo already has the bytes, and this schedules the same
// CID at Filebase and Pinata, plus Filecoin hot storage when configured. It is
// fired after the upload and never awaited, so a slow or failing provider
// becomes a stderr warning and never fails the command or the record write.
// ============================================================================

import { runFilecoinLeg } from '@s2s/soul2soul-shared';
import type { Address } from 'viem';

import { createFilecoinStorage } from '../adapters/filecoin';
import type { CliContext } from './context';
import { PublicationService } from './service';

/**
 * Fire-and-forget 4-way backup: Kubo (done by the caller) + Filebase + Pinata
 * remote pins + Filecoin hot-storage leg. `publication` is the Filecoin piece's
 * publication attribution; null skips only the Filecoin leg, leaving Filebase
 * and Pinata running. Failures are surfaced as warnings on stderr — never
 * fatal to the command.
 */
export function scheduleDurability(
  ctx: CliContext,
  publication: string | null,
  contentItem: unknown,
  kuboCid: string,
  /** The author Safe — the Filecoin piece's author attribution, not the EOA. */
  authorSafe: Address,
): void {
  void (async () => {
    try {
      // A Filecoin leg that cannot init is not a failure to report on every
      // upload: with neither a session key nor a signer key the leg would
      // start, throw 'not configured' and warn — three lines of noise about a
      // feature the operator has not enabled. Skip the leg entirely instead;
      // `backupToProviders` then reports 'skipped'. No publication means there
      // is nothing to attribute the Filecoin piece to, so skip only that leg.
      const filecoinConfigured = Boolean(
        ctx.config.filecoin.sessionKeyFile || ctx.config.filecoin.privateKey,
      );
      const filecoinEnabled = filecoinConfigured && publication !== null;
      const result = await ctx.ipfs.backupToProviders(kuboCid, {
        providers: ['filebase', 'pinata'],
        ...(filecoinEnabled
          ? {
              filecoin: (_cid: string) =>
                runFilecoinLeg(
                  'article',
                  async () => {
                    const storage = await createFilecoinStorage(ctx.config);
                    if (!storage) {
                      throw new Error('Filecoin storage not initialised');
                    }
                    // The Filecoin CAR is keyed by the publication's Safe, so this is
                    // the one durability leg that needs on-chain resolution. Resolve
                    // it here (not up front) so an upload to a publication that does
                    // not exist yet still completes its pins.
                    const service = await PublicationService.init(
                      {
                        l1: ctx.l1,
                        l2: ctx.l2,
                        l2Runner: ctx.l2Runner,
                        ensRegistry: ctx.ensRegistry,
                        ipfs: ctx.ipfs,
                      },
                      publication,
                    );
                    return storage.uploadJson(
                      contentItem,
                      // Both identities, and both Safes: the piece is attributed to the
                      // publication and to the author — never to the signing EOA.
                      [service.getMultiSig(), authorSafe],
                      'article',
                    );
                  },
                  {
                    onFailure: (message) => {
                      ctx.out.warn(`Filecoin backup failed: ${message}`);
                    },
                  },
                ),
            }
          : {}),
        onFilecoinMismatch: (rootCid) => {
          ctx.out.warn(
            `Filecoin CID mismatch: kubo ${kuboCid.slice(0, 12)}… ≠ filecoin ${rootCid.slice(0, 12)}…`,
          );
        },
      });
      if (!result.filebase && !result.pinata && result.filecoin !== 'ok') {
        ctx.out.warn('no backup provider confirmed the content');
      }
    } catch (err) {
      ctx.out.warn(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();
}
