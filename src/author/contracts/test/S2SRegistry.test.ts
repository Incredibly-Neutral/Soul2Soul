import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { network } from 'hardhat';
import { encodeErrorResult, encodeFunctionData, getAddress, keccak256, zeroAddress } from 'viem';

/**
 * Registry suite: `S2SRegistry`, hardhat 3 + `node:test` + viem.
 *
 * The registry has no authorship check: an EOA is a valid owner, so successful
 * writes are plain wallet-client calls. Governance and the protocol Safe are
 * contracts (`MockGovernance`), because `initialize` requires code and each role
 * is `msg.sender`.
 */

const { viem, networkHelpers } = await network.create();
const publicClient = await viem.getPublicClient();

const COOLDOWN_SECONDS = 90 * 24 * 60 * 60;

type Hex = `0x${string}`;

const same = (a: string, b: string) => assert.equal(getAddress(a), getAddress(b));

/** viem wraps reverts: raw revert data and reason strings all live on the cause chain. */
function revertText(error: unknown): string {
  const parts: string[] = [];
  for (let e = error as any; e; e = e.cause) {
    if (typeof e.raw === 'string') parts.push(e.raw);
    if (typeof e.data === 'string') parts.push(e.data);
    if (typeof e.message === 'string') parts.push(e.message);
  }
  return parts.join('\n');
}

async function catchRevert(call: Promise<unknown>, label: string): Promise<unknown> {
  let caught: unknown;
  try {
    await call;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected a revert${label ? ` (${label})` : ''}, but the call succeeded`);
  return caught;
}

/** Assert the revert carries exactly the encoded custom error (and its arguments). */
async function assertError(
  abi: readonly unknown[],
  call: Promise<unknown>,
  name: string,
  args: readonly unknown[] = [],
) {
  const caught = await catchRevert(call, name);
  const expected = encodeErrorResult({ abi: abi as never, errorName: name, args: args as never });
  const text = revertText(caught);
  assert.ok(
    text.toLowerCase().includes(expected.toLowerCase()),
    `expected ${name} (${expected}), got:\n${text.slice(0, 500)}`,
  );
}

async function assertErrorName(abi: readonly unknown[], call: Promise<unknown>, name: string) {
  const caught = await catchRevert(call, name);
  assert.ok(
    revertText(caught).includes(name),
    `expected ${name}, got:\n${revertText(caught).slice(0, 500)}`,
  );
}

/** Deploy the implementation and its proxy, initialized in the proxy's constructor call. */
async function deployRegistry(protocolSafe: string, governance: string) {
  const implementation = await viem.deployContract('S2SRegistry');
  const initData = encodeFunctionData({
    abi: implementation.abi as never,
    functionName: 'initialize',
    args: [protocolSafe, governance],
  });
  const proxy = await viem.deployContract('RegistryProxy', [implementation.address, initData]);
  const registry = await viem.getContractAt('S2SRegistry', proxy.address);
  return { implementation, proxy, registry };
}

async function deployWorld() {
  const [deployer, alice, bob, stranger] = await viem.getWalletClients();
  const governance = await viem.deployContract('MockGovernance');
  const protocolSafe = await viem.deployContract('MockGovernance');
  const { implementation, proxy, registry } = await deployRegistry(
    protocolSafe.address,
    governance.address,
  );
  return {
    deployer,
    alice,
    bob,
    stranger,
    governance,
    protocolSafe,
    implementation,
    proxy,
    registry,
  };
}

type World = Awaited<ReturnType<typeof deployWorld>>;
type Wallet = World['alice'];

function registryCall(w: World, functionName: string, args: readonly unknown[]): Hex {
  return encodeFunctionData({ abi: w.registry.abi as never, functionName, args: args as never });
}

/** Governance acts through the mock: msg.sender at the registry is the governor. */
function asGovernor(w: World, functionName: string, args: readonly unknown[]) {
  return w.governance.write.execute([w.registry.address, registryCall(w, functionName, args)]);
}

/** The protocol Safe acts through its mock: msg.sender at the registry is the upgrader. */
function asProtocolSafe(w: World, functionName: string, args: readonly unknown[]) {
  return w.protocolSafe.write.execute([w.registry.address, registryCall(w, functionName, args)]);
}

const register = (w: World, who: Wallet, handle: string, location?: string) =>
  w.registry.write.register([handle, location ?? w.deployer.account.address], {
    account: who.account,
  });

const release = (w: World, who: Wallet) =>
  w.registry.write.release([], { account: who.account });

const setLocation = (w: World, who: Wallet, location: string) =>
  w.registry.write.setRecordsLocation([location], { account: who.account });

const reserve = (w: World, handles: string[]) => asGovernor(w, 'reserve', [handles]);
const unreserve = (w: World, handles: string[]) => asGovernor(w, 'unreserve', [handles]);
const assignReserved = (w: World, handle: string, owner: string, location: string) =>
  asGovernor(w, 'assignReserved', [handle, owner, location]);

describe('S2SRegistry', () => {
  let w: World;

  beforeEach(async () => {
    w = await deployWorld();
  });

  // ── Names ──────────────────────────────────────────────────────

  it('registers a free name for the caller', async () => {
    await register(w, w.alice, 'alice');
    same(await w.registry.read.resolve(['alice']), w.alice.account.address);
    assert.equal(await w.registry.read.nameOf([w.alice.account.address]), 'alice');

    const entry = await w.registry.read.entry(['alice']);
    same(entry.safe, w.alice.account.address);
    assert.equal(entry.handle, 'alice');
    assert.equal(entry.version, 1);
    same(entry.recordsLocation, w.deployer.account.address);
  });

  it('accepts 3 and 32 bytes, rejects 2 and 33', async () => {
    await register(w, w.alice, 'abc');
    same(await w.registry.read.resolve(['abc']), w.alice.account.address);

    const max = 'a'.repeat(32);
    await register(w, w.bob, max);
    same(await w.registry.read.resolve([max]), w.bob.account.address);

    await assertError(w.registry.abi as any[], register(w, w.stranger, 'ab'), 'InvalidLength');
    await assertError(
      w.registry.abi as any[],
      register(w, w.stranger, 'b'.repeat(33)),
      'InvalidLength',
    );
  });

  it('rejects uppercase and other invalid bytes at the byte index', async () => {
    // Byte indexes, not code point indexes: Cyrillic `а` is two bytes at 3, and
    // the zero-width space is three bytes at 2.
    const cases: Array<[string, bigint]> = [
      ['Alice', 0n],
      ['ab cd', 2n],
      ['ab_cd', 2n],
      ['ab.cd', 2n],
      ['abcа', 3n],
      ['ab\u200B', 2n],
    ];
    for (const [handle, index] of cases) {
      await assertError(w.registry.abi as any[], register(w, w.alice, handle), 'InvalidChar', [
        index,
      ]);
    }
    assert.equal(await w.registry.read.nameOf([w.alice.account.address]), '');
  });

  it('rejects leading, trailing and doubled hyphens', async () => {
    for (const handle of ['-ab', 'ab-', 'a--b', 'a-b--c']) {
      await assertError(w.registry.abi as any[], register(w, w.alice, handle), 'InvalidHyphen');
    }
  });

  it('skeletonOf folds characters, hyphens and the two pairs', async () => {
    assert.equal(await w.registry.read.skeletonOf(['alice']), 'allce');
    assert.equal(await w.registry.read.skeletonOf(['a1ice']), 'allce');
    assert.equal(await w.registry.read.skeletonOf(['al-ice']), 'allce');
    assert.equal(await w.registry.read.skeletonOf(['c0rn']), 'com');
    assert.equal(await w.registry.read.skeletonOf(['corn']), 'com');
    assert.equal(await w.registry.read.skeletonOf(['avv']), 'aw');
    assert.equal(await w.registry.read.skeletonOf(['silver']), 'sllver');
    assert.equal(await w.registry.read.skeletonOf(['r-n']), 'm');
    assert.equal(await w.registry.read.skeletonOf(['cor-n']), 'com');
    // Canonical even for input registration refuses.
    assert.equal(await w.registry.read.skeletonOf(['ALICE']), 'allce');
    assert.equal(await w.registry.read.skeletonOf(['A-1ICE']), 'allce');
  });

  it('a hyphen cannot split a pair: cor-n, corn and c0rn all fold to com', async () => {
    await register(w, w.alice, 'corn');
    await assertError(w.registry.abi as any[], register(w, w.bob, 'cor-n'), 'SkeletonTaken');
    await assertError(w.registry.abi as any[], register(w, w.bob, 'c0rn'), 'SkeletonTaken');
    await assertError(w.registry.abi as any[], register(w, w.bob, 'corn'), 'SkeletonTaken');
  });

  it('two spellings of one skeleton cannot both register, in either order', async () => {
    // A non-canonical spelling registered first blocks the canonical one.
    await register(w, w.alice, 'cor-n');
    await assertError(w.registry.abi as any[], register(w, w.bob, 'corn'), 'SkeletonTaken');
    await assertError(w.registry.abi as any[], register(w, w.stranger, 'c0rn'), 'SkeletonTaken');

    // The same pair the other way round, on a fresh registry.
    const reversed = await deployWorld();
    await register(reversed, reversed.alice, 'c0rn');
    await assertError(
      reversed.registry.abi as any[],
      register(reversed, reversed.bob, 'corn'),
      'SkeletonTaken',
    );
    await assertError(
      reversed.registry.abi as any[],
      register(reversed, reversed.bob, 'cor-n'),
      'SkeletonTaken',
    );

    // The `vv` pair folds the same way: dvvx and dwx share one skeleton.
    const vv = await deployWorld();
    await register(vv, vv.alice, 'dvvx');
    await assertError(vv.registry.abi as any[], register(vv, vv.bob, 'dwx'), 'SkeletonTaken');
  });

  it('one handle per address: a second register reverts AlreadyRegistered', async () => {
    await register(w, w.alice, 'alice');
    await assertError(w.registry.abi as any[], register(w, w.alice, 'bobcat'), 'AlreadyRegistered');
    assert.equal(await w.registry.read.nameOf([w.alice.account.address]), 'alice');
  });

  // ── Reservation ────────────────────────────────────────────────

  it('a reserved name is refused to everyone, through any skeleton spelling', async () => {
    await reserve(w, ['g0ld']);
    await assertError(w.registry.abi as any[], register(w, w.alice, 'gold'), 'Reserved');
    await assertError(w.registry.abi as any[], register(w, w.bob, 'g0ld'), 'Reserved');

    await unreserve(w, ['g0ld']);
    await register(w, w.alice, 'gold');
    same(await w.registry.read.resolve(['gold']), w.alice.account.address);
  });

  it('reserve and unreserve are governance-only and emit the skeleton', async () => {
    await assertError(
      w.registry.abi as any[],
      w.registry.write.reserve([['gold']], { account: w.stranger.account }),
      'NotGovernance',
    );

    await reserve(w, ['gold']);
    const setLogs = await publicClient.getContractEvents({
      address: w.registry.address,
      abi: w.registry.abi,
      eventName: 'ReservedSet',
      fromBlock: 0n,
    });
    assert.equal(setLogs.length, 1);
    assert.equal(setLogs[0]!.args.reserved, true);
    assert.equal(setLogs[0]!.args.skeletonHash, keccak256(new TextEncoder().encode('gold')));
    assert.equal(setLogs[0]!.args.handle, 'gold');

    await unreserve(w, ['gold']);
    const all = await publicClient.getContractEvents({
      address: w.registry.address,
      abi: w.registry.abi,
      eventName: 'ReservedSet',
      fromBlock: 0n,
    });
    assert.equal(all.length, 2);
    assert.equal(all[1]!.args.reserved, false);
    assert.equal(all[1]!.args.handle, 'gold');
  });

  it('assignReserved is governance-only, writes the owner, and keeps the name reserved', async () => {
    await reserve(w, ['gold']);

    await assertError(
      w.registry.abi as any[],
      w.registry.write.assignReserved(
        ['gold', w.alice.account.address, w.deployer.account.address],
        { account: w.stranger.account },
      ),
      'NotGovernance',
    );

    await assignReserved(w, 'gold', w.alice.account.address, w.deployer.account.address);
    same(await w.registry.read.resolve(['gold']), w.alice.account.address);
    assert.equal(await w.registry.read.nameOf([w.alice.account.address]), 'gold');

    // Kept reserved: another address cannot take it even after this one releases.
    await assertError(w.registry.abi as any[], register(w, w.bob, 'gold'), 'Reserved');

    await release(w, w.alice);
    await networkHelpers.time.increase(COOLDOWN_SECONDS);
    await assertError(w.registry.abi as any[], register(w, w.bob, 'gold'), 'Reserved');

    // The released reserved name returns to governance's pool, not to public
    // registration: governance can assign it again.
    await assignReserved(w, 'gold', w.bob.account.address, w.deployer.account.address);
    same(await w.registry.read.resolve(['gold']), w.bob.account.address);
  });

  it('reserve, unreserve and assignReserved refuse spellings register would refuse', async () => {
    const invalid: Array<[string, string, bigint[]]> = [
      ['', 'InvalidLength', []],
      ['ab', 'InvalidLength', []],
      ['Gold', 'InvalidChar', [0n]],
      ['-gold', 'InvalidHyphen', []],
      ['gold-', 'InvalidHyphen', []],
      ['g--old', 'InvalidHyphen', []],
    ];
    for (const [handle, error, args] of invalid) {
      await assertError(w.registry.abi as any[], reserve(w, [handle]), error, args);
      await assertError(w.registry.abi as any[], unreserve(w, [handle]), error, args);
      await assertError(
        w.registry.abi as any[],
        assignReserved(w, handle, w.alice.account.address, w.deployer.account.address),
        error,
        args,
      );
    }

    // A refused batch reserved nothing: `gold` is still free to register.
    assert.deepEqual([...(await w.registry.read.check(['gold']))], [true, 0]);
    await register(w, w.alice, 'gold');
  });

  it('assignReserved refuses a name that is not reserved', async () => {
    await assertError(
      w.registry.abi as any[],
      assignReserved(w, 'gold', w.alice.account.address, w.deployer.account.address),
      'Reserved',
    );
  });

  it('assignReserved keeps one handle per owner', async () => {
    await reserve(w, ['gold', 'silver']);
    await assignReserved(w, 'gold', w.alice.account.address, w.deployer.account.address);
    await assertError(
      w.registry.abi as any[],
      assignReserved(w, 'silver', w.alice.account.address, w.deployer.account.address),
      'AlreadyRegistered',
    );
  });

  // ── Release, cooldown, versions ────────────────────────────────

  it('release frees the name, starts the cooldown, and the next owner gets version 2', async () => {
    await register(w, w.alice, 'alice');
    const first = await w.registry.read.entry(['alice']);
    assert.equal(first.version, 1);
    assert.equal(await w.registry.read.versionOf(['alice']), 1);

    await release(w, w.alice);
    assert.equal(await w.registry.read.nameOf([w.alice.account.address]), '');
    same(await w.registry.read.resolve(['alice']), zeroAddress);
    const gone = await w.registry.read.entry(['alice']);
    same(gone.safe, zeroAddress);
    assert.equal(gone.handle, '');
    assert.equal(await w.registry.read.versionOf(['alice']), 1);

    const releasedLogs = await publicClient.getContractEvents({
      address: w.registry.address,
      abi: w.registry.abi,
      eventName: 'Released',
      fromBlock: 0n,
    });
    assert.equal(releasedLogs.length, 1);
    same(releasedLogs[0]!.args.safe!, w.alice.account.address);
    assert.equal(releasedLogs[0]!.args.skeletonHash, keccak256(new TextEncoder().encode('allce')));

    await assertErrorName(w.registry.abi as any[], register(w, w.bob, 'alice'), 'CoolingDown');
    await networkHelpers.time.increase(COOLDOWN_SECONDS);

    await register(w, w.bob, 'alice');
    const second = await w.registry.read.entry(['alice']);
    assert.equal(second.version, 2);
    assert.equal(await w.registry.read.versionOf(['alice']), 2);
    same(second.safe, w.bob.account.address);
  });

  it('the cooldown binds the releasing address too', async () => {
    await register(w, w.alice, 'alice');
    await release(w, w.alice);
    await assertErrorName(w.registry.abi as any[], register(w, w.alice, 'alice'), 'CoolingDown');
    await networkHelpers.time.increase(COOLDOWN_SECONDS);
    await register(w, w.alice, 'alice');
    same(await w.registry.read.resolve(['alice']), w.alice.account.address);
  });

  it('a new spelling of the same skeleton continues the version sequence', async () => {
    await register(w, w.alice, 'alice');
    await release(w, w.alice);
    assert.equal(await w.registry.read.versionOf(['alice']), 1);
    assert.equal(await w.registry.read.versionOf(['al-ice']), 1);

    await networkHelpers.time.increase(COOLDOWN_SECONDS + 1);
    await register(w, w.bob, 'al-ice');

    const entry = await w.registry.read.entry(['al-ice']);
    assert.equal(entry.version, 2);
    assert.equal(await w.registry.read.versionOf(['alice']), 2);
    assert.equal(await w.registry.read.versionOf(['al-ice']), 2);
  });

  it('release with no handle reverts NoHandle; setRecordsLocation too', async () => {
    await assertError(w.registry.abi as any[], release(w, w.alice), 'NoHandle');
    await assertError(
      w.registry.abi as any[],
      setLocation(w, w.alice, w.deployer.account.address),
      'NoHandle',
    );
  });

  it('setRecordsLocation moves the pointer and emits the handle hash', async () => {
    await register(w, w.alice, 'alice');
    const location = w.bob.account.address;
    await setLocation(w, w.alice, location);

    same((await w.registry.read.entry(['alice'])).recordsLocation, location);
    const logs = await publicClient.getContractEvents({
      address: w.registry.address,
      abi: w.registry.abi,
      eventName: 'RecordsLocationSet',
      fromBlock: 0n,
    });
    assert.equal(logs.length, 1);
    assert.equal(logs[0]!.args.handleHash, keccak256(new TextEncoder().encode('alice')));
    same(logs[0]!.args.location!, location);
  });

  // ── check ──────────────────────────────────────────────────────

  it('check reports every reason, and is caller-independent', async () => {
    const free = await w.registry.read.check(['fresh']);
    assert.deepEqual([free[0], free[1]], [true, 0]);
    const freeAgain = await w.registry.read.check(['fresh'], { account: w.stranger.account });
    assert.deepEqual([freeAgain[0], freeAgain[1]], [true, 0]);

    assert.equal((await w.registry.read.check(['Fresh']))[1], 1);
    assert.equal((await w.registry.read.check(['ab']))[1], 2);
    assert.equal((await w.registry.read.check(['-ab']))[1], 3);

    await reserve(w, ['gold']);
    assert.equal((await w.registry.read.check(['gold']))[1], 4);

    await register(w, w.alice, 'alice');
    assert.equal((await w.registry.read.check(['a1ice']))[1], 5);
    assert.equal((await w.registry.read.check(['alice']))[1], 7);
    assert.equal((await w.registry.read.check(['alice'], { account: w.bob.account }))[1], 7);

    await register(w, w.bob, 'cobalt');
    await release(w, w.bob);
    assert.equal((await w.registry.read.check(['cobalt']))[1], 6);
    assert.equal((await w.registry.read.check(['alice']))[1], 7);
  });

  // ── isAvailable ────────────────────────────────────────────────

  it('isAvailable is true for a free name', async () => {
    assert.equal(await w.registry.read.isAvailable(['fresh']), true);
    assert.equal(await w.registry.read.isAvailable(['fresh'], { account: w.stranger.account }), true);
  });

  it('isAvailable is false for an invalid character', async () => {
    assert.equal(await w.registry.read.isAvailable(['Fresh']), false);
  });

  it('isAvailable is false for a name that is too short', async () => {
    assert.equal(await w.registry.read.isAvailable(['ab']), false);
  });

  it('isAvailable is false for a hyphen at the edge', async () => {
    assert.equal(await w.registry.read.isAvailable(['-ab']), false);
  });

  it('isAvailable is false for a reserved name', async () => {
    await reserve(w, ['gold']);
    assert.equal(await w.registry.read.isAvailable(['gold']), false);
  });

  it('isAvailable is false for a taken skeleton', async () => {
    await register(w, w.alice, 'cor-n');
    assert.equal(await w.registry.read.isAvailable(['corn']), false);
  });

  it('isAvailable is false while cooling down after release', async () => {
    await register(w, w.bob, 'cobalt');
    await release(w, w.bob);
    assert.equal(await w.registry.read.isAvailable(['cobalt']), false);
  });

  it('isAvailable is false for an already registered name', async () => {
    await register(w, w.alice, 'alice');
    assert.equal(await w.registry.read.isAvailable(['alice']), false);
  });

  it('isAvailable and check agree on a table of inputs', async () => {
    await reserve(w, ['gold']);
    await register(w, w.alice, 'cor-n');
    await register(w, w.bob, 'cobalt');
    await release(w, w.bob);

    const handles = ['fresh', 'Fresh', 'ab', '-ab', 'gold', 'corn', 'cor-n', 'cobalt'];
    for (const handle of handles) {
      const [available, reason] = await w.registry.read.check([handle]);
      assert.equal(
        await w.registry.read.isAvailable([handle]),
        available,
        `isAvailable disagrees with check for ${handle} (reason ${reason})`,
      );
    }
  });

  // ── Governance surface ─────────────────────────────────────────

  it('governance has no function that can change a registered entry', async () => {
    await register(w, w.alice, 'alice');
    const before = await w.registry.read.entry(['alice']);

    const functions = (w.registry.abi as any[]).filter((item) => item.type === 'function');
    const names = functions.map((item) => item.name);
    for (const forbidden of [
      'setOwner',
      'setVersion',
      'setRecordsLocationFor',
      'releaseFor',
      'forceRelease',
      'transferHandle',
      'assignHandle',
      'setAuthorGate',
    ]) {
      assert.ok(!names.includes(forbidden), `the surface must not include ${forbidden}`);
    }
    const releaseFn = functions.find((item) => item.name === 'release');
    assert.equal(releaseFn.inputs.length, 0, 'release must only ever act on msg.sender');
    const assignFn = functions.find((item) => item.name === 'assignReserved');
    assert.deepEqual(
      assignFn.inputs.map((input: any) => input.type),
      ['string', 'address', 'address'],
    );

    const after = await w.registry.read.entry(['alice']);
    same(after.safe, before.safe);
    assert.equal(after.version, before.version);
    same(after.recordsLocation, before.recordsLocation);
  });

  it('transferGovernance is governance-only, refuses zero, and moves the role', async () => {
    await assertError(
      w.registry.abi as any[],
      w.registry.write.transferGovernance([w.stranger.account.address], {
        account: w.stranger.account,
      }),
      'NotGovernance',
    );
    await assertError(
      w.registry.abi as any[],
      asGovernor(w, 'transferGovernance', [zeroAddress]),
      'ZeroAddress',
    );

    const nextGovernor = await viem.deployContract('MockGovernance');
    await asGovernor(w, 'transferGovernance', [nextGovernor.address]);
    same(await w.registry.read.governance(), nextGovernor.address);

    const transferLogs = await publicClient.getContractEvents({
      address: w.registry.address,
      abi: w.registry.abi,
      eventName: 'GovernanceTransferred',
      fromBlock: 0n,
    });
    assert.equal(transferLogs.length, 1);

    await assertError(w.registry.abi as any[], reserve(w, ['gold']), 'NotGovernance');
    await nextGovernor.write.execute([w.registry.address, registryCall(w, 'reserve', [['gold']])]);
    await assertError(w.registry.abi as any[], register(w, w.alice, 'gold'), 'Reserved');
  });

  // ── Initialize ─────────────────────────────────────────────────

  it('the implementation cannot be initialized, and the proxy only once', async () => {
    const initializeData = encodeFunctionData({
      abi: w.registry.abi as never,
      functionName: 'initialize',
      args: [w.protocolSafe.address, w.governance.address],
    });

    await assertErrorName(
      w.registry.abi as any[],
      w.implementation.write.initialize([w.protocolSafe.address, w.governance.address]),
      'Initializable: contract is already initialized',
    );
    await assertErrorName(
      w.registry.abi as any[],
      w.governance.write.execute([w.proxy.address, initializeData]),
      'Initializable: contract is already initialized',
    );
  });

  it('initialize records a governance distinct from the protocol Safe', async () => {
    const otherGovernance = await viem.deployContract('MockGovernance');
    const { registry } = await deployRegistry(w.protocolSafe.address, otherGovernance.address);
    same(await registry.read.protocolSafe(), w.protocolSafe.address);
    same(await registry.read.governance(), otherGovernance.address);
  });

  it('initialize refuses a zero or code-less protocol Safe and governance', async () => {
    const cases: Array<[string, string, string]> = [
      [zeroAddress, w.governance.address, 'ZeroAddress'],
      [w.protocolSafe.address, zeroAddress, 'ZeroAddress'],
      [w.alice.account.address, w.governance.address, 'NotAContract'],
      [w.protocolSafe.address, w.alice.account.address, 'NotAContract'],
    ];
    for (const [protocolSafe, governance, error] of cases) {
      const implementation = await viem.deployContract('S2SRegistry');
      const initData = encodeFunctionData({
        abi: implementation.abi as never,
        functionName: 'initialize',
        args: [protocolSafe, governance],
      });
      await assertError(
        w.registry.abi as any[],
        viem.deployContract('RegistryProxy', [implementation.address, initData]),
        error,
      );
    }
  });

  // ── Upgrade ────────────────────────────────────────────────────

  it('a stranger cannot upgrade; the protocol Safe upgrades and all state survives', async () => {
    await register(w, w.alice, 'alice');
    await reserve(w, ['gold']);
    await register(w, w.bob, 'cobalt');
    await release(w, w.bob);

    const before = await w.registry.read.entry(['alice']);
    const implementationV2 = await viem.deployContract('S2SRegistryV2');

    await assertError(
      w.registry.abi as any[],
      w.registry.write.upgradeToAndCall([implementationV2.address, '0x'], {
        account: w.stranger.account,
      }),
      'NotProtocolSafe',
    );

    await asProtocolSafe(w, 'upgradeTo', [implementationV2.address]);
    const upgraded = await viem.getContractAt('S2SRegistryV2', w.proxy.address);
    assert.equal(await upgraded.read.implementationVersion(), 2n);

    same(await upgraded.read.resolve(['alice']), w.alice.account.address);
    assert.equal(await upgraded.read.nameOf([w.alice.account.address]), 'alice');
    const after = await upgraded.read.entry(['alice']);
    assert.equal(after.handle, before.handle);
    assert.equal(after.version, before.version);
    assert.equal(after.registeredAt, before.registeredAt);
    same(after.recordsLocation, before.recordsLocation);
    assert.equal(await upgraded.read.versionOf(['alice']), 1);
    assert.deepEqual([...(await upgraded.read.check(['gold']))], [false, 4]);
    assert.deepEqual([...(await upgraded.read.check(['cobalt']))], [false, 6]);
    same(await upgraded.read.protocolSafe(), w.protocolSafe.address);
    same(await upgraded.read.governance(), w.governance.address);
  });

  it('setProtocolSafe is protocol-Safe-only, moves upgrade rights and nothing else', async () => {
    const nextProtocolSafe = await viem.deployContract('MockGovernance');

    await assertError(
      w.registry.abi as any[],
      w.registry.write.setProtocolSafe([nextProtocolSafe.address], {
        account: w.stranger.account,
      }),
      'NotProtocolSafe',
    );
    await assertError(
      w.registry.abi as any[],
      asProtocolSafe(w, 'setProtocolSafe', [zeroAddress]),
      'ZeroAddress',
    );
    await assertError(
      w.registry.abi as any[],
      asProtocolSafe(w, 'setProtocolSafe', [w.alice.account.address]),
      'NotAContract',
    );
    await assertError(
      w.registry.abi as any[],
      asProtocolSafe(w, 'setProtocolSafe', [w.proxy.address]),
      'NotSelf',
    );

    await asProtocolSafe(w, 'setProtocolSafe', [nextProtocolSafe.address]);
    same(await w.registry.read.protocolSafe(), nextProtocolSafe.address);
    same(await w.registry.read.governance(), w.governance.address);

    const logs = await publicClient.getContractEvents({
      address: w.registry.address,
      abi: w.registry.abi,
      eventName: 'ProtocolSafeSet',
      fromBlock: 0n,
    });
    assert.equal(logs.length, 1);
    same(logs[0]!.args.protocolSafe!, nextProtocolSafe.address);

    const implementationV2 = await viem.deployContract('S2SRegistryV2');
    await assertError(
      w.registry.abi as any[],
      asProtocolSafe(w, 'upgradeTo', [implementationV2.address]),
      'NotProtocolSafe',
    );
    await nextProtocolSafe.write.execute([
      w.registry.address,
      registryCall(w, 'upgradeTo', [implementationV2.address]),
    ]);
    const upgraded = await viem.getContractAt('S2SRegistryV2', w.proxy.address);
    assert.equal(await upgraded.read.implementationVersion(), 2n);
  });

  it('Registered carries the handle, owner and version', async () => {
    await register(w, w.alice, 'alice');
    const logs = await publicClient.getContractEvents({
      address: w.registry.address,
      abi: w.registry.abi,
      eventName: 'Registered',
      fromBlock: 0n,
    });
    assert.equal(logs.length, 1);
    assert.equal(logs[0]!.args.handle, 'alice');
    assert.equal(logs[0]!.args.handleHash, keccak256(new TextEncoder().encode('alice')));
    assert.equal(logs[0]!.args.version, 1);
    same(logs[0]!.args.safe!, w.alice.account.address);
  });

  // ── Invariant ──────────────────────────────────────────────────

  it('fuzz: no two registered handles share a skeleton', async () => {
    // A deterministic generator, so a failure reproduces. Each base word is
    // registered once, then two generated variants that collapse to the same
    // skeleton must read as skeleton-taken.
    let seed = 0x5eed;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const wallets = await viem.getWalletClients();
    const bases = ['alice', 'bison', 'corn', 'ember', 'raven', 'silver', 'otter', 'wolves'];
    const registered: string[] = [];
    const skeletons = new Set<string>();

    for (let b = 0; b < bases.length; b++) {
      const base = bases[b]!;
      await register(w, wallets[b]!, base);
      registered.push(base);
      const baseSkeleton = await w.registry.read.skeletonOf([base]);

      const variants: string[] = [];
      for (let i = 0; i < base.length; i++) {
        const c = base[i]!;
        if (c === 'i') variants.push(base.slice(0, i) + '1' + base.slice(i + 1));
        if (c === 'i') variants.push(base.slice(0, i) + 'l' + base.slice(i + 1));
        if (c === 'o') variants.push(base.slice(0, i) + '0' + base.slice(i + 1));
        if (c === 's') variants.push(base.slice(0, i) + '5' + base.slice(i + 1));
        if (c === 'r' && base[i + 1] === 'n')
          variants.push(base.slice(0, i) + 'm' + base.slice(i + 2));
        if (c === 'v' && base[i + 1] === 'v')
          variants.push(base.slice(0, i) + 'w' + base.slice(i + 2));
        if (i > 0 && i < base.length - 1 && base[i - 1] !== '-' && base[i + 1] !== '-') {
          variants.push(base.slice(0, i) + '-' + base.slice(i));
        }
      }
      assert.ok(variants.length > 0, `no variant generated for ${base}`);

      const picked = new Set<number>();
      while (picked.size < Math.min(2, variants.length)) {
        picked.add(Math.floor(random() * variants.length));
      }
      for (const index of picked) {
        const variant = variants[index]!;
        assert.equal(
          await w.registry.read.skeletonOf([variant]),
          baseSkeleton,
          `${variant} must fold to ${base}'s skeleton`,
        );
        const [available, reason] = await w.registry.read.check([variant]);
        assert.equal(available, false, `${variant} must not be available`);
        assert.equal(reason, 5, `${variant} must report SkeletonTaken`);
      }

      assert.ok(!skeletons.has(baseSkeleton), `skeleton ${baseSkeleton} was registered twice`);
      skeletons.add(baseSkeleton);
    }

    for (const handle of registered) {
      const owner = await w.registry.read.resolve([handle]);
      assert.notEqual(getAddress(owner), getAddress(zeroAddress));
      assert.equal(await w.registry.read.nameOf([owner]), handle);
    }
    assert.equal(skeletons.size, registered.length);
  });

  it('invariant: resolve(nameOf(owner)) is the owner, for every registered owner', async () => {
    const pairs: Array<[string, Wallet]> = [
      ['alpha', w.deployer],
      ['bravo', w.alice],
      ['charlie', w.bob],
      ['delta', w.stranger],
    ];
    for (const [handle, owner] of pairs) {
      await register(w, owner, handle);
    }

    for (const [handle, owner] of pairs) {
      assert.equal(await w.registry.read.nameOf([owner.account.address]), handle);
      same(await w.registry.read.resolve([handle]), owner.account.address);
    }
  });
});
