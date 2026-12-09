// ============================================================================
// The paid live suite — deliberately a separate vitest project.
//
// `pnpm test` uses each package's own vitest config and never collects this
// tier. The live suite runs from the repo root with `pnpm test:live`, which
// sets S2S_LIVE=1. The include is restricted to the `.live.test.ts` suffix so
// a stray unit test in `test/live` cannot become a paid test by accident.
// ============================================================================

import { fileURLToPath } from 'node:url';

import { defineConfig, mergeConfig } from 'vitest/config';

import base from './vitest.config.base';

export default mergeConfig(
  base,
  defineConfig({
    resolve: {
      alias: {
        '@s2s/soul2soul-shared': fileURLToPath(new URL('./src/shared/src', import.meta.url)),
        '@s2s/publication-contracts': fileURLToPath(
          new URL('./src/publication/contracts', import.meta.url),
        ),
      },
    },
    test: {
      include: ['test/live/**/*.live.test.ts'],
      root: '.',
      fileParallelism: false,
      testTimeout: 1_800_000,
      hookTimeout: 300_000,
    },
  }),
);
