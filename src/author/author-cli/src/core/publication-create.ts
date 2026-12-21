// ============================================================================
// Publication creation through the kind-based module factory.
//
// One flow, host-agnostic: register the ENS subdomain on L1, create the
// records and publication modules on L2 through the one V0_1 factory, enable
// them on the Safe, build the content, write the records, and hand the Safe to
// the author Safe. The factory records a module per (safe, kind); `moduleOf` is
// the authority, `moduleAddress` is only a prediction to check it against.
// ============================================================================

import {
  decodeErrorResult,
  encodeAbiParameters,
  getAddress,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  AssetsBuilder,
  ConfigBuilder,
  parseGitHubUrl,
  safeAbi,
  ensSubdomainRegistryAbi,
  S2S_MODULE_KIND_PUBLICATION,
  S2S_MODULE_KIND_RECORDS,
  type S2SIPFSMethods,
  type TxRunner,
} from '@s2s/soul2soul-shared';
import {
  S2SPublicationModulesFactoryV0_1,
  S2SRecordsModuleV0_1,
} from '@s2s/publication-contracts';

import { predecessorOf } from '../adapters/safe-tx';
import { CliError, errorText } from '../lib/errors';

export const PUBLICATION_MODULE_KIND: `0x${string}` = S2S_MODULE_KIND_PUBLICATION;
export const RECORDS_MODULE_KIND: `0x${string}` = S2S_MODULE_KIND_RECORDS;

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const FACTORY_ABI = JSON.stringify(S2SPublicationModulesFactoryV0_1);
const RECORDS_ABI = JSON.stringify(S2SRecordsModuleV0_1);
const SAFE_ABI = JSON.stringify(safeAbi);
const ENS_REGISTRY_ABI = JSON.stringify(ensSubdomainRegistryAbi);
const FEED_DESCRIPTION = 'Publication Feed for Soul2Soul Protocol';
const SUBDOMAIN_TAKEN_REASON = 'Subdomain already registered';
const ERROR_STRING_ABI = [
  {
    type: 'error',
    name: 'Error',
    inputs: [{ name: 'reason', type: 'string' }],
  },
] as const;

export interface CreatePublicationInput {
  /** Full ENS name, e.g. `blog.soul2soul.eth`. */
  name: string;
  /** Author whitelist installed into the publication module. */
  authors: string[];
  devs?: string[];
  /** GitHub repository, `owner/repo`. */
  repo: string;
  branch?: string;
  /**
   * The author Safe that becomes the only owner on L1 and L2. Creation still
   * deploys and signs as the EOA; the handover is the last write.
   */
  owners: string[];
}

export interface CreatePublicationDeps {
  runners: { l1: TxRunner; l2: TxRunner };
  privateKey: string;
  /** `protocolInfo.publicationFactory`; both kinds go through this one factory. */
  factory: `0x${string}`;
  ensRegistry: `0x${string}`;
  ipfs: S2SIPFSMethods;
  githubToken: string;
  createFeed: (name: string, desc: string, safe: string) => Promise<string>;
  assetsBuilder?: {
    buildAssets: (
      ...args: any[]
    ) => Promise<{ cid: string; commitSha?: string }>;
  };
  configBuilder?: {
    buildConfig: (...args: any[]) => Promise<{ cid: string }>;
  };
  log?: (line: string) => void;
  /** Test seam for the retry waits; defaults to `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
}

export interface CreatedPublication {
  name: string;
  safe: string;
  recordsModule: string;
  publicationModule: string;
  authors: string[];
  owners: { l1: string[]; l2: string[] };
  repo: string;
  branch: string;
  configCid: string;
  feed: string;
}

/** The `bytes` parameter `createModule` takes for the publication kind. */
export function publicationModuleParams(
  authors: string[],
  devs: string[],
): `0x${string}` {
  return encodeAbiParameters(
    [{ type: 'address[]' }, { type: 'address[]' }],
    [
      authors as readonly `0x${string}`[],
      devs as readonly `0x${string}`[],
    ],
  );
}

export async function createPublication(
  deps: CreatePublicationDeps,
  input: CreatePublicationInput,
): Promise<CreatedPublication> {
  const log = deps.log ?? (() => undefined);
  const sleep =
    deps.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }));

  const salt = 'publication_safe_' + input.name;
  const subdomain = input.name.split('.')[0] ?? '';
  const devs = input.devs ?? [];

  const eoa = privateKeyToAccount(deps.privateKey as `0x${string}`).address;
  await deps.runners.l1.updateSigner(deps.privateKey);
  await deps.runners.l2.updateSigner(deps.privateKey);

  const safeL1 = (await deps.runners.l1.connectToFreshSafe(salt)) as `0x${string}`;
  const safeL2 = (await deps.runners.l2.connectToFreshSafe(salt)) as `0x${string}`;
  if (safeL1.toLowerCase() !== safeL2.toLowerCase()) {
    throw new Error(
      `twin Safes differ for ${input.name}: L1 ${safeL1}, L2 ${safeL2}`,
    );
  }
  log(`publication safe ${safeL2}`);

  const predictedRecords = await readPrediction(
    deps.runners.l2,
    deps.factory,
    safeL2,
    RECORDS_MODULE_KIND,
  );
  const predictedPublication = await readPrediction(
    deps.runners.l2,
    deps.factory,
    safeL2,
    PUBLICATION_MODULE_KIND,
  );

  try {
    await deps.runners.l1.genericTx(
      deps.ensRegistry,
      ENS_REGISTRY_ABI,
      'registerSubdomain',
      [subdomain, safeL1],
      false,
    );
  } catch (err) {
    if (isSubdomainAlreadyRegistered(err)) {
      throw new CliError(
        `sorry, the name '${subdomain}' has already been taken — choose another`,
        1,
        'name_taken',
      );
    }
    throw err;
  }
  log(`registered ${subdomain} on L1`);

  await deps.runners.l1.connectToExistingSafe(safeL1);

  // The L2 runner stays on the fresh account for the first create: that userOp
  // carries the initCode that deploys the salted Safe. Reconnecting first would
  // target an undeployed account with no saltNonce and never deploy it.
  await deps.runners.l2.genericTx(
    deps.factory,
    FACTORY_ABI,
    'createModule',
    [safeL2, RECORDS_MODULE_KIND, '0x'],
    false,
  );
  await deps.runners.l2.genericTx(
    deps.factory,
    FACTORY_ABI,
    'createModule',
    [safeL2, PUBLICATION_MODULE_KIND, publicationModuleParams(input.authors, devs)],
    false,
  );
  await deps.runners.l2.connectToExistingSafe(safeL2);

  const { recordsModule, publicationModule } = await resolveModules(
    deps.runners.l2,
    deps.factory,
    safeL2,
    predictedRecords,
    predictedPublication,
    sleep,
  );
  log(`modules recorded: records ${recordsModule}, publication ${publicationModule}`);

  await deps.runners.l2.batchGenericTx([
    {
      address: safeL2,
      abi: SAFE_ABI,
      method: 'enableModule',
      args: [recordsModule],
      deploy: false,
    },
    {
      address: safeL2,
      abi: SAFE_ABI,
      method: 'enableModule',
      args: [publicationModule],
      deploy: false,
    },
  ]);
  await waitForModulesEnabled(
    deps.runners.l2,
    safeL2,
    [recordsModule, publicationModule],
    sleep,
  );
  log('modules enabled on the L2 safe');

  const repoUrl = input.repo.includes('github.com/')
    ? input.repo
    : `https://github.com/${input.repo}`;
  const { owner, repo, branch } = parseGitHubUrl(repoUrl);
  const effectiveBranch = input.branch || branch;

  const assetsBuilder =
    deps.assetsBuilder ?? new AssetsBuilder(deps.ipfs, deps.githubToken);
  const assets = await assetsBuilder.buildAssets(
    owner,
    repo,
    effectiveBranch,
    input.name,
    safeL2,
    undefined,
  );

  const configBuilder =
    deps.configBuilder ?? new ConfigBuilder(deps.ipfs, deps.githubToken);
  const config = await configBuilder.buildConfig(
    owner,
    repo,
    effectiveBranch,
    input.name,
    safeL2,
    assets.cid,
    undefined,
    undefined,
    undefined,
    assets.commitSha,
  );

  const feed = await deps.createFeed(input.name, FEED_DESCRIPTION, safeL2);

  await setRecordsWithRetry(
    deps.runners.l2,
    recordsModule,
    {
      name: input.name,
      config: config.cid,
      repo: input.repo,
      branch: effectiveBranch,
      feed,
    },
    sleep,
  );
  log(`records written for ${input.name}`);

  // Handover is the last write. Once the EOA is off the owner list it can no
  // longer sign for this Safe, so the records, config and module writes above
  // are all done by now.
  const extraOwners = dedupeOwners(input.owners, eoa);
  if (extraOwners.length > 1) {
    throw new CliError(
      `a publication Safe is owned by one author Safe; got ${String(extraOwners.length)} extra owners (${extraOwners.join(', ')})`,
      1,
      'publication_owners',
    );
  }
  const authorSafe = extraOwners[0];

  if (authorSafe !== undefined) {
    const twins = [
      { label: 'L1', runner: deps.runners.l1, safe: safeL1 },
      { label: 'L2', runner: deps.runners.l2, safe: safeL2 },
    ] as const;
    for (const { label, runner, safe } of twins) {
      await runner.genericTx(
        safe,
        SAFE_ABI,
        'addOwnerWithThreshold',
        [authorSafe, 1],
        false,
      );
      await waitForOwner(runner, safe, authorSafe, sleep);

      const afterAdd = await readOwners(runner, safe);
      if (
        afterAdd.length !== 2 ||
        !afterAdd.some((owner) => sameAddress(owner, authorSafe)) ||
        !afterAdd.some((owner) => sameAddress(owner, eoa))
      ) {
        throw new CliError(
          `after adding ${authorSafe}, the ${label} Safe ${safe} has owners [${afterAdd.join(', ')}]; expected ${authorSafe} and ${eoa}`,
          1,
          'publication_owners',
        );
      }

      const predecessor = predecessorOf(afterAdd as Address[], eoa);
      await runner.genericTx(
        safe,
        SAFE_ABI,
        'removeOwner',
        [predecessor, eoa, 1],
        false,
      );
      await waitForOwnerRemoved(runner, safe, eoa, sleep);
    }
  }

  const l1Owners = (await readOwners(deps.runners.l1, safeL1)).map((owner) => getAddress(owner));
  const l2Owners = (await readOwners(deps.runners.l2, safeL2)).map((owner) => getAddress(owner));
  const expectedOwner = authorSafe === undefined ? eoa : getAddress(authorSafe);

  if (l1Owners.length !== 1 || !sameAddress(l1Owners[0] ?? '', expectedOwner)) {
    throw new CliError(
      `the L1 Safe ${safeL1} has owners [${l1Owners.join(', ')}]; expected ${expectedOwner}`,
      1,
      'publication_owners',
    );
  }
  if (l2Owners.length !== 1 || !sameAddress(l2Owners[0] ?? '', expectedOwner)) {
    throw new CliError(
      `the L2 Safe ${safeL2} has owners [${l2Owners.join(', ')}]; expected ${expectedOwner}`,
      1,
      'publication_owners',
    );
  }

  return {
    name: input.name,
    safe: safeL2,
    recordsModule,
    publicationModule,
    authors: input.authors,
    owners: { l1: l1Owners, l2: l2Owners },
    repo: input.repo,
    branch: effectiveBranch,
    configCid: config.cid,
    feed,
  };
}

// ============================================================================
// Internals
// ============================================================================

function isSubdomainAlreadyRegistered(err: unknown): boolean {
  const text = errorText(err);
  if (text.includes(SUBDOMAIN_TAKEN_REASON)) return true;

  const revertData = text.match(/0x08c379a0[0-9a-fA-F]*/g) ?? [];
  for (const raw of revertData) {
    const data = (raw.length % 2 === 1 ? raw.slice(0, -1) : raw) as Hex;
    try {
      const decoded = decodeErrorResult({ abi: ERROR_STRING_ABI, data });
      const reason = decoded.args?.[0];
      if (typeof reason === 'string' && reason.includes(SUBDOMAIN_TAKEN_REASON)) {
        return true;
      }
    } catch {
      // Not a decodable Error(string); another form or reason may still match.
    }
  }
  return false;
}

function isUsableAddress(value: unknown): value is `0x${string}` {
  return (
    typeof value === 'string' &&
    /^0x[0-9a-fA-F]{40}$/.test(value) &&
    value.toLowerCase() !== ZERO_ADDRESS
  );
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * `moduleAddress(safe, kind)` from the factory: where this Safe's module will
 * land. A factory without the selector reverts, and a factory with no
 * implementation answers zero — both mean "no prediction", not a failure.
 */
async function readPrediction(
  runner: TxRunner,
  factory: `0x${string}`,
  safe: string,
  kind: `0x${string}`,
): Promise<`0x${string}` | undefined> {
  try {
    const value = await runner.genericRead(factory, FACTORY_ABI, 'moduleAddress', [
      safe,
      kind,
    ]);
    return isUsableAddress(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

async function readRecordedModule(
  runner: TxRunner,
  factory: `0x${string}`,
  safe: string,
  kind: `0x${string}`,
): Promise<`0x${string}` | undefined> {
  try {
    const value = await runner.genericRead(factory, FACTORY_ABI, 'moduleOf', [
      safe,
      kind,
    ]);
    return isUsableAddress(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `moduleOf` is the authority after the creates. Poll both kinds together for
 * five seconds; a recorded address that contradicts the prediction throws
 * before the modules are enabled.
 */
async function resolveModules(
  runner: TxRunner,
  factory: `0x${string}`,
  safe: string,
  predictedRecords: `0x${string}` | undefined,
  predictedPublication: `0x${string}` | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<{ recordsModule: `0x${string}`; publicationModule: `0x${string}` }> {
  let records: `0x${string}` | undefined;
  let publication: `0x${string}` | undefined;

  for (let attempt = 0; attempt < 5; attempt++) {
    if (!records) {
      records = await readRecordedModule(
        runner,
        factory,
        safe,
        RECORDS_MODULE_KIND,
      );
    }
    if (!publication) {
      publication = await readRecordedModule(
        runner,
        factory,
        safe,
        PUBLICATION_MODULE_KIND,
      );
    }
    if (records && publication) break;
    if (attempt < 4) await sleep(1000);
  }

  if (
    records &&
    predictedRecords &&
    !sameAddress(records, predictedRecords)
  ) {
    throw new Error(
      `records module address mismatch: factory predicted ${predictedRecords}, moduleOf recorded ${records}`,
    );
  }
  if (
    publication &&
    predictedPublication &&
    !sameAddress(publication, predictedPublication)
  ) {
    throw new Error(
      `publication module address mismatch: factory predicted ${predictedPublication}, moduleOf recorded ${publication}`,
    );
  }

  if (!records) {
    throw new Error(
      `module ${RECORDS_MODULE_KIND} was not recorded after 5 attempts: recorded ${ZERO_ADDRESS}, predicted ${predictedRecords ?? 'no prediction'}`,
    );
  }
  if (!publication) {
    throw new Error(
      `module ${PUBLICATION_MODULE_KIND} was not recorded after 5 attempts: recorded ${ZERO_ADDRESS}, predicted ${predictedPublication ?? 'no prediction'}`,
    );
  }

  return { recordsModule: records, publicationModule: publication };
}

async function waitForModulesEnabled(
  runner: TxRunner,
  safe: string,
  modules: string[],
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    let missing: string | undefined;
    for (const module of modules) {
      const enabled = await runner.genericRead(
        safe as `0x${string}`,
        SAFE_ABI,
        'isModuleEnabled',
        [module],
      );
      if (enabled !== true) {
        missing = module;
        break;
      }
    }
    if (!missing) return;
    if (attempt === 9) {
      throw new Error(`module ${missing} is not enabled on ${safe} after 10 attempts`);
    }
    await sleep(1000);
  }
}

async function setRecordsWithRetry(
  runner: TxRunner,
  recordsModule: string,
  records: {
    name: string;
    config: string;
    repo: string;
    branch: string;
    feed: string;
  },
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  const keys = ['name', 'config', 'repo', 'branch', 'feed'];
  const values = [
    records.name,
    records.config,
    records.repo,
    records.branch,
    records.feed,
  ];

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await runner.genericTx(
        recordsModule as `0x${string}`,
        RECORDS_ABI,
        'setRecords',
        [keys, values],
        false,
      );
      return;
    } catch (err) {
      if (attempt === 3) throw err;
      await sleep(3000);
    }
  }
}

function dedupeOwners(owners: string[], signer: string): `0x${string}`[] {
  const seen = new Set<string>();
  const result: `0x${string}`[] = [];
  for (const candidate of owners) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(candidate)) continue;
    if (candidate.toLowerCase() === ZERO_ADDRESS) continue;
    if (candidate.toLowerCase() === signer.toLowerCase()) continue;
    if (seen.has(candidate.toLowerCase())) continue;
    seen.add(candidate.toLowerCase());
    result.push(candidate as `0x${string}`);
  }
  return result;
}

async function waitForOwner(
  runner: TxRunner,
  safe: string,
  owner: string,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const isOwner = await runner.genericRead(
      safe as `0x${string}`,
      SAFE_ABI,
      'isOwner',
      [owner],
    );
    if (isOwner === true) return;
    if (attempt === 9) {
      throw new Error(`owner ${owner} was not added to ${safe} after 10 attempts`);
    }
    await sleep(1000);
  }
}

async function waitForOwnerRemoved(
  runner: TxRunner,
  safe: string,
  owner: string,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const isOwner = await runner.genericRead(
      safe as `0x${string}`,
      SAFE_ABI,
      'isOwner',
      [owner],
    );
    if (isOwner !== true) return;
    if (attempt === 9) {
      throw new CliError(
        `owner ${owner} is still on ${safe} after 10 attempts`,
        1,
        'publication_owners',
      );
    }
    await sleep(1000);
  }
}

async function readOwners(runner: TxRunner, safe: string): Promise<string[]> {
  const owners = await runner.genericRead(
    safe as `0x${string}`,
    SAFE_ABI,
    'getOwners',
    [],
  );
  return Array.isArray(owners) ? (owners as string[]) : [];
}
