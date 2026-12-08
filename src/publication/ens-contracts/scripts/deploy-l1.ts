/**
 * Deploy the L1 half of name resolution: the records contract (optional) and the
 * direct resolver that reads it in the same block.
 *
 * This replaces the CCIP-Read pair for anything that resolves a name: the
 * resolver answers `resolve(bytes,bytes)` and the legacy selectors itself, so a
 * client never sees `OffchainLookup` and no gateway sits between the name and the
 * record. The records contract is `ENSSubdomainRecordsContract`, deployed to
 * mainnet unchanged from `src/ENSL2nRecords.sol`.
 *
 * Deploy only. The last step is a Safe transaction the deployer cannot sign:
 * point `soul2soul.eth` at this resolver. For a wrapped parent that is
 * `nameWrapper.setResolver(node, resolver)`; otherwise it is
 * `registry.setResolver(node, resolver)`. The script prints the call it found.
 *
 * Usage:
 *   cd src/publication/ens-contracts
 *   pnpm compile                      # writes artifacts the script reads
 *   pnpm deploy:l1 --owner 0xSafe...
 *
 * Or reuse an existing records contract:
 *   pnpm deploy:l1 --records 0x... --owner 0xSafe...
 *
 * Requires in the repo .env:
 *   MAINNET_RPC_URL                   or VITE_DRPC_API_KEY
 *   DEPLOYER_PRIVATE_KEY              or PROTOCOL_PRIVATE_KEY; pays gas only
 *   PROTOCOL_SAFE_ADDRESS             default owner for a fresh records contract
 */

import {
  BaseError,
  HttpRequestError,
  TimeoutError,
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  type Abi,
  type Hex,
} from 'viem';
import { mainnet } from 'viem/chains';
import { privateKeyToAccount } from 'viem/accounts';
import { namehash } from 'viem/ens';
import { existsSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { config } from 'dotenv';

config({ path: fileURLToPath(new URL('../../../../.env', import.meta.url)) });

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACT_ROOT = resolve(PACKAGE_ROOT, 'artifacts');

const ENS_REGISTRY = getAddress('0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e');
const NAME_WRAPPER = getAddress('0xD4416b13d2b3a9aBae7AcD5D6C2BbDBE25686401');

const REGISTRY_ABI = [
  { type: 'function', name: 'setResolver', stateMutability: 'nonpayable', inputs: [{ name: 'node', type: 'bytes32' }, { name: 'resolver', type: 'address' }], outputs: [] },
] as const;

const NAME_WRAPPER_ABI = [
  { type: 'function', name: 'isWrapped', stateMutability: 'view', inputs: [{ name: 'node', type: 'bytes32' }], outputs: [{ name: '', type: 'bool' }] },
  { type: 'function', name: 'setResolver', stateMutability: 'nonpayable', inputs: [{ name: 'node', type: 'bytes32' }, { name: 'resolver', type: 'address' }], outputs: [] },
] as const;

type Artifact = { abi: Abi; bytecode: Hex };

function findArtifact(file: string, name: string): Artifact {
  const path = resolve(ARTIFACT_ROOT, `src/${file}.sol/${name}.json`);
  if (!existsSync(path)) {
    fail(
      `artifact missing: ${path}`,
      'Run `pnpm compile` in src/publication/ens-contracts first.',
    );
  }
  const artifact = JSON.parse(readFileSync(path, 'utf8'));
  if (!artifact.bytecode || artifact.bytecode === '0x') {
    fail(`${name} has no bytecode in ${path}.`, 'Recompile with `pnpm compile`.');
  }
  return { abi: artifact.abi, bytecode: artifact.bytecode };
}

function fail(message: string, fix: string): never {
  console.error(`x ${message}`);
  console.error(`  ${fix}`);
  process.exit(1);
}

function isTransportFailure(err: unknown): boolean {
  if (!(err instanceof BaseError)) return false;
  return Boolean(err.walk((e) => e instanceof HttpRequestError || e instanceof TimeoutError));
}

function arg(argv: string[], name: string): string | undefined {
  const flag = `--${name}`;
  const index = argv.indexOf(flag);
  if (index >= 0) return argv[index + 1];
  const inline = argv.find((a) => a.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}

function addressArg(argv: string[], name: string, envName: string): `0x${string}` | undefined {
  const raw = arg(argv, name) ?? process.env[envName];
  if (!raw) return undefined;
  if (!isAddress(raw)) fail(`${name}/${envName} is not an address: ${raw}`, 'Fix the value.');
  return getAddress(raw);
}

async function main() {
  const pk = process.env.DEPLOYER_PRIVATE_KEY ?? process.env.PROTOCOL_PRIVATE_KEY;
  if (!pk) fail('DEPLOYER_PRIVATE_KEY or PROTOCOL_PRIVATE_KEY not set.', 'Add one to the repo .env; it only pays gas.');

  const rpcUrl =
    process.env.MAINNET_RPC_URL ??
    (process.env.VITE_DRPC_API_KEY ? `https://lb.drpc.live/eth/${process.env.VITE_DRPC_API_KEY}` : 'https://ethereum-rpc.publicnode.com');

  const owner =
    addressArg(process.argv, 'owner', 'PROTOCOL_SAFE_ADDRESS') ??
    addressArg(process.argv, 'owner', 'CONTROLLER_SAFE_ADDRESS');
  const recordsArg = addressArg(process.argv, 'records', 'L1_RECORDS_ADDRESS');

  const account = privateKeyToAccount((pk.startsWith('0x') ? pk : `0x${pk}`) as `0x${string}`);
  const wallet = createWalletClient({ account, chain: mainnet, transport: http(rpcUrl) });
  const publicClient = createPublicClient({ chain: mainnet, transport: http(rpcUrl) });

  try {
    const chainId = await publicClient.getChainId();
    if (chainId !== mainnet.id) {
      fail(`RPC answers chain ${chainId}, not mainnet (${mainnet.id}).`, 'Point MAINNET_RPC_URL at Ethereum.');
    }
  } catch (err) {
    if (isTransportFailure(err)) fail(`RPC ${rpcUrl} did not answer.`, 'Set MAINNET_RPC_URL or VITE_DRPC_API_KEY.');
    throw err;
  }

  const balance = await publicClient.getBalance({ address: account.address });
  console.log(`Deployer: ${account.address} (${balance} wei)`);
  console.log(`RPC:      ${rpcUrl}\n`);

  let records = recordsArg;
  if (!records) {
    if (!owner) {
      fail(
        'No records contract given and no owner for a fresh one.',
        'Pass --owner 0xSafe or set PROTOCOL_SAFE_ADDRESS. The owner must be a Safe, not the deployer.',
      );
    }
    if (owner === account.address) {
      fail('The records owner is the deployer EOA.', 'Use the protocol or controller Safe: it alone authorizes writers.');
    }

    const artifact = findArtifact('ENSL2nRecords', 'ENSSubdomainRecordsContract');
    console.log(`Deploying records contract (owner ${owner}) ...`);
    const hash = await wallet.deployContract({
      abi: artifact.abi,
      bytecode: artifact.bytecode,
      args: [owner],
      account,
      chain: mainnet,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (!receipt.contractAddress) fail(`records deploy ${hash} produced no address.`, 'Check the receipt on Etherscan.');
    records = getAddress(receipt.contractAddress);
    console.log(`  records: ${records} (tx ${hash})\n`);
  } else {
    console.log(`Using records contract: ${records}\n`);
  }

  const registry = addressArg(process.argv, 'registry', 'ENS_REGISTRY_ADDRESS') ?? ENS_REGISTRY;
  const nameWrapper = addressArg(process.argv, 'namewrapper', 'NAME_WRAPPER_ADDRESS') ?? NAME_WRAPPER;

  const resolverArtifact = findArtifact('ENSResolverDirect', 'ENSResolverDirect');
  console.log('Deploying direct resolver ...');
  const hash = await wallet.deployContract({
    abi: resolverArtifact.abi,
    bytecode: resolverArtifact.bytecode,
    args: [records, registry, nameWrapper],
    account,
    chain: mainnet,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (!receipt.contractAddress) fail(`resolver deploy ${hash} produced no address.`, 'Check the receipt on Etherscan.');
  const resolver = getAddress(receipt.contractAddress);
  console.log(`  resolver: ${resolver} (tx ${hash})\n`);

  const node = namehash('soul2soul.eth');
  const wrapped = await publicClient
    .readContract({ address: nameWrapper, abi: NAME_WRAPPER_ABI, functionName: 'isWrapped', args: [node] })
    .catch(() => false);
  const target = wrapped ? nameWrapper : registry;
  const targetLabel = wrapped ? 'NameWrapper' : 'ENS registry';

  console.log('Next, from the Safe that owns soul2soul.eth:');
  if (!recordsArg) {
    console.log(`  1. records.authorizeCaller(<PKP address>, true)   # writers, or every publish reverts`);
    console.log(`  2. ${targetLabel}.setResolver(${node}, ${resolver})`);
  } else {
    console.log(`  ${targetLabel}.setResolver(${node}, ${resolver})`);
  }
  console.log('\nResolver calldata for a Safe transaction builder:');
  console.log(`  to:   ${target}`);
  console.log(`  data: ${encodeSetResolver(node, resolver)}\n`);
  console.log('Put the addresses in .env:');
  console.log(`  L1_RECORDS_ADDRESS=${records}`);
  console.log(`  ENS_RESOLVER_DIRECT_ADDRESS=${resolver}`);
}

function encodeSetResolver(node: `0x${string}`, resolver: `0x${string}`): string {
  return encodeFunctionData({ abi: REGISTRY_ABI, functionName: 'setResolver', args: [node, resolver] });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
