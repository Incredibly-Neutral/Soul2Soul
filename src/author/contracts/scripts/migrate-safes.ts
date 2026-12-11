/**
 * One-off: move Safes deployed at Safe 1.4.1 onto the Safe 1.5.0 singleton.
 *
 * This is not a CLI command, not a package script and not a permanent surface.
 * It exists for one migration window and can be deleted when every Safe this
 * repo created answers `VERSION() == "1.5.0"`.
 *
 * It uses Safe's canonical `SafeMigration` at
 * 0x6439e7ABD8Bb915A5263094784C5CF561c4172AC (deployed on Base, chain 8453).
 * The swap is a DELEGATECALL from the old Safe to `migrateL2WithFallbackHandler()`,
 * which writes storage slot 0 (`masterCopy`) and the fallback-handler slot in
 * the Safe's own storage. The 1.4.1 code executes the swap; the next call runs
 * 1.5.0.
 *
 * Before each transaction the script reads `SAFE_L2_SINGLETON()`,
 * `SAFE_FALLBACK_HANDLER()` and `SAFE_SINGLETON()` on the canonical contract
 * and refuses unless the first two are the 1.5.0 pair this repo pins, the
 * Safe answers `VERSION() == "1.4.1"`, and slot 0 is not already the 1.5.0
 * singleton.
 *
 * What it does per Safe:
 *   1. reads slot 0, and skips a Safe already at the target;
 *   2. reads `VERSION()` through the proxy and requires 1.4.1;
 *   3. builds the Safe transaction — `to` = SafeMigration, `data` =
 *      `migrateL2WithFallbackHandler()`, `operation` = 1, the Safe's current
 *      nonce — and prints it with the EIP-712 safeTxHash.
 *
 * Nothing is sent without `--broadcast` and an explicit `--private-key`.
 * `--broadcast` only works when the key is an owner and the Safe's threshold
 * is 1: a threshold above 1 needs the owners' signatures through the Safe
 * Transaction Service, and this script does not queue proposals. After a
 * broadcast it requires `VERSION() == "1.5.0"` and the fallback handler
 * (`getFallbackHandler()`, else the handler storage slot) to be 0x3EfC….
 *
 * Usage (from `src/author/contracts`):
 *   pnpm exec tsx scripts/migrate-safes.ts --safes 0xSafe1,0xSafe2
 *   pnpm exec tsx scripts/migrate-safes.ts --file safes.json
 *   pnpm exec tsx scripts/migrate-safes.ts --safes 0xSafe --broadcast --private-key 0x…
 *
 * Inputs:
 *   --safes <a,b>            comma-separated Safe addresses
 *   --file <path>            JSON array of addresses, or { "safes": [...] }
 *   --rpc <url>              RPC; defaults to Base via VITE_DRPC_API_KEY or mainnet.base.org
 *   --broadcast              send the Safe transaction instead of only printing it
 *   --private-key <hex>      the Safe owner's key; required with --broadcast
 *
 * `VERSION()` and the slot are read from the Safe proxy, not the singleton, so
 * the values are exactly what a call through the Safe returns. The safeTxHash
 * is the same EIP-712 struct `Safe.getTransactionHash` uses; it must be, or
 * the owner's signature recovers to a different address.
 */

import { readFileSync } from 'fs';
import { resolve } from 'path';

import { config } from 'dotenv';
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  http,
  isAddress,
  parseAbi,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

config({ path: resolve(process.cwd(), '../../../.env') });

/** Safe's canonical migration contract; `@safe-global/safe-deployments` lists Base 8453. */
const SAFE_MIGRATION: Address = '0x6439e7ABD8Bb915A5263094784C5CF561c4172AC';

/** The 1.5.0 pair this repo creates new Safes with. */
const TARGET_SINGLETON: Address = '0xEdd160fEBBD92E350D4D398fb636302fccd67C7e';
const TARGET_FALLBACK_HANDLER: Address = '0x3EfCBb83A4A7AfcB4F68D501E2c2203a38be77f4';

/** `keccak256("fallback_manager.handler.address")`, where a Safe stores its handler. */
const FALLBACK_HANDLER_SLOT =
  '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5' as Hex;

const MIGRATION_ABI = parseAbi([
  'function SAFE_SINGLETON() view returns (address)',
  'function SAFE_L2_SINGLETON() view returns (address)',
  'function SAFE_FALLBACK_HANDLER() view returns (address)',
  'function migrateL2WithFallbackHandler()',
]);

const SAFE_ABI = parseAbi([
  'function VERSION() view returns (string)',
  'function nonce() view returns (uint256)',
  'function getThreshold() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getFallbackHandler() view returns (address)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) returns (bool)',
]);

const SAFE_TX_TYPES = {
  SafeTx: [
    { name: 'to', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'data', type: 'bytes' },
    { name: 'operation', type: 'uint8' },
    { name: 'safeTxGas', type: 'uint256' },
    { name: 'baseGas', type: 'uint256' },
    { name: 'gasPrice', type: 'uint256' },
    { name: 'gasToken', type: 'address' },
    { name: 'refundReceiver', type: 'address' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

const ZERO = '0x0000000000000000000000000000000000000000' as Address;

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const has = (name: string): boolean => process.argv.includes(name);

function die(message: string): never {
  console.error(`❌ ${message}`);
  process.exit(1);
}

function readSafes(): Address[] {
  const inline = arg('--safes');
  const file = arg('--file');
  let raw: unknown;
  if (inline !== undefined) {
    raw = inline
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
  } else if (file !== undefined) {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    raw = Array.isArray(parsed) ? parsed : (parsed as { safes?: unknown } | null)?.safes;
  } else {
    die('pass --safes 0x…,0x… or --file safes.json');
  }
  if (!Array.isArray(raw) || raw.length === 0) die('the Safe list is empty');
  return raw.map((value) => {
    if (typeof value !== 'string' || !isAddress(value)) die(`not an address: ${String(value)}`);
    return getAddress(value);
  });
}

type Client = ReturnType<typeof createPublicClient>;

/** Slot 0 of a Safe proxy is its `masterCopy`, left-padded to 32 bytes. */
async function slotAddress(client: Client, safe: Address, slot: Hex): Promise<Address> {
  const word = await client.getStorageAt({ address: safe, slot });
  if (word === undefined) die(`${safe}: the RPC returned no storage at ${slot}`);
  return getAddress(`0x${word.slice(-40)}`);
}

async function versionOf(client: Client, safe: Address): Promise<string> {
  return client.readContract({ address: safe, abi: SAFE_ABI, functionName: 'VERSION' });
}

/** `getFallbackHandler()` when the installed handler answers it, else the storage slot. */
async function fallbackHandlerOf(client: Client, safe: Address): Promise<Address> {
  try {
    return await client.readContract({
      address: safe,
      abi: SAFE_ABI,
      functionName: 'getFallbackHandler',
    });
  } catch {
    return slotAddress(client, safe, FALLBACK_HANDLER_SLOT);
  }
}

function safeTxHash(input: { chainId: number; safe: Address; data: Hex; nonce: bigint }): Hex {
  return hashTypedData({
    domain: { chainId: input.chainId, verifyingContract: input.safe },
    types: SAFE_TX_TYPES,
    primaryType: 'SafeTx',
    message: {
      to: SAFE_MIGRATION,
      value: 0n,
      data: input.data,
      operation: 1,
      safeTxGas: 0n,
      baseGas: 0n,
      gasPrice: 0n,
      gasToken: ZERO,
      refundReceiver: ZERO,
      nonce: input.nonce,
    },
  });
}

async function main(): Promise<void> {
  const safes = readSafes();
  const rpcUrl =
    arg('--rpc') ??
    (process.env.VITE_DRPC_API_KEY
      ? `https://lb.drpc.live/base/${process.env.VITE_DRPC_API_KEY}`
      : 'https://mainnet.base.org');

  const publicClient = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await publicClient.getChainId();
  if (chainId !== 8453) die(`this migration is Base-only; the RPC answered chain ${chainId}`);

  const broadcast = has('--broadcast');
  const privateKey = arg('--private-key');
  if (broadcast && privateKey === undefined) die('--broadcast needs an explicit --private-key');

  const wallet =
    privateKey === undefined
      ? undefined
      : createWalletClient({
          account: privateKeyToAccount(
            (privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`) as Hex,
          ),
          transport: http(rpcUrl),
        });

  const migrationCode = await publicClient.getCode({ address: SAFE_MIGRATION });
  if (!migrationCode || migrationCode === '0x') {
    die(`no code at SafeMigration ${SAFE_MIGRATION} on chain ${chainId}`);
  }
  const [l2Singleton, fallbackHandler, l1Singleton] = await Promise.all([
    publicClient.readContract({
      address: SAFE_MIGRATION,
      abi: MIGRATION_ABI,
      functionName: 'SAFE_L2_SINGLETON',
    }),
    publicClient.readContract({
      address: SAFE_MIGRATION,
      abi: MIGRATION_ABI,
      functionName: 'SAFE_FALLBACK_HANDLER',
    }),
    publicClient.readContract({
      address: SAFE_MIGRATION,
      abi: MIGRATION_ABI,
      functionName: 'SAFE_SINGLETON',
    }),
  ]);
  if (l2Singleton.toLowerCase() !== TARGET_SINGLETON.toLowerCase()) {
    die(`SafeMigration reports SAFE_L2_SINGLETON ${l2Singleton}, not ${TARGET_SINGLETON}`);
  }
  if (fallbackHandler.toLowerCase() !== TARGET_FALLBACK_HANDLER.toLowerCase()) {
    die(
      `SafeMigration reports SAFE_FALLBACK_HANDLER ${fallbackHandler}, not ${TARGET_FALLBACK_HANDLER}`,
    );
  }
  console.log(
    `chain ${chainId} · SafeMigration ${SAFE_MIGRATION} (L2 singleton ${l2Singleton}, ` +
      `L1 singleton ${l1Singleton}, handler ${fallbackHandler})`,
  );

  for (const safe of safes) {
    const code = await publicClient.getCode({ address: safe });
    if (!code || code === '0x') {
      console.log(`skip ${safe}: no code on chain ${chainId}`);
      continue;
    }

    const current = await slotAddress(publicClient, safe, '0x0');
    if (current.toLowerCase() === TARGET_SINGLETON.toLowerCase()) {
      console.log(`skip ${safe}: already at ${TARGET_SINGLETON}`);
      continue;
    }

    const version = await versionOf(publicClient, safe);
    if (version !== '1.4.1') {
      die(`${safe}: VERSION() is ${version}, not 1.4.1; this migration only moves 1.4.1 Safes`);
    }

    const nonce = await publicClient.readContract({
      address: safe,
      abi: SAFE_ABI,
      functionName: 'nonce',
    });
    const data = encodeFunctionData({
      abi: MIGRATION_ABI,
      functionName: 'migrateL2WithFallbackHandler',
    });
    const hash = safeTxHash({ chainId, safe, data, nonce: BigInt(nonce) });

    console.log(`\n${safe}`);
    console.log(`  current singleton ${current} (VERSION ${version})`);
    console.log(`  to                ${SAFE_MIGRATION}`);
    console.log(`  data              ${data}`);
    console.log(`  operation         1 (DELEGATECALL)`);
    console.log(`  nonce             ${nonce}`);
    console.log(`  safeTxHash        ${hash}`);

    if (!broadcast || wallet === undefined) {
      console.log('  dry run: nothing sent (pass --broadcast --private-key to execute)');
      continue;
    }

    const owners = await publicClient.readContract({
      address: safe,
      abi: SAFE_ABI,
      functionName: 'getOwners',
    });
    const signer = wallet.account.address;
    if (!owners.some((owner) => owner.toLowerCase() === signer.toLowerCase())) {
      die(`${safe}: ${signer} is not an owner`);
    }
    const threshold = await publicClient.readContract({
      address: safe,
      abi: SAFE_ABI,
      functionName: 'getThreshold',
    });
    if (threshold !== 1n) {
      die(
        `${safe}: threshold is ${threshold}; this script can only execute a 1-of-N Safe. ` +
          'Queue the printed transaction through the Safe Transaction Service instead.',
      );
    }

    const signature = await wallet.account.sign({ hash });
    const txHash = await wallet.writeContract({
      address: safe,
      abi: SAFE_ABI,
      functionName: 'execTransaction',
      args: [SAFE_MIGRATION, 0n, data, 1, 0n, 0n, 0n, ZERO, ZERO, signature],
    });
    console.log(`  sent ${txHash}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') die(`${safe}: execTransaction reverted (${txHash})`);

    const afterVersion = await versionOf(publicClient, safe);
    if (afterVersion !== '1.5.0') die(`${safe}: executed, but VERSION() is ${afterVersion}`);
    const afterHandler = await fallbackHandlerOf(publicClient, safe);
    if (afterHandler.toLowerCase() !== TARGET_FALLBACK_HANDLER.toLowerCase()) {
      die(`${safe}: executed, but the fallback handler is ${afterHandler}`);
    }
    const afterSingleton = await slotAddress(publicClient, safe, '0x0');
    if (afterSingleton.toLowerCase() !== TARGET_SINGLETON.toLowerCase()) {
      die(`${safe}: executed, but slot 0 is ${afterSingleton}`);
    }
    console.log(`  moved to ${TARGET_SINGLETON} · handler ${afterHandler}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
