// ============================================================================
// Tree — the pure author tree model and its CAR resolver.
//
// Action-safe: no I/O, no node builtins, no zod, no ethers, no yaml. Exported
// from the root barrel and from `./lit-actions` (INV-7); `authoring/index.ts`
// re-exports it so existing host imports keep working.
// ============================================================================

export * from './tree';
export * from './cid';
export * from './cbor';
export * from './car';
export * from './resolve';
