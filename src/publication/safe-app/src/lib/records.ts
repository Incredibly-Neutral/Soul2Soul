// The records contract that backs publications. It lives on mainnet, because
// the resolver the names point at reads it directly. Records were moved off
// Base in the L1 resolver change; this constant is mainnet-only until the
// manifest carries a per-chain records address.
export const L1_RECORDS_ADDRESS = '0xe4b540D05646E4f4f09E38A74eEFf34231C908Bc';
export const RECORDS_CHAIN_ID = 1;
