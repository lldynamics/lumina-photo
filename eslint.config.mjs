import { createRequire } from 'node:module';

const fromServer = createRequire(new URL('./server/package.json', import.meta.url));
const production = [
  'index.ts',
  'server/src/**/*.{ts,mjs}',
  'web/src/**/*.{ts,tsx}',
  'web/public/sw.js',
  'shared/*.ts',
  'mobile/nas/*.mjs',
  'scripts/*.mjs',
  'server/scripts/*.mjs',
];

export default [
  {
    files: ['**/*.{ts,tsx,mts}'],
    languageOptions: { parser: fromServer('@typescript-eslint/parser') },
  },
  {
    files: ['web/src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': fromServer('eslint-plugin-react-hooks') },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  {
    rules: {
      'no-async-promise-executor': 'error',
      'no-constant-binary-expression': 'error',
      'no-dupe-else-if': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-fallthrough': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-self-assign': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-negation': 'error',
      'valid-typeof': 'error',
    },
  },
  {
    files: production,
    ignores: ['**/*.test.*', 'scripts/check-upload-roundtrip.mjs'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CatchClause > BlockStatement[body.length=0]',
          message: 'Handle the error or log a static diagnostic for this fallback.',
        },
        {
          selector:
            'CallExpression[callee.property.name="catch"] > :matches(ArrowFunctionExpression, FunctionExpression) > BlockStatement[body.length=0]',
          message: 'Handle the rejected promise or record a static diagnostic.',
        },
        {
          selector: 'CallExpression[callee.name="debugFallback"] > :not(Literal).arguments',
          message:
            'Use only a literal operation name. Never log an exception, URL or file path here.',
        },
      ],
    },
  },
];
