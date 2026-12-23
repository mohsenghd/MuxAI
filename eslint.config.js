// Root lint configuration (owner: ASTRA). Packages may not add their own config;
// request rule changes through your report.
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/dist-*/**',
      '**/.next/**',
      '**/.next-*/**',
      '**/coverage/**',
      '**/generated/**',
      '.tools/**',
      '.data/**',
      '.local/**', // git-ignored scratch: demo credentials and ASTRA's manual gate scripts
      'storage/**',
      '**/next-env.d.ts',
      'playwright-report/**',
      'test-results/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'always'],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}', 'packages/ui/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
  },
  {
    files: ['**/scripts/**', 'infra/**', 'tests/**', '**/*.config.{js,ts,mjs}', 'packages/database/seed/**'],
    rules: { 'no-console': 'off' },
  },
);
