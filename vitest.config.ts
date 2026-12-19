import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    benchmark: { include: ['bench/**/*.bench.ts'] },
    restoreMocks: true,
    testTimeout: 15000,
    coverage: {
      provider: 'v8',
      autoAttachSubprocess: true,
      include: ['src/**/*.ts'],
      reporter: ['text'],
      thresholds: { lines: 90, branches: 85, functions: 90 },
    },
  },
});
