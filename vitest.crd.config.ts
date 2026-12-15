import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The CRD suite needs a Kubernetes API server (scripts/crd-test.sh starts one), so the default
// suite excludes it.
export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@cellodotdev\/cello-sdk$/,
        replacement: fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      },
      {
        find: /^@cellodotdev\/cello-sdk\/(.+)$/,
        replacement: fileURLToPath(new URL('./src/$1/index.ts', import.meta.url)),
      },
    ],
  },
  test: {
    include: ['test/crd/**/*.test.ts'],
    testTimeout: 60_000,
  },
});
