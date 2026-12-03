// Post-render durability glue for the admin app.
//
// Every publish render the app runs — a bulk/row publish in the deals tab or a
// website-tree reset — produces a site root and may produce a content-cache
// archive. Both are CIDs a reader resolves, so both get the shared
// Filebase + Pinata + Filecoin treatment. This module only translates the
// app's booted services into the shared helper's inputs; the policy (dedupe,
// fire-and-forget, warnings) lives in `backupRenderCids`.

import {
  S2SIPFSMethods,
  backupRenderCids,
  type RenderDurabilityEnvelope,
} from '@s2s/soul2soul-shared';
import type { FilecoinStorage } from '@s2s/soul2soul-shared/filecoin';

export interface SafeAppRenderDurabilityConfig {
  /** The app's booted Filecoin storage; absent means pins only. */
  storage?: FilecoinStorage;
  gateway: string;
  publicationAddress: string;
  pinataJwt: string;
  pinataGateway: string;
  filebaseToken: string;
  kuboToken: string;
  /** Optional sink so each tab keeps its own log prefix. */
  onWarn?: (message: string) => void;
}

/**
 * Back up the CIDs a publish render produced. Fire-and-forget: returns
 * immediately, never throws into the caller, and warns when a provider leg
 * fails or Filecoin storage has not loaded.
 */
export function backupSafeAppRender(
  config: SafeAppRenderDurabilityConfig,
  result: RenderDurabilityEnvelope | null | undefined,
): void {
  if (!result) return;

  const warn =
    config.onWarn ??
    ((message: string) => {
      console.warn('[durability]', message);
    });
  const storage = config.storage;
  const ipfs = new S2SIPFSMethods(
    config.gateway,
    config.pinataJwt,
    config.pinataGateway,
    config.filebaseToken,
    config.kuboToken,
  );

  if (!storage) {
    warn('Filecoin storage not initialised — backing up Pinata/Filebase only');
  }

  backupRenderCids(ipfs, result, {
    ...(storage
      ? {
          filecoin: async (cid: string) => {
            // Export the exact DAG the Kubo root names, so the Filecoin CAR
            // root matches the CID. uploadTree retries provider pairs until at
            // least two copies are committed.
            const carBytes = await ipfs.dagExport(cid);
            const kind = cid === result.cid ? 'render-root' : 'render-archive';
            return storage.uploadTree(
              carBytes,
              [config.publicationAddress].filter(Boolean),
              kind,
            );
          },
        }
      : {}),
    onWarn: warn,
  });
}
