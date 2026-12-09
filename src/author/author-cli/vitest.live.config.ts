// ============================================================================
// The paid live suite — deliberately a separate vitest project.
//
// `pnpm test` uses vitest.config.ts and only sees `test/**/*.test.ts`; nothing
// here is collected by it. The live suite runs through `pnpm test:live`, which
// sets S2S_LIVE=1 and builds the CLI first. The include is restricted to the
// `.live.test.ts` suffix so a stray unit test in this directory cannot become a
// paid test by accident.
// ============================================================================

import { fileURLToPath } from 'node:url';

import { defineConfig, mergeConfig } from 'vitest/config';

import base from '../../../vitest.config.base';

export default mergeConfig(
  base,
  defineConfig({
    resolve: {
      alias: {
        // Preflight imports the shared resolvers. Resolve them to source, like
        // the unit suite, so a stale dist cannot disagree with the CLI bundle
        // the same run built.
        '@s2s/soul2soul-shared': fileURLToPath(new URL('../../shared/src', import.meta.url)),
      },
    },
    test: {
      include: ['test-live/**/*.live.test.ts'],
      root: '.',
      fileParallelism: false,
      testTimeout: 1_800_000,
      hookTimeout: 300_000,
    },
  }),
);
