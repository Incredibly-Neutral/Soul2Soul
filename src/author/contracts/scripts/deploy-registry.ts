/**
 * Deploy `S2SRegistry` on Base. The registry is an `ERC1967Proxy` over an
 * `S2SRegistry` implementation; the proxy is the address the CLI and readers
 * use. It is a name registry, upgradeable only by the protocol Safe.
 *
 * Usage:
 *   cd src/author/contracts && pnpm deploy:registry
 *
 * Requires in .env:
 *   PROTOCOL_PRIVATE_KEY    deployer key, pays gas
 *   PROTOCOL_SAFE_ADDRESS   the only upgrader of the proxy; must have code
 *
 * Optional:
 *   GOVERNANCE_ADDRESS      the registry's governance; defaults to the protocol
 *                           Safe. Must have code when set.
 *   RESERVED_HANDLES        comma-separated seed names to reserve. The deployer
 *                           cannot call `reserve` unless it is the governance
 *                           address, so the script prints the exact `to`/`data`
 *                           to execute from governance.
 *   VITE_DRPC_API_KEY       falls back to https://mainnet.base.org
 */

import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  parseAbi,
  type Account,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { readFileSync, existsSync } from 'fs';
import { createRequire } from 'module';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { config } from 'dotenv';

config({ path: resolve(process.cwd(), '../../../.env') });

const __dirname = dirname(fileURLToPath(import.meta.url));
const artifactsRoot = resolve(__dirname, '../artifacts');
const require = createRequire(import.meta.url);

const REGISTRY_ABI = parseAbi([
  'function initialize(address protocolSafe, address governance)',
  'function reserve(string[] handles)',
  'function protocolSafe() view returns (address)',
  'function governance() view returns (address)',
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
): Promise<string> {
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
  return waitForAddress(rpcUrl, hash);
}

function loadArtifact(name: string): { abi: unknown; bytecode: `0x${string}` } {
  return JSON.parse(readFileSync(artifactPath(name), 'utf-8'));
}

/** OpenZeppelin ships the proxy's compiled artifact in its package build. */
function loadProxyArtifact(): { abi: unknown; bytecode: `0x${string}` } {
  const path = require.resolve('@openzeppelin/contracts/build/contracts/ERC1967Proxy.json');
  return JSON.parse(readFileSync(path, 'utf-8'));
}

/**
 * The byte rules `register` and `reserve` apply, checked before anything is
 * sent: `reserve` validates the whole batch, so one bad seed would revert every
 * good one and leave nothing reserved.
 */
function handleProblem(handle: string): string | null {
  const bytes = new TextEncoder().encode(handle);
  if (bytes.length < 3 || bytes.length > 32) return `is ${bytes.length} bytes, not 3..32`;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    const allowed = (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39) || b === 0x2d;
    if (!allowed) return `has byte 0x${b.toString(16).padStart(2, '0')} at index ${i}`;
  }
  if (bytes[0] === 0x2d || bytes[bytes.length - 1] === 0x2d) {
    return 'starts or ends with a hyphen';
  }
  for (let i = 1; i < bytes.length; i++) {
    if (bytes[i] === 0x2d && bytes[i - 1] === 0x2d) return 'has a doubled hyphen';
  }
  return null;
}

/** A comma-separated env value, trimmed, blanks dropped, duplicates removed. */
function listFromEnv(name: string): string[] {
  const raw = process.env[name];
  if (!raw) return [];
  return [
    ...new Set(
      raw
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

async function main() {
  const pk = process.env.PROTOCOL_PRIVATE_KEY;
  if (!pk) {
    console.error('❌ PROTOCOL_PRIVATE_KEY not set');
    process.exit(1);
  }

  const protocolSafeInput = process.env.PROTOCOL_SAFE_ADDRESS;
  if (!protocolSafeInput || !isAddress(protocolSafeInput)) {
    console.error('❌ PROTOCOL_SAFE_ADDRESS not set or not an address (there is no default)');
    process.exit(1);
  }
  const protocolSafe = getAddress(protocolSafeInput);

  const governanceInput = process.env.GOVERNANCE_ADDRESS;
  if (governanceInput && !isAddress(governanceInput)) {
    console.error(`❌ GOVERNANCE_ADDRESS is not an address: ${governanceInput}`);
    process.exit(1);
  }
  const governance = governanceInput ? getAddress(governanceInput) : protocolSafe;

  const seeds = listFromEnv('RESERVED_HANDLES');
  const badSeed = seeds
    .map((seed) => [seed, handleProblem(seed)] as const)
    .find(([, problem]) => problem);
  if (badSeed) {
    console.error(`❌ RESERVED_HANDLES entry "${badSeed[0]}" ${badSeed[1]}. Nothing was deployed.`);
    process.exit(1);
  }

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

  const protocolSafeCode = await publicClient.getCode({ address: protocolSafe });
  if (!protocolSafeCode || protocolSafeCode === '0x') {
    console.error(
      `❌ PROTOCOL_SAFE_ADDRESS ${protocolSafe} has no code (the registry requires code)`,
    );
    process.exit(1);
  }

  const governanceCode = await publicClient.getCode({ address: governance });
  if (!governanceCode || governanceCode === '0x') {
    console.error(`❌ GOVERNANCE_ADDRESS ${governance} has no code (the registry requires code)`);
    process.exit(1);
  }

  console.log(`Deploying from ${account.address}`);
  console.log(`   Network: ${rpcUrl} (chainId ${chainId})`);
  console.log(`   Protocol Safe (upgrader): ${protocolSafe}`);
  console.log(`   Governance: ${governance}\n`);

  console.log('1/2 Deploying the S2SRegistry implementation...');
  const implementation = await deployArtifact(
    client,
    account,
    'S2SRegistry',
    loadArtifact('S2SRegistry'),
    [],
    rpcUrl,
  );
  console.log(`   ✅ S2SRegistry implementation at ${implementation}\n`);

  console.log('2/2 Deploying the ERC1967Proxy with initialize(protocolSafe, governance)...');
  const initData = encodeFunctionData({
    abi: REGISTRY_ABI,
    functionName: 'initialize',
    args: [protocolSafe, governance],
  });
  const registry = await deployArtifact(
    client,
    account,
    'ERC1967Proxy',
    loadProxyArtifact(),
    [implementation, initData],
    rpcUrl,
  );
  console.log(`   ✅ S2SRegistry proxy at ${registry}\n`);

  const recordedProtocolSafe = await publicClient.readContract({
    address: registry as `0x${string}`,
    abi: REGISTRY_ABI,
    functionName: 'protocolSafe',
  });
  const recordedGovernance = await publicClient.readContract({
    address: registry as `0x${string}`,
    abi: REGISTRY_ABI,
    functionName: 'governance',
  });
  if (getAddress(recordedProtocolSafe) !== protocolSafe) {
    console.error(
      `❌ Registry ${registry} answers protocolSafe ${recordedProtocolSafe}, not ${protocolSafe}`,
    );
    process.exit(1);
  }
  if (getAddress(recordedGovernance) !== governance) {
    console.error(
      `❌ Registry ${registry} answers governance ${recordedGovernance}, not ${governance}`,
    );
    process.exit(1);
  }

  if (seeds.length > 0) {
    const data = encodeFunctionData({ abi: REGISTRY_ABI, functionName: 'reserve', args: [seeds] });
    if (account.address === governance) {
      console.log(`Reserving ${seeds.length} seed handle(s) from the deployer...`);
      const hash = await client.writeContract({
        address: registry as `0x${string}`,
        abi: REGISTRY_ABI,
        functionName: 'reserve',
        args: [seeds],
        account,
        chain: base,
      });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success') {
        console.error(`❌ reserve reverted in ${hash}; nothing was reserved.`);
        process.exit(1);
      }
      console.log(`   ✅ Reserved in ${hash}\n`);
    } else {
      console.log(`Reserved seed list: ${seeds.length} name(s) from RESERVED_HANDLES.`);
      console.log('The deployer is not governance, so this is not sent. Execute from governance:');
      console.log(`   to:   ${registry}`);
      console.log(`   data: ${data}\n`);
    }
  }

  console.log('Deployed on Base:\n');
  console.log(`  S2SRegistry implementation  ${implementation}`);
  console.log(`  S2SRegistry proxy           ${registry}\n`);
  console.log('The proxy is the registry. The CLI and readers use the proxy address.');
  console.log('The implementation address is not the registry and must not be configured.');
  console.log(`The proxy is upgradeable only by the protocol Safe ${protocolSafe}.`);
}

main().catch((err) => {
  console.error('Deploy failed:', err);
  process.exit(1);
});
