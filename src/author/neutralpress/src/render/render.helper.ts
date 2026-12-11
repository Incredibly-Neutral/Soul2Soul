/**
 * Render pipeline helpers for neutralpress — extracted from the old
 * MainController monolith (main.ctrlr.ts).
 *
 * `renderCalls` drives the shared Lit render pipeline
 * (`renderwithLitActions`): prep → render → EVM update. It is the single
 * place neutralpress talks to the render sequence, and the only place that
 * knows how to translate a render result into preview/prod notice links.
 *
 * The optional `remove` parameter threads revocation removals into the update
 * Lit action (see publication/revoke.ts): the update action's existing
 * `remove[]` handling (gated by `verifyRevocable`, which requires the item's
 * deal to already be retracted on-chain) deletes the path from the published
 * tree so a revoked item actually disappears from the rendered site.
 */
import { Notice } from 'obsidian';
import {
	backupRenderCids,
	pagePathFor,
	renderwithLitActions,
	toPreviewLabel,
	runFilecoinLeg,
} from '@s2s/soul2soul-shared';
import type { RenderDurabilityEnvelope, RenderRpcs } from '@s2s/soul2soul-shared';
import type { IMainController } from '../main.ctrlr';
import { ipfsFromSettings, kuboBaseUrl } from '../publication/filecoin';
import { subdomainOf } from '../content/ens-tags';

/** A path to remove from the published tree during an EVM update. */
export interface RemoveEntry {
	path: string;
	replacedBy?: string;
}

/**
 * Build the DRPC RPC endpoints for the render pipeline.
 *
 * One endpoint per chain: the plugin's `rpc_key` is the DRPC API key, and the
 * render pipeline's failover loop iterates whatever is in these arrays, so a
 * single entry means "DRPC or nothing". Fallback providers (public RPCs,
 * Alchemy) are deliberately not wired in yet — see shared's
 * `buildFallbackRpcs`, which is the eventual home for this. Keeping the
 * endpoint construction local for now avoids a shared-land change.
 */
export function buildRpcEndpoints(main: IMainController): RenderRpcs {
	const rpcKey = main.oxo.ctrlr.plugin.settings.rpc_key;
	return {
		L1: [`https://lb.drpc.live/ethereum/${rpcKey}`],
		L2: [`https://lb.drpc.live/base/${rpcKey}`],
	};
}

// `pagePathFor` (CID-aware render-path normalisation) lives in shared now —
// `shared/src/authoring/links.ts`. Re-exported so existing importers of this
// module keep working.
export { pagePathFor };

/**
 * Back up every CID a publish render produced: the site root and the archive
 * pointer the maintain-cache action moved to. Both are CIDs a reader fetches,
 * so both get Filebase + Pinata + Filecoin (the archive is not exempt, and a
 * kubo-only snapshot is the 502 public routing sees). Fire-and-forget, publish
 * only; a failed envelope carries only its archive.
 */
function backupRender(
	main: IMainController,
	publication: string,
	res: RenderDurabilityEnvelope,
): void {
	const ipfs = ipfsFromSettings(main);
	backupRenderCids(ipfs, res, {
		filecoin: (cid) =>
			runFilecoinLeg(
				cid === res.cid ? 'render-root' : 'render-archive',
				async () => {
					// Same guard as publish.ts: with no initialised FilecoinController
					// (missing/expired session-key.json) this leg would fail silently;
					// runFilecoinLeg logs started/ok/failed + time-boxes hangs.
					const storage = main.oxo?.ctrlr?.storage;
					if (!storage) {
						throw new Error(
							'Filecoin storage not initialised (is session-key.json present in the 0xobsidian plugin folder?)',
						);
					}
					const pubAddress = await main
						.getInitializedService(subdomainOf(publication))
						.then((s) => s.getMultiSig());
					const authorEoa = main.oxo.ctrlr.user?.eoa;
					return storage.uploadTree(
						cid,
						kuboBaseUrl(main),
						[pubAddress, authorEoa].filter(Boolean),
						cid === res.cid ? 'render-root' : 'render-archive',
					);
				},
				{
					onFailure: (msg) => new Notice(`⚠️ Filecoin backup failed: ${msg}`),
				},
			),
		onWarn: (message) => {
			console.warn(`[durability] ${message}`);
			new Notice(`⚠️ ${message}`);
		},
	});
}
/**
 * Run the full render pipeline (prep → render → EVM update) for a publication.
 *
 * @param publication ENS name of the publication being rendered.
 * @param streamIds  genesis ids to render as jobs.
 * @param lit_usage_key Lit usage key for the action run.
 * @param publish     true → live prod update; false → preview render.
 * @param remove      optional paths to delete from the published tree during
 *                    the update (revocations). Additive — safe default `[]`.
 */
export async function renderCalls(
	main: IMainController,
	publication: string,
	streamIds: string[],
	lit_usage_key: string,
	publish: boolean,
	remove?: RemoveEntry[],
) {
	console.log(
		`Starting render process for publication ${publication} with ${streamIds.length} stream IDs`,
	);

	try {
		if (main.notice) main.notice.setMessage('4/5 Rendering ...');

		console.log(publication);

		// move outside
		// A Safe signature over hashMessage('lit actions auth'): the BASE account
		// signs as the author Safe and the action verifies ERC-1271.
		const baseAccount = main.oxo.ctrlr.account['BASE'];
		const signature = await baseAccount.signMessage('lit actions auth');
		const rpcs = buildRpcEndpoints(main);
		const kuboToken = main.oxo?.settings?.kubo_token;
		const res: any = await renderwithLitActions(
			publish ? 'publish' : 'dev',
			main.oxo.ctrlr.lit,
			signature,
			lit_usage_key,
			main.protocolInfo,
			main.notice,
			baseAccount.address, // the Safe whose isValidSignature the action calls
			publication,
			streamIds,
			undefined,
			rpcs,
			undefined,
			remove,
			undefined, // reset
			kuboToken ? `Bearer ${kuboToken}` : undefined, // _ipfsGatewayAuth
			undefined, // revokeIds
			'erc1271', // the signature is the Safe's, not an EOA recovery
		);

		console.log({ RES: res });

		// A failed update envelope still names the root an earlier batch wrote:
		// the domain serves that tree, but it is not the publish the caller asked
		// for. Fail here, before any pin, before any link, so the catch reports the
		// real cause and the archive-cache mirror still runs. Mirroring only the
		// archive is the catch's job; the partial tree is never pinned.
		if (res.success === false) {
			const failure = new Error(
				`render envelope reported failure: ${res.error ?? 'no error detail'}${
					res.cid ? ` (partial root ${res.cid})` : ''
				}`,
			);
			// The catch backs up the archive pointer even when the publish died
			// after moving it. Carry the fragment across the synthetic throw.
			(failure as Error & { maintainCache?: unknown }).maintainCache = res.maintainCache;
			throw failure;
		}

		if (main.notice) main.notice.setMessage('5/5 Pinning ...');

		if (res.cid) {
			// Mirroring is publish-only: preview renders get NO mirroring at all
			// (no filebase/pinata pins, no filecoin). The rendered site root is
			// mirrored only on the real publish path — kubo + filebase + pinata +
			// filecoin (max 4-way) via the shared backupToProviders (SPEC-00
			// §3.2: IPFS pinning + Filecoin hot-storage). Fire-and-forget and
			// never throws into renderCalls.
			if (publish) backupRender(main, publication, res);
		}

		// do i want to unpin deprecated html ?

		if (main.notice) main.notice.hide();

		const _link = (text: string, url: string) => {
			const fragment = document.createDocumentFragment();

			const link = fragment.createEl('a', { text, href: url });
			link.addEventListener('click', (e) => {
				e.preventDefault();
				window.open(url, '_blank');
			});
			fragment.createEl('br');

			return fragment;
		};

		const v1Label = toPreviewLabel(res.cid);
		const pagePath = (p: string) => pagePathFor(p, res.cid);

		// Preview link — root CID (full site)
		const rootLink = _link(
			`${v1Label}.preview → site root`,
			`https://${v1Label}.preview.transport-union.dev/`,
		);
		// Preview link — published page
		const pageLink = _link(
			`${v1Label}.preview${pagePath(res.path)} → published`,
			`https://${v1Label}.preview.transport-union.dev${pagePath(res.path)}`,
		);

		const previewNotice = new Notice('', 0);
		previewNotice.noticeEl.appendChild(pageLink);
		previewNotice.noticeEl.appendChild(rootLink);

		console.log(`preview root: https://${v1Label}.preview.transport-union.dev/`);
		console.log(
			`preview page: https://${v1Label}.preview.transport-union.dev${pagePath(res.path)}`,
		);
		if (publish) {
			const prodRootLink = _link(`${publication} → root`, `https://${publication}.link/`);
			const prodPageLink = _link(
				`${publication}${pagePath(res.path)} → published`,
				`https://${publication}.link${pagePath(res.path)}`,
			);
			const prodNotice = new Notice('', 0);
			prodNotice.noticeEl.appendChild(prodPageLink);
			prodNotice.noticeEl.appendChild(prodRootLink);
			console.log(`prod root: https://${publication}.link/`);
			console.log(`prod page: https://${publication}.link${pagePath(res.path)}`);
		}
	} catch (error: any) {
		console.error(`Error during render process for ${publication}:`, error);
		// The render died after the archive was already uploaded and the pointer
		// moved to it. Mirror that CID anyway: kubo alone is not a provider a
		// reader can resolve through public routing, and the pointer now names it.
		if (publish) {
			try {
				backupRender(main, publication, {
					maintainCache: error?.maintainCache,
				});
			} catch (backupError) {
				console.error('archive backup skipped (no ipfs settings):', backupError);
			}
		}
		throw new Error(`Render process failed: ${error.message}`);
	}
}
