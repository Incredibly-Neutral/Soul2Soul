// The records contract that backs publications. It lives on mainnet: the
// resolver the name points at reads it directly, so a write here is what makes
// a publication resolve. Records were moved off Base in the L1 resolver change.
//
// Mainnet only for now. The manifest still names the Base `ensRecords`; a
// testnet run needs a per-chain address, which is the manifest's job, not a
// constant's.
export const RECORDS_CHAIN = 'L1';
export const RECORDS_ADDRESS = '0xe4b540D05646E4f4f09E38A74eEFf34231C908Bc';
