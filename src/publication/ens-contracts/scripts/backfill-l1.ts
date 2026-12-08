/**
 * Replay text records from the Base records contract onto the L1 one.
 *
 * The new resolver reads mainnet, so every publication node needs its
 * `contenthash_wrapped` (and the canonical node's `aliases` list) written to the
 * L1 records contract before the resolver is switched. Nodes are not
 * enumerable, so this scans `TextChanged` and keeps the latest value per
 * (node, key), then emits a Safe Transaction Builder batch.
 *
 * The Safe is the records contract's owner, and `onlyAuthorized` admits the
 * owner, so the batch needs no PKP.
 *
 * Usage:
 *   cd src/publication/ens-contracts
 *   pnpm backfill:l1 --l1 0xL1 --safe 0xOwner --from-block 12340000
 *
 * Requires in the repo .env:
 *   BASE_RECORDS_ADDRESS              default for --records
 *   BASE_RPC_URL                      or VITE_DRPC_API_KEY
 *
 * Options:
 *   --l1 <address>      L1 records contract to write (or L1_RECORDS_ADDRESS)
 *   --base <address>    Base records contract to read (or BASE_RECORDS_ADDRESS)
 *   --safe <address>    owner Safe, recorded in the metadata (or PROTOCOL_SAFE_ADDRESS)
 *   --from-block <n>    first Base block to scan (default 0, slow on a public RPC)
 *   --to-block <n>      last Base block (default latest)
 *   --key <name>        key to copy, repeatable (default contenthash_wrapped, aliases)
 *   --out <path>        output file (default .work/backfill-l1-records.json)
 *   --chunk <n>         nodes per Safe transaction (default 75)
 */

import {
  createPublicClient,
  getAddress,
  http,
  keccak256,
  toBytes,
  decodeEventLog,
  encodeFunctionData,
  parseAbiItem,
  type Hex,
} from 'viem';
import { base } from 'viem/chains';
import { writeFileSync, mkdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { config } from 'dotenv';

config({ path: fileURLToPath(new URL('../../../../.env', import.meta.url)) });

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const DEFAULT_KEYS = ['contenthash_wrapped', 'aliases'];
const MAX_SCAN_RANGE = 100_000n;

const TEXT_CHANGED = parseAbiItem(
  'event TextChanged(bytes32 indexed node, string indexed key, string value)',
);

const BATCH_ABI = [
  {
    inputs: [
      { internalType: 'bytes32[]', name: 'nodes', type: 'bytes32[]' },
      { internalType: 'address[]', name: 'addrs', type: 'address[]' },
      { internalType: 'string[][]', name: 'keys', type: 'string[][]' },
      { internalType: 'string[][]', name: 'values', type: 'string[][]' },
    ],
    name: 'batchSetRecords',
    outputs: [],
    stateMutability: 'nonpayable',
    type: 'function',
  },
] as const;

function fail(message: string, fix: string): never {
  console.error(`x ${message}`);
  console.error(`  ${fix}`);
  process.exit(1);
}

function arg(argv: string[], name: string): string | undefined {
  const flag = `--${name}`;
  const index = argv.indexOf(flag);
  if (index >= 0) return argv[index + 1];
  const inline = argv.find((a) => a.startsWith(`${flag}=`));
  return inline?.slice(flag.length + 1);
}

function allArgs(argv: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && argv[i + 1]) out.push(argv[i + 1]);
    if (argv[i].startsWith(`--${name}=`)) out.push(argv[i].slice(name.length + 3));
  }
  return out;
}

function address(value: string | undefined, label: string): `0x${string}` {
  if (!value) fail(`Missing ${label}.`, 'Pass it as a flag or set it in .env.');
  return getAddress(value);
}

const topic = keccak256(toBytes('TextChanged(bytes32,string,string)'));

async function main() {
  const l1Records = address(arg(process.argv, 'l1') ?? process.env.L1_RECORDS_ADDRESS, '--l1 / L1_RECORDS_ADDRESS');
  const baseRecords = address(arg(process.argv, 'base') ?? process.env.BASE_RECORDS_ADDRESS, '--base / BASE_RECORDS_ADDRESS');
  const safe = address(arg(process.argv, 'safe') ?? process.env.PROTOCOL_SAFE_ADDRESS, '--safe / PROTOCOL_SAFE_ADDRESS');

  const keys = new Set(allArgs(process.argv, 'key').length ? allArgs(process.argv, 'key') : DEFAULT_KEYS);
  const chunk = Number(arg(process.argv, 'chunk') ?? 75);
  if (!Number.isInteger(chunk) || chunk < 1) fail(`--chunk ${chunk} is not a positive integer.`, 'Use e.g. --chunk 50.');
  const outPath = resolve(
    REPO_ROOT,
    arg(process.argv, 'out') ?? '.work/backfill-l1-records.json',
  );

  const rpcUrl =
    process.env.BASE_RPC_URL ??
    (process.env.VITE_DRPC_API_KEY
      ? `https://lb.drpc.live/base/${process.env.VITE_DRPC_API_KEY}`
      : 'https://mainnet.base.org');
  const client = createPublicClient({ chain: base, transport: http(rpcUrl) });

  const latest = await client.getBlockNumber();

  async function fetchLogs(fromBlock: bigint, toBlock: bigint) {
    try {
      return await client.getLogs({
        address: baseRecords,
        fromBlock,
        toBlock,
        topics: [topic],
      });
    } catch (err) {
      if (toBlock > fromBlock) {
        const mid = fromBlock + (toBlock - fromBlock) / 2n;
        console.log(`  range ${fromBlock}..${toBlock} rejected, splitting`);
        return [...(await fetchLogs(fromBlock, mid)), ...(await fetchLogs(mid + 1n, toBlock))];
      }
      throw err;
    }
  }
  const from = BigInt(arg(process.argv, 'from-block') ?? 0n);
  const to = BigInt(arg(process.argv, 'to-block') ?? latest);
  if (from > to) fail(`--from-block ${from} is after --to-block ${to}.`, 'Swap them.');
  if (from === 0n && to - from > MAX_SCAN_RANGE) {
    console.log('Warning: scanning from block 0 is slow. Pass --from-block (the records contract deploy block).');
  }

  console.log(`Base records: ${baseRecords}`);
  console.log(`L1 records:   ${l1Records}`);
  console.log(`Scanning ${from}..${to} for ${[...keys].join(', ')}\n`);

  const keyTopics = new Map<string, string>();
  for (const key of keys) keyTopics.set(keccak256(toBytes(key)).toLowerCase(), key);

  const latestByNode = new Map<Hex, { keys: string[]; values: string[] }>();
  let scanned = from;

  while (scanned <= to) {
    const end = to < scanned + MAX_SCAN_RANGE ? to : scanned + MAX_SCAN_RANGE;
    const logs = await fetchLogs(scanned, end);
    for (const log of logs) {
      const keyTopic = (log.topics[2] ?? '').toLowerCase();
      const wanted = keyTopics.get(keyTopic);
      if (!wanted) continue;
      const decoded = decodeEventLog({ abi: [TEXT_CHANGED], data: log.data, topics: log.topics });
      const node = decoded.args.node;
      const value = decoded.args.value;
      const entry = latestByNode.get(node) ?? { keys: [], values: [] };
      const at = entry.keys.indexOf(wanted);
      if (at >= 0) entry.values[at] = value;
      else {
        entry.keys.push(wanted);
        entry.values.push(value);
      }
      latestByNode.set(node, entry);
    }
    console.log(`  ${scanned}..${end}: ${logs.length} events`);
    scanned = end + 1n;
  }

  const nodes = [...latestByNode.keys()];
  if (nodes.length === 0) {
    fail('No matching TextChanged events found.', 'Check --base, --from-block and the key names.');
  }
  const nonEmpty = nodes.filter((node) => {
    const entry = latestByNode.get(node)!;
    return entry.keys.some((key) => key === 'contenthash_wrapped' && entry.values[entry.keys.indexOf(key)] !== '');
  });

  // Raw calldata, not `contractMethod` + `contractInputsValues`: the Safe app
  // left `data` empty for the nested-array form and the Safe then called the
  // records contract with 0x, reverting inside execTransaction (GS013).
  const transactions = [];
  for (let i = 0; i < nodes.length; i += chunk) {
    const slice = nodes.slice(i, i + chunk);
    const data = encodeFunctionData({
      abi: BATCH_ABI,
      functionName: 'batchSetRecords',
      args: [
        slice,
        slice.map(() => '0x0000000000000000000000000000000000000000' as `0x${string}`),
        slice.map((node) => latestByNode.get(node)!.keys),
        slice.map((node) => latestByNode.get(node)!.values),
      ],
    });
    transactions.push({ to: l1Records, value: '0', data });
  }

  const batch = {
    version: '1.0',
    chainId: '1',
    createdAt: Date.now(),
    meta: {
      name: 's2s L1 records backfill',
      description: `Replay ${[...keys].join(', ')} from ${baseRecords} for ${nodes.length} nodes`,
      txBuilderVersion: '1.16.5',
      createdFromSafeAddress: safe,
    },
    transactions,
  };

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(batch, null, 2));

  console.log(`\n${nodes.length} nodes, ${nonEmpty.length} with a non-empty contenthash`);
  console.log(`Safe batch: ${transactions.length} tx, written to ${outPath}`);
  console.log('Load it in the Safe app under Transaction Builder, then execute.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
