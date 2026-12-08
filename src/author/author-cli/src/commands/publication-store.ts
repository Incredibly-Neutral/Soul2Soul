// ============================================================================
// The publication-store command table: what `publication new` recorded.
//
// Kept in its own module (not `index.ts`) because it is the dispatch table
// `cli.ts` consults *before* `buildContext` — importing `index.ts` would drag
// the content commands and the Filecoin adapter in, which is exactly what this
// read must not need.
// ============================================================================

import type { StoreCommandSpec } from '../lib/command';
import { publicationList } from './publication-list';

/** `s2s publication` — recorded publications; no context needed. */
export const publicationStoreCommands: readonly StoreCommandSpec[] = [publicationList];

export function findPublicationStoreCommand(name: string): StoreCommandSpec | undefined {
  return publicationStoreCommands.find((command) => command.name === name);
}
