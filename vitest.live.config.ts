// ============================================================================
// The paid live suite — deliberately a separate vitest project.
//
// `pnpm test` uses each package's own vitest config and never collects this
// tier. The live suite runs from the repo root with `pnpm test:live`, which
// sets S2S_LIVE=1. The include is restricted to the `.live.test.ts` suffix so
// a stray unit test in `test/live` cannot become a paid test by accident.
// ============================================================================

import { defineConfig, mergeConfig } from 'vitest/config';

import base from './vitest.config.base';

export default mergeConfig(
  base,
  defineConfig({
    test: {
      include: ['test/live/**/*.live.test.ts'],
      root: '.',
      fileParallelism: false,
      testTimeout: 1_800_000,
      hookTimeout: 300_000,
    },
  }),
);
