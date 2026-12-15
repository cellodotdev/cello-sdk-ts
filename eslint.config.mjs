import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  { ignores: ['**/dist/**', '**/.build/**', '**/coverage/**', '**/node_modules/**'] },
  eslint.configs.recommended,
  {
    files: ['**/*.ts'],
    extends: [...tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
    },
  },
  {
    // The core entry points load no third-party code and no optional entry point
    // (docs/adr/0001-zero-dependency-core.md, 0003-optional-integrations.md).
    files: ['src/**/*.ts'],
    ignores: [
      'src/**/*.test.ts',
      'src/**/*.fixture.ts',
      'src/testing/**',
      'src/prometheus/**',
      'src/otel/**',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['prom-client'], message: 'Only src/prometheus may import prom-client.' },
            { group: ['@opentelemetry/*'], message: 'Only src/otel may import OpenTelemetry.' },
            { group: ['**/testing/*'], message: 'The core must not import the test kit.' },
            { group: ['**/prometheus/*'], message: 'The core must not import ./prometheus.' },
            { group: ['**/otel/*'], message: 'The core must not import ./otel.' },
          ],
        },
      ],
    },
  },
  prettier,
);
