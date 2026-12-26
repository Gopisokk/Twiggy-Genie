import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const alias = {
  '@': resolve(__dirname, 'apps/web/src'),
  '@twiggy/shared': resolve(__dirname, 'packages/shared/src/index.ts'),
  '@twiggy/database': resolve(__dirname, 'packages/database/src/index.ts'),
  '@twiggy/security': resolve(__dirname, 'packages/security/src/index.ts'),
  '@twiggy/commerce': resolve(__dirname, 'packages/commerce/src/index.ts'),
  '@twiggy/agent': resolve(__dirname, 'packages/agent/src/index.ts'),
  '@twiggy/evaluation': resolve(__dirname, 'packages/evaluation/src/index.ts'),
};

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'unit',
          include: ['tests/unit/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          environment: 'node',
          testTimeout: 30000,
          hookTimeout: 30000,
          fileParallelism: false,
        },
      },
    ],
  },
});
