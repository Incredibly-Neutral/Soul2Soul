import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, toHex } from 'viem';

/**
 * S2SPublicationModuleV0_2 keeps the V0_1 storage layout and appends a mapping
 * from (genesis, version index) to the version's objectId. These tests check
 * the contract's own surface, and that an existing V0_1 proxy upgrades to it
 * without moving the versions already written.
 */

const { viem } = await network.create();

type Hex = `0x${string}`;

const KIND: Hex = keccak256(toHex('s2s.module.publication'));
const ZERO32: Hex = `0x${'0'.repeat(64)}`;

const SET_ABI = parseAbi(['function setImplementation(bytes32 kind, address implementation)']);
const MODULE_ABI = parseAbi(['function moduleKind() view returns (bytes32)']);
const CREATE_ABI = parseAbi([
  'function createModule(address safe, bytes32 kind, bytes params) returns (address module, bool created)',
]);
const UPGRADE_ABI = parseAbi(['function upgradeToAndCall(address newImplementation, bytes data)']);

const setImplData = (kind: Hex, implementation: Hex): Hex =>
  encodeFunctionData({ abi: SET_ABI, functionName: 'setImplementation', args: [kind, implementation] });

const createData = (safe: Hex, kind: Hex, params: Hex): Hex =>
  encodeFunctionData({ abi: CREATE_ABI, functionName: 'createModule', args: [safe, kind, params] });

const upgradeData = (target: Hex): Hex =>
  encodeFunctionData({
    abi: UPGRADE_ABI,
    functionName: 'upgradeToAndCall',
    args: [target, encodeFunctionData({ abi: MODULE_ABI, functionName: 'moduleKind', args: [] })],
  });

const authorsParams = (authors: Hex[], devs: Hex[] = []): Hex =>
  encodeAbiParameters([{ type: 'address[]' }, { type: 'address[]' }], [authors, devs]);

const genesisFor = (author: Hex, firstCid: string): Hex =>
  keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'string' }], [author, firstCid]));

const objectIdFor = (label: string): Hex =>
  keccak256(encodeAbiParameters([{ type: 'string' }], [label]));

async function deploy() {
  const protocolSafe = await viem.deployContract('MockCaller');
  const factory = await viem.deployContract('S2SPublicationModulesFactoryV0_1', [protocolSafe.address]);
  const safe = await viem.deployContract('MockCaller');
  const author = (await viem.getWalletClients())[1].account.address as Hex;
  return { protocolSafe, factory, safe, author };
}

const v02Implementation = (factory: Hex, protocolSafe: Hex) =>
  viem.deployContract('S2SPublicationModuleV0_2', [factory, protocolSafe]);

const v01Implementation = (factory: Hex, protocolSafe: Hex) =>
  viem.deployContract('S2SPublicationModuleV0_1', [factory, protocolSafe]);

async function createModule(
  protocolSafe: { write: { exec: (args: [Hex, Hex]) => Promise<unknown> } },
  factory: { address: Hex; read: { moduleOf: (args: [Hex, Hex]) => Promise<Hex> } },
  safe: { address: Hex },
  impl: Hex,
  author?: Hex,
) {
  await protocolSafe.write.exec([factory.address, setImplData(KIND, impl)]);
  const params = author ? authorsParams([author]) : ('0x' as Hex);
  await safe.write.exec([factory.address, createData(safe.address, KIND, params)]);
  return factory.read.moduleOf([safe.address, KIND]);
}

describe('S2SPublicationModuleV0_2', () => {
  it('is accepted by the factory for its kind and reports VERSION 0.2', async () => {
    const { protocolSafe, factory, safe, author } = await deploy();
    const impl = await v02Implementation(factory.address, protocolSafe.address);

    assert.equal(await impl.read.moduleKind(), KIND);
    assert.equal((await impl.read.factory()).toLowerCase(), factory.address.toLowerCase());
    assert.equal(await impl.read.NAME(), 'S2S Publication Module');
    assert.equal(await impl.read.VERSION(), '0.2');

    const moduleAddress = await createModule(protocolSafe, factory, safe, impl.address as Hex, author);
    const module = await viem.getContractAt('S2SPublicationModuleV0_2', moduleAddress);
    assert.equal(await module.read.VERSION(), '0.2');
    assert.equal((await module.read.safe()).toLowerCase(), safe.address.toLowerCase());
    assert.equal(await module.read.canPublish([author]), true);
  });

  it('records objectId per version and returns the latest through getLatestObjectId', async () => {
    const { protocolSafe, factory, safe, author } = await deploy();
    const impl = await v02Implementation(factory.address, protocolSafe.address);
    const moduleAddress = await createModule(protocolSafe, factory, safe, impl.address as Hex, author);
    const module = await viem.getContractAt('S2SPublicationModuleV0_2', moduleAddress);

    const genesis = genesisFor(author, 'bafy-one');
    const first = objectIdFor('first');
    const second = objectIdFor('second');
    assert.notEqual(first, second);

    await module.write.makeOffer([genesis, first, 'bafy-one'], { account: author });
    assert.equal(await module.read.getLatestObjectId([genesis]), first);
    assert.equal((await module.read.getVersion([genesis, 0n])).cid, 'bafy-one');

    await module.write.makeOffer([genesis, second, 'bafy-two'], { account: author });
    assert.equal(await module.read.getLatestObjectId([genesis]), second);
    assert.equal(await module.read.getVersionCount([genesis]), 2n);
    assert.equal((await module.read.getVersion([genesis, 1n])).cid, 'bafy-two');
  });

  it('returns zero for an unknown genesis', async () => {
    const { protocolSafe, factory, safe } = await deploy();
    const impl = await v02Implementation(factory.address, protocolSafe.address);
    const moduleAddress = await createModule(protocolSafe, factory, safe, impl.address as Hex);
    const module = await viem.getContractAt('S2SPublicationModuleV0_2', moduleAddress);

    assert.equal(await module.read.getLatestObjectId([objectIdFor('unknown')]), ZERO32);
  });

  it('rejects a zero objectId', async () => {
    const { protocolSafe, factory, safe, author } = await deploy();
    const impl = await v02Implementation(factory.address, protocolSafe.address);
    const moduleAddress = await createModule(protocolSafe, factory, safe, impl.address as Hex, author);
    const module = await viem.getContractAt('S2SPublicationModuleV0_2', moduleAddress);

    const genesis = genesisFor(author, 'bafy-zero');
    await assert.rejects(
      module.write.makeOffer([genesis, ZERO32, 'bafy-zero'], { account: author }),
      /ZeroObjectId/,
    );
    assert.equal(await module.read.getVersionCount([genesis]), 0n);
  });

  it('upgrading a V0_1 proxy preserves old versions with zero objectId and records new ones', async () => {
    const { protocolSafe, factory, safe, author } = await deploy();
    const oldImpl = await v01Implementation(factory.address, protocolSafe.address);
    const newImpl = await v02Implementation(factory.address, protocolSafe.address);
    const moduleAddress = await createModule(
      protocolSafe,
      factory,
      safe,
      oldImpl.address as Hex,
      author,
    );

    const genesis = genesisFor(author, 'bafy-old-one');
    const oldModule = await viem.getContractAt('S2SPublicationModuleV0_1', moduleAddress);
    await oldModule.write.makeOffer([genesis, 'bafy-old-one'], { account: author });
    await oldModule.write.makeOffer([genesis, 'bafy-old-two'], { account: author });
    assert.equal(await oldModule.read.VERSION(), '0.1');

    await protocolSafe.write.exec([factory.address, setImplData(KIND, newImpl.address)]);
    await safe.write.exec([moduleAddress, upgradeData(newImpl.address)]);

    const module = await viem.getContractAt('S2SPublicationModuleV0_2', moduleAddress);
    assert.equal(await module.read.VERSION(), '0.2');
    assert.equal(await module.read.getVersionCount([genesis]), 2n);
    assert.equal((await module.read.getVersion([genesis, 0n])).cid, 'bafy-old-one');
    assert.equal((await module.read.getVersion([genesis, 1n])).cid, 'bafy-old-two');
    assert.equal(await module.read.getLatestObjectId([genesis]), ZERO32);

    const newObjectId = objectIdFor('after-upgrade');
    await module.write.makeOffer([genesis, newObjectId, 'bafy-new'], { account: author });
    assert.equal(await module.read.getVersionCount([genesis]), 3n);
    assert.equal(await module.read.getLatestObjectId([genesis]), newObjectId);
    assert.equal(await module.read.getLatest([genesis]).then((e) => e.cid), 'bafy-new');
  });
});
