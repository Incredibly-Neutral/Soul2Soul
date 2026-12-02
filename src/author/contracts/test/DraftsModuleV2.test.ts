import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import {
  encodeErrorResult,
  getAddress,
  keccak256,
  parseAbi,
  toHex,
} from 'viem';

/**
 * V2 is V1 plus one label per genesis. The suite covers the label contract and
 * the upgrade path: a V1 proxy upgraded in place to V2 must still answer every
 * V1 read, and must gain the label without a storage move.
 */

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();

const genesis = (label: string) => keccak256(toHex(label));

/** An unknown genesis is never appended, and has no version to name. */
const UNKNOWN = genesis('never-appended');

/**
 * Deploy V1 and V2 implementations and one factory whose drafts pointer starts
 * at V1, then create a V1 proxy for `safe`. Going through the factory is what
 * production does and it is also how the upgrade target is installed.
 */
async function deployV1() {
  const [deployer, safe, stranger] = await viem.getWalletClients();

  const v1 = await viem.deployContract('DraftsModuleV1');
  const v2 = await viem.deployContract('DraftsModuleV2');
  const historyImplementation = await viem.deployContract('OwnerHistoryModuleV1');
  const factory = await viem.deployContract('AuthorFactory', [
    v1.address,
    historyImplementation.address,
    safe.account.address,
  ]);

  await factory.write.createDraftsModule([safe.account.address]);
  const modules = await factory.read.getDraftsModulesForSafe([safe.account.address]);
  const proxy = modules[0]!;
  const drafts = await viem.getContractAt('DraftsModuleV1', proxy);

  return { drafts, proxy, v1, v2, factory, deployer, safe, stranger };
}

type V1Deployment = Awaited<ReturnType<typeof deployV1>>;

/** A V2 proxy created after `setDraftsImplementation(V2)`. */
async function deployV2Proxy(d: V1Deployment) {
  await d.factory.write.setDraftsImplementation([d.v2.address]);
  await d.factory.write.createDraftsModule([d.safe.account.address]);
  const modules = await d.factory.read.getDraftsModulesForSafe([d.safe.account.address]);
  const proxy = modules.at(-1)!;
  return viem.getContractAt('DraftsModuleV2', proxy);
}

async function appendAsSafe(d: V1Deployment, module: `0x${string}`, hash: `0x${string}`, cid: string) {
  const drafts = await viem.getContractAt('DraftsModuleV1', module);
  await drafts.write.append([hash, cid], { account: d.safe.account });
}

const ERROR_ABI = parseAbi([
  'error OnlySafe()',
  'error UnknownGenesis(bytes32 genesis)',
  'error LabelTooLong(bytes label)',
]);

const selectorOf = (name: 'OnlySafe' | 'UnknownGenesis' | 'LabelTooLong', args: readonly unknown[] = []) =>
  encodeErrorResult({ abi: ERROR_ABI, errorName: name, args } as any);

function revertText(error: unknown): string {
  const parts: string[] = [];
  for (let e = error as any; e; e = e.cause) {
    if (typeof e.raw === 'string') parts.push(e.raw);
    if (typeof e.message === 'string') parts.push(e.message);
  }
  return parts.join('\n');
}

async function assertReverts(call: Promise<unknown>, expected: string | RegExp) {
  let caught: unknown;
  try {
    await call;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected a revert matching ${expected}, but the call succeeded`);
  const text = revertText(caught);
  if (typeof expected === 'string') {
    assert.ok(text.includes(expected), `expected revert data ${expected}, got:\n${text.slice(0, 500)}`);
  } else {
    assert.match(text, expected);
  }
}

describe('DraftsModuleV2', () => {
  let d: V1Deployment;
  let drafts: Awaited<ReturnType<typeof deployV2Proxy>>;

  beforeEach(async () => {
    d = await deployV1();
    drafts = await deployV2Proxy(d);
  });

  it('setLabel stores a label and every read carries it', async () => {
    const hash = genesis('labelled');
    await drafts.write.append([hash, 'bafy-labelled-v1'], { account: d.safe.account });

    const tx = await drafts.write.setLabel([hash, 'The Long Winter'], { account: d.safe.account });
    const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
    assert.equal(receipt.status, 'success');

    assert.equal(await drafts.read.labelOf([hash]), 'The Long Winter');

    const entry = await drafts.read.fetch([hash]);
    assert.equal(entry.label, 'The Long Winter');
    assert.equal(entry.cid, 'bafy-labelled-v1');
    assert.equal(entry.versionCount, 1n);

    // A second genesis inherits the label in the paged and unpaged reads, and an
    // unknown one still carries an empty string.
    const other = genesis('other');
    await drafts.write.append([other, 'bafy-other'], { account: d.safe.account });
    await drafts.write.setLabel([other, 'Other'], { account: d.safe.account });

    assert.deepEqual(
      (await drafts.read.fetchAll()).map((e) => e.label),
      ['The Long Winter', 'Other'],
    );
    assert.deepEqual(
      (await drafts.read.fetchAllPaged([1n, 5n])).map((e) => e.label),
      ['Other'],
    );

    assert.equal(await drafts.read.labelOf([UNKNOWN]), '');
    const unknown = await drafts.read.fetch([UNKNOWN]);
    assert.equal(unknown.label, '');
    assert.equal(unknown.versionCount, 0n);
  });

  it('only the Safe sets a label, and a stranger cannot clear one', async () => {
    const hash = genesis('gated');
    await drafts.write.append([hash, 'bafy-gated'], { account: d.safe.account });
    await drafts.write.setLabel([hash, 'Mine'], { account: d.safe.account });

    await assertReverts(
      drafts.write.setLabel([hash, 'Theirs'], { account: d.stranger.account }),
      selectorOf('OnlySafe'),
    );
    await assertReverts(
      drafts.write.setLabel([hash, ''], { account: d.stranger.account }),
      selectorOf('OnlySafe'),
    );

    assert.equal(await drafts.read.labelOf([hash]), 'Mine');
  });

  it('setLabel on an unknown genesis reverts UnknownGenesis and writes nothing', async () => {
    await assertReverts(
      drafts.write.setLabel([UNKNOWN, 'No version'], { account: d.safe.account }),
      selectorOf('UnknownGenesis', [UNKNOWN]),
    );
    assert.equal(await drafts.read.labelOf([UNKNOWN]), '');
  });

  it('the cap is 128 bytes: exactly 128 is accepted, 129 reverts LabelTooLong', async () => {
    const hash = genesis('capped');
    await drafts.write.append([hash, 'bafy-capped'], { account: d.safe.account });

    const atCap = 'a'.repeat(128);
    await drafts.write.setLabel([hash, atCap], { account: d.safe.account });
    assert.equal(await drafts.read.labelOf([hash]), atCap);

    const overCap = 'a'.repeat(129);
    await assertReverts(
      drafts.write.setLabel([hash, overCap], { account: d.safe.account }),
      selectorOf('LabelTooLong', [`0x${Buffer.from(overCap).toString('hex')}`]),
    );
    assert.equal(await drafts.read.labelOf([hash]), atCap);
  });

  it('an empty string clears the label and emits LabelSet', async () => {
    const hash = genesis('cleared');
    await drafts.write.append([hash, 'bafy-cleared-v1'], { account: d.safe.account });
    await drafts.write.setLabel([hash, 'Temporary'], { account: d.safe.account });

    const tx = await drafts.write.setLabel([hash, ''], { account: d.safe.account });
    await publicClient.waitForTransactionReceipt({ hash: tx });

    assert.equal(await drafts.read.labelOf([hash]), '');
    assert.equal((await drafts.read.fetch([hash])).label, '');

    const logs = await publicClient.getContractEvents({
      address: drafts.address,
      abi: drafts.abi,
      eventName: 'LabelSet',
      fromBlock: 0n,
    });
    assert.equal(logs.length, 2);
    assert.equal(logs[1]!.args.label, '');
    assert.equal(logs[1]!.args.genesis, hash);
  });

  it('appending does not touch the label, and it survives many versions', async () => {
    const hash = genesis('survives');
    await drafts.write.append([hash, 'bafy-v1'], { account: d.safe.account });
    await drafts.write.setLabel([hash, 'Keeper'], { account: d.safe.account });

    await drafts.write.append([hash, 'bafy-v2'], { account: d.safe.account });
    await drafts.write.append([hash, 'bafy-v3'], { account: d.safe.account });

    assert.equal(await drafts.read.labelOf([hash]), 'Keeper');
    const entry = await drafts.read.fetch([hash]);
    assert.equal(entry.label, 'Keeper');
    assert.equal(entry.cid, 'bafy-v3');
    assert.equal(entry.versionCount, 3n);

    const [, cids] = await drafts.read.history([hash]);
    assert.deepEqual([...cids], ['bafy-v1', 'bafy-v2', 'bafy-v3']);
  });

  it('a V2 proxy created after setDraftsImplementation works end to end', async () => {
    assert.equal(getAddress(await d.factory.read.draftsImplementation()), getAddress(d.v2.address));
    assert.equal(await d.factory.read.draftsImplementationCount(), 2n);
    assert.equal(
      getAddress(await d.factory.read.getDraftsImplementationByVersion([2n])),
      getAddress(d.v2.address),
    );
    assert.equal(await drafts.read.NAME(), 'S2S Drafts Module V2');
    assert.equal(getAddress(await drafts.read.safe()), getAddress(d.safe.account.address!));

    const hash = genesis('factory-v2');
    await drafts.write.append([hash, 'bafy-factory-v2'], { account: d.safe.account });
    await drafts.write.setLabel([hash, 'Via factory'], { account: d.safe.account });

    assert.equal((await drafts.read.fetch([hash])).label, 'Via factory');
    assert.equal(await drafts.read.count(), 1n);
  });

  it('a V1 proxy upgrades in place: versions, order, author and the new label all read back', async () => {
    const hash = genesis('upgraded');
    const other = genesis('upgraded-second');

    // Two versions on V1, appended before the upgrade.
    await appendAsSafe(d, d.proxy, hash, 'bafy-before-v1');
    await appendAsSafe(d, d.proxy, hash, 'bafy-before-v2');
    await appendAsSafe(d, d.proxy, other, 'bafy-other');

    const authorBefore = getAddress(await d.drafts.read.authorOf([hash]));
    assert.equal(await d.drafts.read.versionCount([hash]), 2n);

    // The proxy is still V1's code, so its ABI has no label function yet.
    assert.equal(d.drafts.abi.some((x) => 'name' in x && x.name === 'setLabel'), false);

    // OZ 4.9.6's upgradeToAndCall forces the delegatecall; use upgradeTo.
    await d.drafts.write.upgradeTo([d.v2.address], { account: d.safe.account });

    const upgraded = await viem.getContractAt('DraftsModuleV2', d.proxy);

    // The label is a write that only exists after the upgrade.
    await upgraded.write.setLabel([hash, 'Upgraded label'], { account: d.safe.account });

    const entry = await upgraded.read.fetch([hash]);
    assert.equal(entry.genesis, hash);
    assert.equal(entry.cid, 'bafy-before-v2');
    assert.equal(entry.versionCount, 2n);
    assert.equal(entry.label, 'Upgraded label');
    assert.equal(getAddress(entry.author), authorBefore);

    const [timestamps, cids] = await upgraded.read.history([hash]);
    assert.deepEqual([...cids], ['bafy-before-v1', 'bafy-before-v2']);
    assert.equal(timestamps.length, 2);
    const blocks = await upgraded.read.blocksOf([hash]);
    assert.equal(blocks.length, 2);
    assert.ok(blocks[0]! > 0n && blocks[1]! >= blocks[0]!);

    assert.equal(getAddress(await upgraded.read.authorOf([hash])), authorBefore);
    assert.equal(await upgraded.read.count(), 2n);
    assert.equal(await upgraded.read.labelOf([other]), '');

    const all = await upgraded.read.fetchAll();
    assert.deepEqual(
      all.map((e) => e.genesis),
      [hash, other],
    );
    assert.deepEqual(
      all.map((e) => e.label),
      ['Upgraded label', ''],
    );

    // The role id is V1's id unchanged: discovery still finds the module.
    assert.equal(await upgraded.read.supportsInterface(['0xefb74036']), true);
    assert.equal(await upgraded.read.NAME(), 'S2S Drafts Module V2');
  });
});
