// ── Post-render durability ─────────────────────────────────────────────────
// Every CID a render produced is backed up at Filebase, Pinata and Filecoin
// after the render returns. The site root and the content-cache archive are
// the same kind of target: the archive pointer names a CID a reader fetches
// like any other, so it is not exempt from the Filecoin leg.
//
// The Filecoin leg is injected because its CAR source differs by runtime
// (browser FilecoinStorage vs the node adapter), and the render envelope is
// taken structurally so both the success result and a failed render's
// `maintainCache` fragment can be passed.

import type { S2SIPFSMethods } from '../ipfs/index.js';

/** The slice of the render envelope durability needs. */
export interface RenderDurabilityEnvelope {
  cid?: string | null;
  maintainCache?: { data?: { cid?: string | null } | null } | null;
}

/** The IPFS surface the helper needs (one method, not the whole client). */
export type RenderDurabilityIpfs = Pick<S2SIPFSMethods, 'backupToProviders'>;

export interface BackupRenderCidsOptions {
  /** Environment-supplied Filecoin leg (CAR builder differs browser/node). */
  filecoin?: (cid: string) => Promise<unknown>;
  /** Non-blocking warning sink; defaults to console.warn. */
  onWarn?: (message: string) => void;
}

/**
 * Back up the site root and the archive CID from a render envelope, once per
 * distinct CID. Fire-and-forget: returns immediately, never throws, and logs a
 * warning when a provider leg fails. Callers gate on the publish path — a
 * preview/dev render produces CIDs nobody asked to keep.
 */
export function backupRenderCids(
  ipfs: RenderDurabilityIpfs,
  res: RenderDurabilityEnvelope | null | undefined,
  options: BackupRenderCidsOptions = {},
): void {
  const root = typeof res?.cid === 'string' && res.cid !== '' ? res.cid : undefined;
  const archiveCid = res?.maintainCache?.data?.cid;
  const archive =
    typeof archiveCid === 'string' && archiveCid !== '' ? archiveCid : undefined;

  const targets: { cid: string; role: 'site root' | 'archive' }[] = [];
  if (root) targets.push({ cid: root, role: 'site root' });
  if (archive && archive !== root) targets.push({ cid: archive, role: 'archive' });
  if (targets.length === 0) return;

  const warn =
    options.onWarn ??
    ((message: string) => {
      console.warn(`[durability] ${message}`);
    });

  for (const { cid, role } of targets) {
    void (async () => {
      try {
        const result = await ipfs.backupToProviders(cid, {
          ...(options.filecoin
            ? {
                filecoin: options.filecoin,
                onFilecoinMismatch: (rootCid: string) => {
                  warn(
                    `${role} CID mismatch: kubo ${cid.slice(0, 12)}… ≠ filecoin ${rootCid.slice(0, 12)}…`,
                  );
                },
              }
            : {}),
        });

        const failed: string[] = [];
        if (!result.filebase) failed.push('filebase');
        if (!result.pinata) failed.push('pinata');
        if (options.filecoin && result.filecoin !== 'ok') failed.push(`filecoin (${result.filecoin})`);
        if (failed.length > 0) {
          warn(`${role} ${cid.slice(0, 12)}… was not backed up at ${failed.join(', ')}`);
        }
      } catch (error) {
        warn(
          `${role} ${cid.slice(0, 12)}… backup failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    })();
  }
}
