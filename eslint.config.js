import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import { dirname, resolve } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

// eslint-plugin-react-hooks is a devDependency of @nookdb/react only, so
// resolve it from that package.
const reactRequire = createRequire(resolve(__dirname, 'packages/react/package.json'));
const { default: reactHooks } = await import(
  pathToFileURL(reactRequire.resolve('eslint-plugin-react-hooks')).href
);

/** Shared TypeScript rule set — used verbatim by both the nookdb and react blocks.
 * Centralised here to prevent silent divergence when rules are tuned later.
 */
const sharedTsRules = {
  ...tseslint.configs['recommended-type-checked'].rules,
  ...tseslint.configs['stylistic-type-checked'].rules,
  '@typescript-eslint/consistent-type-imports': ['error', { prefer: 'type-imports' }],
  '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
  '@typescript-eslint/explicit-module-boundary-types': 'error',
  'no-console': ['warn', { allow: ['warn', 'error'] }],
  // Off since the move to ESLint 9, when these rules failed to load under
  // @typescript-eslint v7. They load again under v8; turning them back on is a
  // separate cleanup (dot-notation and no-empty-function report existing code).
  'dot-notation': 'off',
  '@typescript-eslint/dot-notation': 'off',
  'no-empty-function': 'off',
  '@typescript-eslint/no-empty-function': 'off',
  'no-loss-of-precision': 'off',
  '@typescript-eslint/no-loss-of-precision': 'off',
};

export default [
  {
    ignores: ['dist/', 'node_modules/', 'target/', '**/*.cjs'],
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        project: [resolve(__dirname, 'packages/nookdb/tsconfig.eslint.json')],
        tsconfigRootDir: __dirname,
      },
    },
    plugins: { '@typescript-eslint': tseslint },
    rules: { ...sharedTsRules },
  },
  {
    files: ['**/__tests__/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },
  // --- @nookdb/react (typed lint for .ts + .tsx with JSX) ---
  {
    files: ['packages/react/src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        project: [resolve(__dirname, 'packages/react/tsconfig.eslint.json')],
        tsconfigRootDir: __dirname,
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: { '@typescript-eslint': tseslint, 'react-hooks': reactHooks },
    // The two classic hook rules. The React Compiler rules that the plugin's
    // recommended preset now also turns on are not enabled here.
    rules: {
      ...sharedTsRules,
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['packages/react/src/**/__tests__/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/unbound-method': 'off',
    },
  },
  // --- @nookdb/vue, @nookdb/svelte, @nookdb/solid (typed lint for .ts) ---
  ...['vue', 'svelte', 'solid'].flatMap((pkg) => [
    {
      files: [`packages/${pkg}/src/**/*.ts`],
      languageOptions: {
        parser: tsparser,
        parserOptions: {
          ecmaVersion: 2022,
          sourceType: 'module',
          project: [resolve(__dirname, `packages/${pkg}/tsconfig.eslint.json`)],
          tsconfigRootDir: __dirname,
        },
      },
      plugins: { '@typescript-eslint': tseslint },
      rules: { ...sharedTsRules },
    },
    {
      files: [`packages/${pkg}/src/**/__tests__/**/*.ts`],
      rules: {
        '@typescript-eslint/no-unsafe-assignment': 'off',
      },
    },
  ]),
  // --- @nookdb/electron (typed lint for .ts) ---
  {
    files: ['packages/electron/src/**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        project: [resolve(__dirname, 'packages/electron/tsconfig.eslint.json')],
        tsconfigRootDir: __dirname,
      },
    },
    plugins: { '@typescript-eslint': tseslint },
    rules: { ...sharedTsRules },
  },
  {
    files: ['packages/electron/src/**/__tests__/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },
  // --- @nookdb/tauri and @nookdb/fate (typed lint for .ts) ---
  {
    files: ['packages/{tauri,fate}/src/**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        project: [
          resolve(__dirname, 'packages/tauri/tsconfig.eslint.json'),
          resolve(__dirname, 'packages/fate/tsconfig.eslint.json'),
        ],
        tsconfigRootDir: __dirname,
      },
    },
    plugins: { '@typescript-eslint': tseslint },
    rules: { ...sharedTsRules },
  },
  {
    files: ['packages/{tauri,fate}/src/**/__tests__/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },
  // --- @nookdb/cli (typed lint for .ts) ---
  {
    files: ['packages/cli/src/**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        project: [resolve(__dirname, 'packages/cli/tsconfig.eslint.json')],
        tsconfigRootDir: __dirname,
      },
    },
    plugins: { '@typescript-eslint': tseslint },
    rules: { ...sharedTsRules },
  },
  {
    files: ['packages/cli/src/**/__tests__/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },
  // --- @nookdb/mcp (typed lint for .ts) ---
  {
    files: ['packages/mcp/src/**/*.ts'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        project: [resolve(__dirname, 'packages/mcp/tsconfig.eslint.json')],
        tsconfigRootDir: __dirname,
      },
    },
    plugins: { '@typescript-eslint': tseslint },
    rules: { ...sharedTsRules },
  },
  {
    files: ['packages/mcp/src/**/__tests__/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },
  // --- @nookdb/studio (typed lint for the node side and the Preact UI) ---
  {
    files: ['packages/studio/src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
        project: [
          resolve(__dirname, 'packages/studio/tsconfig.eslint.json'),
          resolve(__dirname, 'packages/studio/tsconfig.eslint-ui.json'),
        ],
        tsconfigRootDir: __dirname,
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: { '@typescript-eslint': tseslint },
    rules: { ...sharedTsRules },
  },
  {
    files: ['packages/studio/src/**/__tests__/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
    },
  },
  // Tests in every package pass mocked methods to expect() and throw plain
  // strings to stand in for rejections from native code and the Tauri plugin.
  {
    files: ['**/__tests__/**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/only-throw-error': 'off',
    },
  },
];
