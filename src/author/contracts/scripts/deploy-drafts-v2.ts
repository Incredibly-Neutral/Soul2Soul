/**
 * Deploy `DraftsModuleV2` and point an existing `AuthorFactory` at it with
 * `setDraftsImplementation`.
 *
 * One implementation, no proxy. The factory's drafts pointer is what the next
 * `createDraftsModule(safe)` proxies onto, and it is `onlyDeployer` — so the key
 * this script runs with must be the factory's immutable `deployer()`. A run
 * against a factory whose `protocolSafe()` is zero is refused too: that value is
 * compared by the records implementation, and a zero there is a misconfigured
 * factory rather than a target.
 *
 * Nothing is installed on any Safe. An existing drafts proxy keeps its current
 * implementation until its Safe sends `upgradeTo(v2)`; `s2s author upgrade`
 * sends exactly that, one Safe at a time. The pointer move only decides what a
 * proxy created afterwards runs.
 *
 * `setDraftsImplementation` appends to the factory's drafts implementation
 * history, and that history is permanent. A second run is refused after the
 * deploy, before the set: if `draftsImplementation()` already equals the address
 * just deployed, the script exits 0 and sends nothing.
 *
 * Usage:
 *   cd src/author/contracts && pnpm deploy:draftsv2
 *
 * Requires in .env:
 *   PROTOCOL_PRIVATE_KEY            the factory's deployer key, pays gas
 *   S2S_AUTHOR_CONTRACTS_FACTORY    the live factory; there is no default
 *
 * Optional:
 *   VITE_DRPC_API_KEY               falls back to https://mainnet.base.org
 */

import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  isAddress,
  parseAbi,
  type Account,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { readFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { config } from 'dotenv';

config({ path: resolve(process.cwd(), '../../../.env') });

const __dirname = dirname(fileURLToPath(import.meta.url));
const artifactsRoot = resolve(__dirname, '../artifacts');

/** The reads this script gates on, and the one write it makes. */
const FACTORY_ABI = parseAbi([
  'function draftsImplementation() view returns (address)',
  'function protocolSafe() view returns (address)',
  'function deployer() view returns (address)',
  'function setDraftsImplementation(address implementation)',
]);

/** Hardhat 3 writes `artifacts/src/<Name>.sol/<Name>.json`. */
function artifactPath(name: string): string {
  const candidates = [
    resolve(artifactsRoot, `src/${name}.sol/${name}.json`),
    resolve(artifactsRoot, `${name}.sol/${name}.json`),
  ];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    console.error(`❌ Artifact not found. Looked in:\n   ${candidates.join('\n   ')}`);
    console.error('   Run `pnpm compile` first.');
    process.exit(1);
  }
  return found;
}

async function rpc<T>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
  }).then((r) => r.json());
  if (response.error) {
    throw new Error(`${method}: ${response.error.message ?? JSON.stringify(response.error)}`);
  }
  return response.result as T;
}

async function waitForAddress(rpcUrl: string, hash: `0x${string}`): Promise<string> {
  for (let i = 0; i < 30; i++) {
    const receipt = await rpc<{ contractAddress?: string } | null>(
      rpcUrl,
      'eth_getTransactionReceipt',
      [hash],
    );
    if (receipt?.contractAddress) return receipt.contractAddress;
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.error('❌ Timed out waiting for deploy receipt');
  process.exit(1);
}

/**
 * The wallet client, with its chain and local signer baked into the type.
 *
 * An address string here would make viem ask the RPC to sign
 * (`eth_sendTransaction`), which no hosted Base node offers. The account must
 * travel as an object so the key signs locally.
 */
type DeployClient = ReturnType<
  typeof createWalletClient<
    ReturnType<typeof http>,
    typeof base,
    ReturnType<typeof privateKeyToAccount>
  >
>;

async function deployArtifact(
  client: DeployClient,
  account: Account,
  label: string,
  artifact: { abi: unknown; bytecode: `0x${string}` },
  args: any[],
  rpcUrl: string,
): Promise<{ address: string; hash: `0x${string}` }> {
  if (!artifact.bytecode || artifact.bytecode === '0x') {
    console.error(`❌ No bytecode for ${label} — is it abstract?`);
    process.exit(1);
  }
  const hash = await client.deployContract({
    abi: artifact.abi as any,
    bytecode: artifact.bytecode,
    account,
    chain: base,
    args,
  });
  console.log(`   Deploy tx: ${hash}`);
  return { address: await waitForAddress(rpcUrl, hash), hash };
}

async function main() {
  const pk = process.env.PROTOCOL_PRIVATE_KEY;
  if (!pk) {
    console.error('❌ PROTOCOL_PRIVATE_KEY not set');
    process.exit(1);
  }

  const factoryInput = process.env.S2S_AUTHOR_CONTRACTS_FACTORY;
  if (!factoryInput || !isAddress(factoryInput)) {
    console.error(
      '❌ S2S_AUTHOR_CONTRACTS_FACTORY not set or not an address (there is no default)',
    );
    process.exit(1);
  }
  const factory = getAddress(factoryInput);

  const rpcUrl = process.env.VITE_DRPC_API_KEY
    ? `https://lb.drpc.live/base/${process.env.VITE_DRPC_API_KEY}`
    : 'https://mainnet.base.org';

  const account = privateKeyToAccount((pk.startsWith('0x') ? pk : `0x${pk}`) as `0x${string}`);
  const transport = http(rpcUrl);
  const client = createWalletClient({ account, chain: base, transport });
  const publicClient = createPublicClient({ chain: base, transport });

  const chainId = await publicClient.getChainId();
  if (chainId !== base.id) {
    console.error(`❌ RPC answers chainId ${chainId}, not Base (${base.id}). Refusing to deploy.`);
    process.exit(1);
  }

  const factoryCode = await publicClient.getCode({ address: factory });
  if (!factoryCode || factoryCode === '0x') {
    console.error(`❌ Factory ${factory} has no code on Base`);
    process.exit(1);
  }

  const protocolSafe = await publicClient.readContract({
    address: factory,
    abi: FACTORY_ABI,
    functionName: 'protocolSafe',
  });
  if (protocolSafe === '0x0000000000000000000000000000000000000000') {
    console.error(
      `❌ Factory ${factory} answers protocolSafe() zero; refusing to point a misconfigured factory at a new implementation`,
    );
    process.exit(1);
  }

  const deployer = await publicClient.readContract({
    address: factory,
    abi: FACTORY_ABI,
    functionName: 'deployer',
  });
  if (getAddress(deployer) !== account.address) {
    console.error(
      `❌ ${account.address} is not the factory's deployer (${deployer}); onlyDeployer would revert`,
    );
    process.exit(1);
  }

  const currentImplementation = getAddress(
    await publicClient.readContract({
      address: factory,
      abi: FACTORY_ABI,
      functionName: 'draftsImplementation',
    }),
  );

  console.log(`Deploying from ${account.address}`);
  console.log(`   Network: ${rpcUrl} (chainId ${chainId})`);
  console.log(`   Factory: ${factory}`);
  console.log(`   Deployer: ${deployer}`);
  console.log(`   Current drafts implementation: ${currentImplementation}\n`);

  console.log('1/2 Deploying DraftsModuleV2 (implementation)...');
  const artifact = JSON.parse(readFileSync(artifactPath('DraftsModuleV2'), 'utf-8'));
  const deployed = await deployArtifact(client, account, 'DraftsModuleV2', artifact, [], rpcUrl);
  const implementation = getAddress(deployed.address);
  console.log(`   ✅ DraftsModuleV2 at ${implementation}\n`);

  const latest = getAddress(
    await publicClient.readContract({
      address: factory,
      abi: FACTORY_ABI,
      functionName: 'draftsImplementation',
    }),
  );
  if (latest === implementation) {
    console.log(
      `Factory ${factory} already points at ${implementation}; setDraftsImplementation was not sent, so the history gained no duplicate.`,
    );
    process.exit(0);
  }

  console.log('2/2 setDraftsImplementation(implementation) on the factory...');
  const setHash = await client.writeContract({
    address: factory,
    abi: FACTORY_ABI,
    functionName: 'setDraftsImplementation',
    args: [implementation],
    account,
    chain: base,
  });
  const setReceipt = await publicClient.waitForTransactionReceipt({ hash: setHash });
  if (setReceipt.status !== 'success') {
    console.error(`❌ setDraftsImplementation failed in ${setHash}`);
    process.exit(1);
  }

  const recorded = getAddress(
    await publicClient.readContract({
      address: factory,
      abi: FACTORY_ABI,
      functionName: 'draftsImplementation',
    }),
  );
  if (recorded !== implementation) {
    console.error(`❌ Factory answers draftsImplementation() ${recorded}, not ${implementation}`);
    process.exit(1);
  }

  console.log(`   ✅ setDraftsImplementation in ${setHash}\n`);
  console.log('Deployed and set:\n');
  console.log(`  DraftsModuleV2 (implementation)   ${implementation}`);
  console.log(`  AuthorFactory                     ${factory}`);
  console.log(`  Deploy tx                         ${deployed.hash}`);
  console.log(`  setDraftsImplementation tx        ${setHash}\n`);
  console.log('Nothing is installed on any Safe by this deploy. Every Safe that already');
  console.log('has a drafts proxy must upgrade it in its own transaction:');
  console.log(`   upgradeTo(${implementation})  sent from the Safe`);
  console.log('  (not upgradeToAndCall — OZ 4.9.6 forces that delegatecall and this');
  console.log('   module has no fallback). `s2s author upgrade` sends the upgrade.');
  console.log('A drafts proxy created after this run is V2.');
}

main().catch((err) => {
  console.error('Deploy failed:', err);
  process.exit(1);
});
