// s2s-records-tab.ts
import { LitElement, html, css } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { ConfigBuilder, AssetsBuilder, S2SIPFSMethods } from '@s2s/soul2soul-shared/safe-app';
import { SafeIntegration } from '../lib/safe-integration.js';
import { ProtocolIntegration } from '../lib/protocol-integration.js';
import { store, OnChainRecord } from '../state/index.js';
import { tableStyles } from '@/styles/table-styles.js';
import { buttonStyles } from '@/styles/button-styles.js';
import { LitService } from '@s2s/soul2soul-shared/safe-app';
import { pinCidFromRemote, renderwithLitActions } from '@s2s/soul2soul-shared';
import { sectionStyles } from '@/styles/section-styles.js';
import { typograhyStyles } from '@/styles/typography-styles.js';
import { ICON_SIZE, ICON_SIZE_LARGE, ICON_WEIGHT } from '@/components/icon.js';
import './s2s-sliding-add-button.js';
import { FilecoinStorage } from '@s2s/soul2soul-shared/filecoin';
import { browserFilecoinBuilder } from '@s2s/soul2soul-shared/filecoin/car-builder/browser';
import { ethers } from 'ethers';
import { evmRead } from '../lib/evm.js';
import { maybeVerifyDomainOwnership, DOMAIN_VALIDATION_CONFIG } from '../lib/domain-validation.js';

/**
 * Which half of `updateConfig()` failed. It builds the assets/config DAGs and
 * proposes the `config` record in one call, so a bare rejection says nothing
 * about the stage. Tagging it lets the host report the actual failure instead of
 * a message that hedges both ("Building the configuration failed" for what was
 * really a rejected Safe proposal).
 */
export type ConfigStepStage = 'build' | 'propose';

/**
 * Re-throw an `updateConfig()` failure with its stage attached.
 *
 * The original error is preserved as `cause` and its message (and name) are
 * copied onto the returned error, so nothing is lost: callers that print or
 * match the message keep working, and `stage` is additive.
 */
function withStage(err: unknown, stage: ConfigStepStage): Error {
  const message = err instanceof Error ? err.message : String(err);
  // ES2022: second argument keeps the original reachable for debugging.
  const tagged = new Error(message, { cause: err });
  if (err instanceof Error) tagged.name = err.name;
  (tagged as Error & { stage?: ConfigStepStage }).stage = stage;
  return tagged;
}

/**
 * How long the propose stage waits for the Safe app to answer.
 *
 * `@safe-global/safe-apps-sdk`'s `txs.send` posts to the parent and awaits a
 * response keyed by message id with no timeout of its own, so a Safe dialog
 * that dies (app.safe.global's "Error loading preview" leaves it unusable)
 * would hang the caller forever: no error, no Retry, reload-or-nothing.
 */
const PROPOSE_TIMEOUT_MS = 5 * 60_000;

/** The stage of an `updateConfig()` failure, or null if it was not tagged. */
export function configFailureStage(err: unknown): ConfigStepStage | null {
  const stage = (err as { stage?: unknown } | null)?.stage;
  return stage === 'build' || stage === 'propose' ? stage : null;
}

@customElement('s2s-records-tab')
export class S2SRecordsTab extends LitElement {
  @property({ attribute: false }) safeIntegration!: SafeIntegration;
  @property({ attribute: false }) protocolIntegration!: ProtocolIntegration;
  @property({ attribute: false }) lit!: LitService;
  @property({ attribute: false }) storage!: FilecoinStorage;

  @state() private fetching = false;
  @state() private searchTerm = '';
  @state() private editingKey: string | null = null;
  /** Keys that were changed by the last updateConfig call — gets a yellow highlight. */
  private changedKeys: Set<string> = new Set();
  private storageItems: Array<{
    pieceCid: string;
    rootCid: string | null;
    dataSetId: string;
    provider: string;
    attributed: boolean;
  }> = [];
  @state() private loadingStorage = false;
  /** The publication's ENS write-target aliases, read from the on-chain
   *  config. Empty when no custom write-targets are set (default subdomain
   *  write target). A legacy `domain`-only config is surfaced as a
   *  single-element alias list. */
  @state() private aliases: string[] = [];
  /** The publication's `config` record CID **as known from the chain**. Null
   *  when the chain has no config yet (a queued-but-unexecuted proposal does
   *  not show up there).
   *
   *  This is only half of the first-config gate: the store is "chain ∪
   *  proposed" (see firstConfigGate), and it — not this instance-scoped read —
   *  is what survives a tab switch. */
  @state() private chainConfigCid: string | null = null;
  /** True once the config record has been resolved from the chain, so the
   *  first-config action is never offered before we know whether one exists. */
  @state() private configRecordKnown = false;
  /** True while a first-config build is in flight — guards the entry point so
   *  a double click cannot queue two `config` Safe proposals. */
  @state() private buildingConfig = false;
  private unsubscribers: Array<() => void> = [];

  static styles = [
    typograhyStyles,
    sectionStyles,
    tableStyles,
    buttonStyles,
    css`
      :host {
        display: block;
        padding: 2rem 0;
        background: var(--gray-900);
      }

      .table {
        grid-template-columns: 1fr 3fr auto;
      }

      .record-value-input {
        width: 100%;
        font-family: 'Monaco', 'Menlo', monospace;
        font-size: 0.875rem;
        padding: 0.5rem;
        border-radius: 0.375rem;
        box-sizing: border-box;
      }

      .empty-state {
        text-align: center;
        padding: 3rem;
        color: #6b7280;
      }

      .loading {
        text-align: center;
        padding: 3rem;
        color: #6b7280;
      }

      .storage-link {
        color: var(--blue-400);
        text-decoration: none;
        font-size: 0.75rem;
      }

      .storage-link:hover {
        text-decoration: underline;
      }

      .storage-link-unattributed {
        color: var(--gray-600);
        font-size: 0.75rem;
      }

      .record-changed {
        background: rgba(238, 181, 29, 0.15);
        border-left: 3px solid var(--color-yellow);
      }

      .domain-current {
        color: var(--gray-50);
        font-size: 0.875rem;
        margin: 0.5rem 0 0;
      }
      .domain-current code {
        color: var(--blue-400);
        font-family: 'Monaco', 'Menlo', monospace;
      }
      .domain-hint {
        color: var(--gray-500);
        font-size: 0.75rem;
        margin: 0.375rem 0 0;
      }

      .alias-pills {
        display: flex;
        flex-wrap: wrap;
        gap: 0.5rem;
        margin-top: 0.75rem;
      }

      .alias-pill {
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
        padding: 0.25rem 0.75rem;
        border-radius: 999px;
        background: var(--gray-800);
        border: 1px solid var(--gray-600);
        color: var(--gray-50);
        font-family: var(--font-mono);
        font-size: 0.85rem;
      }

      .alias-pill__remove {
        display: inline-flex;
        align-items: center;
        padding: 0;
        margin: 0;
        background: transparent;
        border: none;
        color: var(--gray-400);
        cursor: pointer;
      }

      .alias-pill__remove:hover {
        color: var(--color-red);
      }
    `,
  ];

  connectedCallback() {
    super.connectedCallback();
    console.count('connect');
    this.unsubscribers.forEach((fn) => fn());
    this.unsubscribers = [store.subscribeToRecords(() => this.requestUpdate())];

    // Only hit the chain if we have nothing cached.
    // On a remount the store is still populated, so we skip the
    // setAllRecords() that was re-triggering everything.
    if (!store.getAllRecords()) {
      void this.loadRecords();
    } else {
      // Store is already populated from app-boot fetchFreshData(); this tab
      // instance is fresh (recreated per tab switch), so (re)load the current
      // write-target aliases from the on-chain config record. This only reads
      // (no setAllRecords), so it is safe to run on every mount.
      void this.loadCurrentAliases();
      // The store may hold a CID that was proposed but never executed, so the
      // first-config gate pairs it with a fresh chain read.
      void this.refreshChainConfig();
    }
  }

  /**
   * Resolve the on-chain `config` record and feed it through applyChainConfig.
   * A failed read leaves the action available — it is the recovery affordance
   * for a publication that may have no config, so it must not be permanently
   * hidden by a transient error.
   */
  private async refreshChainConfig(): Promise<void> {
    try {
      const cid = await this.safeIntegration.getRecord('config');
      this.applyChainConfig(cid);
    } catch (error) {
      console.warn('[records] could not read the on-chain config record:', error);
    } finally {
      this.configRecordKnown = true;
    }
  }

  /**
   * Apply the outcome of a chain read of the `config` record.
   *
   * A non-empty value means the record exists on chain (the proposal, if any,
   * executed); an empty value means "not executed yet" — which is NOT the same
   * as "no proposal": a queued proposal is invisible here. That distinction is
   * the store's job (see firstConfigGate), not this read's.
   */
  private applyChainConfig(cid: string | null | undefined): void {
    this.chainConfigCid = cid || null;
    this.configRecordKnown = true;
  }

  /**
   * Store value of the `config` record: the chain value (written by
   * `setAllRecords`) **or** the CID a build optimistically proposed (written by
   * `updateConfig` after `setRecord` resolved). So "set" means "proposed or
   * executed", and — unlike instance state — it survives the tab being recreated
   * on every tab switch.
   *
   * Read inside `render()`, which is refreshed by the recorded subscription to
   * `store.subscribeToRecords` (the same one the records table rides on), so a
   * store change flips the action/note without a remount.
   */
  private get storedConfigCid(): string | null {
    return store.getRecord('config');
  }

  /**
   * The single gate for the first-config action: we know the chain answer, the
   * chain has no `config`, and no proposal is sitting in the Safe queue
   * (invisible on chain until executed, but present in the store).
   */
  private get firstConfigGate(): boolean {
    return this.configRecordKnown && !this.chainConfigCid && !this.storedConfigCid;
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.unsubscribers.forEach((fn) => fn());
    this.unsubscribers = [];
  }

  /** Record keys that are no longer used — hidden from the records table.
   *  `feed` was written by the legacy publication-creation flow
   *  (shared/src/publication/new.ts) and nothing reads it anymore; the feed
   *  address now lives in the built config (mapping.json). */
  private static readonly HIDDEN_RECORD_KEYS: ReadonlySet<string> = new Set(['feed']);

  // ← convert Record<string, OnChainRecord> | null to array, then filter
  private get filteredRecords(): OnChainRecord[] {
    const map = store.getAllRecords();
    const all: OnChainRecord[] = map
      ? Object.values(map).filter((r) => !S2SRecordsTab.HIDDEN_RECORD_KEYS.has(r.key))
      : [];
    if (!this.searchTerm) return all;
    const term = this.searchTerm.toLowerCase();
    return all.filter(
      (r) => r.key.toLowerCase().includes(term) || r.value.toLowerCase().includes(term),
    );
  }

  private async loadRecords() {
    this.fetching = true;

    try {
      const [keys, values] = await this.safeIntegration.getAllRecords();
      store.setAllRecords(
        keys.map((key: string, index: number) => ({
          key,
          value: values[index],
          type: this.determineRecordType(key),
        })),
      );
      // Fresh chain read clears changed-state highlights
      this.changedKeys.clear();
      // This IS the chain read — derive the first-config gate from it rather
      // than from the (possibly optimistic) store.
      this.applyChainConfig(values[keys.indexOf('config')]);
      this.requestUpdate();
      await this.loadCurrentAliases();
    } catch (error) {
      console.error('Error loading records:', error);
    }

    this.fetching = false;
  }

  private determineRecordType(key: string): 'metadata' | 'content' {
    const contentKeys = ['ipfs-root', 'content-hash', 'data-uri', 'ipfs', 'hash', 'cid'];
    return contentKeys.some((ck) => key.toLowerCase().includes(ck)) ? 'content' : 'metadata';
  }

  private async addRecord(key: string, value: string) {
    if (!key.trim() || !value.trim()) {
      this.showNotification('Key and value cannot be empty', 'error');
      return;
    }

    if (this.filteredRecords.some((r) => r.key === key)) {
      this.showNotification('Key already exists', 'error');
      return;
    }

    try {
      await this.safeIntegration.setRecord(key, value);
      this.showNotification('Record added! Transaction pending approval.', 'success');
      store.setRecord({ key, value, type: this.determineRecordType(key) });
    } catch (error) {
      console.error('Error adding record:', error);
      this.showNotification('Failed to add record. Please try again.', 'error');
    }
  }

  private async updateRecord(key: string, newValue: string) {
    try {
      await this.safeIntegration.setRecord(key, newValue);
      this.showNotification('Record updated! Transaction pending approval.', 'success');
      store.setRecord({ key, value: newValue, type: this.determineRecordType(key) });
      this.editingKey = null;
    } catch (error) {
      console.error('Error updating record:', error);
      this.showNotification('Failed to update record. Please try again.', 'error');
    }
  }

  private startEdit(key: string) {
    this.editingKey = key;
  }

  private cancelEdit() {
    this.editingKey = null;
  }

  /**
   * Read the publication's current ENS write-target aliases from the `config`
   * record (the `aliases` array of the config JSON at the config CID). A legacy
   * `domain`-only config is treated as a single-element alias list for compat.
   * Empty when unset (default subdomain write target).
   */
  private async loadCurrentAliases(): Promise<void> {
    const cached = store.getRecord('config');
    const configCid = cached ?? (await this.safeIntegration.getRecord('config').catch(() => null));
    if (!configCid) {
      this.aliases = [];
      return;
    }
    try {
      const config = await this.makeIPFS().fetchFromKubo(configCid);
      const cfg = config as { aliases?: unknown; domain?: string } | undefined;
      this.aliases =
        Array.isArray(cfg?.aliases) && (cfg!.aliases as unknown[]).length > 0
          ? (cfg!.aliases as string[]).slice()
          : cfg?.domain
            ? [cfg.domain]
            : [];
    } catch (error) {
      console.warn('[records] could not read current aliases from config:', error);
      this.aliases = [];
    }
  }

  /** Shared IPFS client for config reads/writes in this tab. */
  private makeIPFS(): S2SIPFSMethods {
    return new S2SIPFSMethods(
      'https://ipfs.transport-union.dev',
      import.meta.env.VITE_PINATA_JWT,
      'https://neutralpress.mypinata.cloud',
      import.meta.env.VITE_FILEBASE_TOKEN || '',
      // Kubo RPC write token (raw hex — shared injects `Authorization: Bearer`).
      import.meta.env.VITE_KUBO_TOKEN || '',
    );
  }

  /**
   * 'Add alias' flow: appends the entered ENS name to the write-target alias
   * list and persists it via updateConfig → buildConfig → config.aliases. By
   * default the same-Safe ownership check is OFF (see DOMAIN_VALIDATION_CONFIG
   * — the single enforcement toggle in domain-validation.ts); when it is ON,
   * each entered alias must resolve to the SAME publication Safe as the current
   * publication name and is rejected with a clear message (nothing saved)
   * otherwise.
   */
  private async addAlias(name: string) {
    const alias = name.trim();
    if (!alias) {
      this.showNotification('Enter an ENS alias to add.', 'error');
      return;
    }
    if (this.aliases.includes(alias)) {
      this.showNotification(`"${alias}" is already a write-target alias.`, 'error');
      return;
    }

    const publication = await this.safeIntegration.getRecord('name').catch(() => '');
    const check = await maybeVerifyDomainOwnership(alias, publication, {
      namehash: (name: string) => ethers.namehash(name),
      evmRead,
    });

    if (!check.ok) {
      this.showNotification(check.reason || 'Alias ownership verification failed.', 'error');
      return;
    }

    this.showNotification(
      DOMAIN_VALIDATION_CONFIG.enforceOwnership
        ? `Alias "${alias}" verified — updating config…`
        : `Alias "${alias}" saved as write-target — updating config…`,
      'success',
    );
    await this.updateConfig([...this.aliases, alias]);
  }

  /**
   * 'Remove alias' flow: drops the alias from the write-target list and
   * persists the reduced list. The next EVM update clears the removed alias's
   * on-chain record (empty value) so it stops resolving.
   */
  private async removeAlias(alias: string) {
    const next = this.aliases.filter((a) => a !== alias);
    this.showNotification(`Alias "${alias}" removed — updating config…`, 'success');
    await this.updateConfig(next);
  }

  /**
   * Rebuild the publication config (assets + config DAGs) and propose the
   * config record update to the Safe. Public so s2s-app can trigger an
   * immediate build right after a new publication is initialized — reads the
   * repo/branch/name from the store first (optimistic values written by the
   * init flow) and falls back to the on-chain records.
   *
   * Returns the proposed config CID. Pass `opts.suppressQueueOpen` to skip the
   * Safe-queue `window.open`: inside the Safe app iframe that popup is blocked
   * and pointless anyway — the SDK's own prompt is the signature moment, and
   * the host (init flow step 3) waits for the `config` record on-chain instead
   * of for a tab.
   */
  async updateConfig(
    aliasesOverride?: string[],
    opts?: { suppressQueueOpen?: boolean },
  ): Promise<string> {
    // ── stage 1: build ─────────────────────────────────────────────────
    // Everything up to (and including) the pins. Tagged 'build' so a failure
    // here is not reported as a proposal failure.
    let built: { configCid: string; repo: string };
    try {
      built = await this.buildConfigDag(aliasesOverride);
    } catch (err) {
      throw withStage(err, 'build');
    }
    const { configCid, repo } = built;

    // ── stage 2: propose ───────────────────────────────────────────────
    // The only Safe interaction in this flow. Tagged 'propose': reaching here
    // means the build (both DAGs + uploads) already succeeded.
    //
    // Bounded: the SDK await has no timeout, and a proposal that never answers
    // must surface as a retryable failure instead of a dead modal.
    let executionUrl: string;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const send = this.safeIntegration.setRecord('config', configCid);
      const tooSlow = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // The send is still out there and may reject after we have given up;
          // a no-op handler keeps that late rejection from going unhandled.
          send.catch(() => {});
          reject(new Error('The Safe app never confirmed the proposal (waited 5 minutes)'));
        }, PROPOSE_TIMEOUT_MS);
      });
      executionUrl = await Promise.race([send, tooSlow]);
    } catch (err) {
      throw withStage(err, 'propose');
    } finally {
      clearTimeout(timer);
    }
    if (opts?.suppressQueueOpen !== true) {
      window.open(executionUrl, '_blank');
    }

    // Mark changed keys for yellow highlight (before store update so the first
    // subscriber-triggered render already has the class)
    this.changedKeys.add('config');
    const oldRepo = store.getRecord('repo');
    if (oldRepo !== repo) {
      this.changedKeys.add('repo');
    }
    this.requestUpdate();

    // Optimistic local update so the new value shows immediately. This store
    // value is also the "proposed, not yet executed" half of the first-config
    // gate, so it survives the tab being recreated on a tab switch.
    store.setRecord({ key: 'config', value: configCid, type: 'content' });

    return configCid;
  }

  /**
   * Build the assets + config DAGs and fire the (non-fatal) storage uploads.
   * Returns the new config CID plus the repo it was built from — the caller
   * compares that against the store to mark the repo row as changed.
   *
   * Every failure here is a 'build' failure (see `updateConfig`): the storage
   * side-effects are deliberately non-fatal, exactly as before.
   */
  private async buildConfigDag(
    aliasesOverride?: string[],
  ): Promise<{ configCid: string; repo: string }> {
    const existingCid =
      store.getRecord('config') ?? (await this.safeIntegration.getRecord('config'));
    const repo = store.getRecord('repo') ?? (await this.safeIntegration.getRecord('repo'));
    const branch =
      store.getRecord('branch') ?? ((await this.safeIntegration.getRecord('branch')) || 'main');
    const publicationUrl =
      store.getRecord('name') ?? (await this.safeIntegration.getRecord('name'));

    const ipfs = this.makeIPFS();

    const assets = new AssetsBuilder(ipfs, import.meta.env.VITE_GITHUB_TOKEN);

    const [owner, repoName] = repo.split('/').slice(3);

    const { cid: assetsCid, commitSha: assetsCommitSha } = await assets.buildAssets(
      owner,
      repoName,
      branch,
      publicationUrl,
      this.safeIntegration.getSafeInfo().s2sPublication || '',
      existingCid,
    );

    const config = new ConfigBuilder(ipfs, import.meta.env.VITE_GITHUB_TOKEN);

    const { cid: configCid, config: publicationConfig } = await config.buildConfig(
      owner,
      repoName,
      branch,
      publicationUrl,
      this.safeIntegration.getSafeInfo().s2sPublication || '',
      assetsCid,
      existingCid,
      undefined, // legacy `domain` — the tab now manages the multi-alias list
      aliasesOverride,
      assetsCommitSha, // reuse the head buildAssets resolved — no second lookup
    );

    console.log('[config] templateCid from builder:', publicationConfig.templateCid);
    console.log('[config] configCid from builder:', configCid);
    if (configCid === existingCid) {
      console.warn(
        '[config] rebuild produced the existing CID; no asset, template or mapping change reached it.',
      );
    }
    // Keep the current write-targets in sync with what we just built. Without
    // an override the existing config's aliases (or legacy domain) are carried
    // through, so previously-set targets survive later plain 'Update' runs.
    this.aliases = Array.isArray(publicationConfig.aliases)
      ? publicationConfig.aliases.slice()
      : publicationConfig.domain
        ? [publicationConfig.domain]
        : [];

    console.log('cid from kubo', configCid);

    // ── Filecoin (additive, non-blocking) ──────────────────────────────
    // Fetch the built config object from Kubo so we upload the same data
    // that Pinata just pinned, then fire-and-forget.
    try {
      const configData = await ipfs.fetchFromKubo(configCid);
      this.tryFilecoinUpload(configData, 'config');
    } catch (err) {
      console.warn('[filecoin] fetchFromKubo failed (non-fatal):', err);
    }

    // ── Filecoin uploadTree (full assets tree) ────────────────────────
    // Export the full DAG from assetsCid (the actual tree of fonts, images, CSS, templates)
    // as CAR and upload to Filecoin.
    try {
      this.tryFilecoinTreeUpload(assetsCid, 'assets');
    } catch (err) {
      console.warn('[filecoin] uploadTree failed (non-fatal):', err);
    }

    // ── Filecoin uploadTree (templates DAG) ──────────────────────────
    // The templateCid was created by dagPut of the templates array (a single JSON
    // node stored as DAG).  Export it from Kubo as CAR and upload to Filecoin
    // the same way as the assets tree.
    const templateCid = publicationConfig?.templateCid;
    if (templateCid) {
      try {
        this.tryFilecoinTreeUpload(templateCid, 'templates');
      } catch (err) {
        console.warn('[filecoin] template uploadTree failed (non-fatal):', err);
      }
    }

    // ── Filebase pin (templates DAG) ──────────────────────────────────
    // Recursive pin of the templateCid DAG so the template files (and the real
    // IPLD links that will soon sit inside the templates array) become durable
    // on Filebase — the same remote-pin path neutralpress uses for the rendered
    // site root (/assets). Fire-and-forget: pinCidFromRemote never throws, so
    // this can't break the build flow.
    if (templateCid) {
      void pinCidFromRemote(
        templateCid,
        'https://ipfs.transport-union.dev',
        import.meta.env.VITE_FILEBASE_TOKEN || '',
        'filebase',
      ).then((ok) => {
        console.log(
          ok ? '[records] templateCid pinned on filebase' : '[records] filebase pin failed',
        );
      });
    }

    return { configCid, repo };
  }

  /**
   * First-config entry point (`#build-config` in the Records section): builds
   * and proposes the config for a publication whose on-chain record is missing
   * — e.g. one whose init flow step 3 failed, or whose proposal was never
   * executed. User-initiated, so the Safe queue popup is kept (no
   * `suppressQueueOpen`).
   *
   * Re-entrancy guarded: the build is a slow path (two DAG builds + uploads)
   * ending in `setRecord('config', …)`, so a second click while it runs would
   * queue a duplicate Safe proposal.
   */
  private async buildInitialConfig() {
    if (this.buildingConfig) return;
    this.buildingConfig = true;
    try {
      await this.updateConfig();
      this.showNotification('Configuration built! Transaction pending approval.', 'success');
    } catch (err) {
      // `updateConfig` tags which half failed; say that instead of blaming the
      // build for a rejected proposal.
      const stage = configFailureStage(err);
      console.error(`[records] initial config ${stage ?? 'run'} failed:`, err);
      this.showNotification(
        stage === 'propose'
          ? 'Configuration built, but the Safe proposal failed. Please try again.'
          : 'Failed to build configuration. Please try again.',
        'error',
      );
    } finally {
      this.buildingConfig = false;
    }
  }

  /**
   * Upload config data to Filecoin Storage (on-chain).
   * Fire-and-forget — never throws, never blocks the Safe tx flow.
   */
  private async tryFilecoinUpload(data: unknown, kind: string = ''): Promise<void> {
    try {
      const publicationAddress = this.safeIntegration.getSafeInfo().s2sPublication || '';
      const result = await this.storage.uploadJson(data, [publicationAddress], kind);
      console.log(
        '[filecoin] config uploaded:',
        result.rootCid,
        result.pieceCid,
        kind ? `(${kind})` : '',
      );
    } catch (err) {
      console.warn('[filecoin] upload failed (non-fatal):', err);
    }
  }

  /**
   * Upload the full assets tree (config + templates + assets) to Filecoin.
   * Exports the DAG from Kubo as CAR, then uploads to Filecoin.
   * Fire-and-forget — never throws, never blocks the Safe tx flow.
   */
  private async tryFilecoinTreeUpload(rootCid: string, kind: string = ''): Promise<void> {
    try {
      const publicationAddress = this.safeIntegration.getSafeInfo().s2sPublication || '';
      const kuboUrl = 'https://ipfs.transport-union.dev';

      // Import dagExport dynamically to avoid bundling issues
      const { dagExport } = await import('../lib/ipfs.factory.js');

      // Export the full DAG from Kubo as CAR bytes
      console.log('[filecoin] exporting tree from Kubo:', rootCid);
      const carBytes = await dagExport(rootCid, kuboUrl);
      console.log('[filecoin] exported tree from Kubo:', rootCid, `(${carBytes.length} bytes)`);

      // Upload the CAR to Filecoin
      const result = await this.storage.uploadTree(
        carBytes,
        [publicationAddress].filter(Boolean),
        kind,
      );
      console.log(
        '[filecoin] tree uploaded to Filecoin:',
        result.rootCid,
        result.pieceCid,
        kind ? `(${kind})` : '',
      );
    } catch (err) {
      console.warn('[filecoin] uploadTree failed (non-fatal):', err);
    }
  }

  private async loadStorage() {
    this.loadingStorage = true;

    const safeAddress = this.safeIntegration.getSafeInfo().s2sPublication || '';
    if (!safeAddress) {
      console.warn('[filecoin] no publication address — skipping storage listing');
      this.loadingStorage = false;
      return;
    }

    try {
      this.storageItems = await this.storage.listPublicationStorage(safeAddress);
      console.log('[filecoin] storage items:', this.storageItems.length);
    } catch (err) {
      console.warn('[filecoin] loadStorage failed:', err);
      this.storageItems = [];
    }

    this.loadingStorage = false;
  }

  private showNotification(message: string, type: 'success' | 'error') {
    const notification = document.createElement('div');
    notification.style.cssText = `
      position: fixed; top: 20px; right: 20px;
      padding: 16px 24px; border-radius: 8px;
      color: white; font-weight: 500; z-index: 1000; max-width: 400px;
      background: ${type === 'success' ? '#10b981' : '#ef4444'};
      box-shadow: 0 4px 12px rgba(0,0,0,0.15);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    `;
    notification.textContent = message;
    document.body.appendChild(notification);
    setTimeout(
      () => document.body.contains(notification) && document.body.removeChild(notification),
      5000,
    );
  }

  private valueTemplate(record: OnChainRecord) {
    if (record.key === 'config' && record.value) {
      return html`<a
        href="https://ipfs.io/ipfs/${record.value}"
        target="_blank"
        rel="noopener noreferrer"
        style="color: var(--blue-400); font-size: 0.875rem; word-break: break-all;"
        >${record.value} ↗</a
      >`;
    }
    if (record.key === 'repo' && record.value) {
      return html`<a
        href="${record.value}"
        target="_blank"
        rel="noopener noreferrer"
        style="color: var(--blue-400); font-size: 0.875rem; word-break: break-all;"
        >${record.value} ↗</a
      >`;
    }
    return html`<span style="font-size: 0.875rem; color: var(--gray-50); word-break: break-all;"
      >${record.value}</span
    >`;
  }

  render() {
    console.count('render');

    const records = this.filteredRecords; // ← already an array, null-safe
    const hasCache = records.length > 0; // ← was store.getAllRecords().length which threw on null

    if (!hasCache && this.fetching) {
      return html`<div class="loading"><p>Loading records...</p></div>`;
    }

    return html`
      <div class="section">
        <div class="alias-section">
          <h2 class="section-title" style="margin-top: 1.5rem;">Aliases</h2>
          ${this.aliases.length > 0
            ? html`
                <div class="alias-pills">
                  ${this.aliases.map(
                    (alias) => html`
                      <span class="alias-pill">
                        ${alias}
                        <button
                          class="alias-pill__remove"
                          aria-label="Remove ${alias}"
                          title="Remove ${alias}"
                          @click=${() => void this.removeAlias(alias)}
                        >
                          <ph-x size="${ICON_SIZE}" weight="${ICON_WEIGHT}"></ph-x>
                        </button>
                      </span>
                    `,
                  )}
                  <s2s-sliding-add-button
                    placeholder="e.g. s3ntiment.eth"
                    buttonLabel="Add"
                    @s2s-sliding-add=${(e: CustomEvent) => void this.addAlias(e.detail.value)}
                  ></s2s-sliding-add-button>
                </div>
              `
            : html`
                <div class="alias-pills">
                  <s2s-sliding-add-button
                    placeholder="e.g. s3ntiment.eth"
                    buttonLabel="Add"
                    @s2s-sliding-add=${(e: CustomEvent) => void this.addAlias(e.detail.value)}
                  ></s2s-sliding-add-button>
                </div>
              `}
        </div>

        <div class="list_header" style="margin-top: 2rem;">
          <h2 class="section-title">Records (${records.length})</h2>
        </div>

        ${this.firstConfigGate
          ? html`
              <div style="display: flex; gap: 0.5rem; margin-bottom: 1rem;">
                <button
                  id="build-config"
                  class="button btn-primary thin"
                  ?disabled=${this.buildingConfig}
                  title="Build this publication's configuration and propose the config record"
                  @click=${() => void this.buildInitialConfig()}
                >
                  <ph-rocket size="${ICON_SIZE}" weight="${ICON_WEIGHT}"></ph-rocket>
                  ${this.buildingConfig ? 'Building configuration…' : 'Initialize configuration'}
                </button>
              </div>
            `
          : ''}

        ${records.length > 0
          ? html`
              <div class="table">
                <div class="table-header">Key</div>
                <div class="table-header">Value</div>
                <div class="table-header"></div>

                ${records.map((record) => {
                  const isChanged = this.changedKeys.has(record.key);
                  const rowClass = isChanged ? 'table-row record-changed' : 'table-row';
                  return html`
                    <div class="${rowClass}">
                      <div class="table-cell" style="font-size: 0.875rem; color: var(--gray-50);">
                        ${record.key}
                      </div>

                      <div class="table-cell">
                        ${this.editingKey === record.key
                          ? html`<input
                              type="text"
                              class="record-value-input"
                              value="${record.value}"
                              id="edit-value-${record.key}"
                            />`
                          : this.valueTemplate(record)}
                      </div>

                      <div class="table-cell">
                        ${this.editingKey === record.key
                          ? html`
                              <div style="display: flex; gap: 0.5rem;">
                                <button
                                  class="button thin"
                                  @click=${() => {
                                    const input = this.renderRoot.querySelector(
                                      `#edit-value-${record.key}`,
                                    ) as HTMLInputElement;
                                    if (input) void this.updateRecord(record.key, input.value);
                                  }}
                                >
                                  <ph-check size="${ICON_SIZE}" weight="${ICON_WEIGHT}"></ph-check>
                                  Save
                                </button>
                                <button
                                  class="button button-secondary thin"
                                  @click=${this.cancelEdit}
                                >
                                  <ph-x size="${ICON_SIZE}" weight="${ICON_WEIGHT}"></ph-x> Cancel
                                </button>
                              </div>
                            `
                          : record.key === 'config'
                            ? html`
                                <div style="display: flex; gap: 0.5rem;">
                                  <button
                                    class="button thin"
                                    @click=${() => void this.updateConfig()}
                                  >
                                    <ph-arrow-clockwise
                                      size="${ICON_SIZE}"
                                      weight="${ICON_WEIGHT}"
                                    ></ph-arrow-clockwise>
                                    Update
                                  </button>
                                </div>
                              `
                            : html`
                                <div style="display: flex; gap: 0.5rem;">
                                  <button
                                    class="button thin"
                                    @click=${() => this.startEdit(record.key)}
                                  >
                                    <ph-pencil-simple
                                      size="${ICON_SIZE}"
                                      weight="${ICON_WEIGHT}"
                                    ></ph-pencil-simple>
                                    Edit
                                  </button>
                                </div>
                              `}
                      </div>
                    </div>
                  `;
                })}
              </div>
            `
          : html`
              <div class="empty-state">
                <div>
                  <ph-file-text size="${ICON_SIZE_LARGE}" weight="${ICON_WEIGHT}"></ph-file-text>
                </div>
                <p>${this.searchTerm ? 'No records match your search' : 'No records yet'}</p>
              </div>
            `}
      </div>
    `;
  }
}
