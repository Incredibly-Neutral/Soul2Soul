// ============================================================================
// One author-record write through the Safe's records module.
//
// Shared by `works` and `tree`: a sole-owner key sends `setRecord` as a Safe
// self-call; a multisig gets the call back as `pending-safe` and nothing is
// sent. The caller reads the record back after a send — this helper never
// claims a write landed from a transaction hash.
// ============================================================================

import type { Address, Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import type { SafeRunnerHandle } from '../adapters/tx-runner';
import { solelyOwned, type SafeOwners } from './author-contracts';
import {
  sendRecordCall,
  setRecordCall,
  type RecordsCall,
  type RecordSendDeps,
} from './author-records';
import type { CliConfig } from './config';
import type { CliOut } from '../lib/out';

/** Where a write ended: sent, or waiting for the Safe's owners. */
export type AuthorRecordWriteState = 'written' | 'pending-safe';

/** The reads and the runner a write needs; a test replaces them whole. */
export interface AuthorRecordWriteDeps extends RecordSendDeps {
  readOwners(opts: { safe: Address; rpcUrl: string }): Promise<SafeOwners>;
}

export interface AuthorRecordWriteArgs {
  safe: Address;
  module: Address;
  key: string;
  value: string;
  privateKey: string;
  config: CliConfig;
  rpcUrl: string;
  out: CliOut;
}

export async function writeAuthorRecord(
  args: AuthorRecordWriteArgs,
  deps: AuthorRecordWriteDeps,
): Promise<{ state: AuthorRecordWriteState; safeTxs?: RecordsCall[] }> {
  const eoa = privateKeyToAccount(args.privateKey as Hex).address;
  const owners = await deps.readOwners({ safe: args.safe, rpcUrl: args.rpcUrl });
  const call = setRecordCall(args.module, args.key, args.value);
  if (!solelyOwned(owners, eoa)) {
    args.out.log(
      `the Safe ${args.safe} is not solely owned by this key; its owners must propose the write:`,
    );
    args.out.log(`  to:   ${call.to}`);
    args.out.log(`  data: ${call.data}`);
    return { state: 'pending-safe', safeTxs: [call] };
  }
  args.out.log(`writing the ${args.key} record on ${args.module}…`);
  await sendRecordCall(
    args.module,
    'setRecord',
    [args.key, args.value],
    { safe: args.safe, privateKey: args.privateKey },
    args.config,
    args.rpcUrl,
    deps,
  );
  return { state: 'written' };
}

// Re-exported so a command declares its deps with the same runner shape.
export type { SafeRunnerHandle };
