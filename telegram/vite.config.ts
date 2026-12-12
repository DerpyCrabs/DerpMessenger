import { antipattern, correctness } from '@effect/tsgo/oxlint-presets';
import { effectwebLint } from '@effectweb/compiler/lint-preset';
import { defineConfig } from 'vite-plus';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    coverage: {
      include: ['src/telegram/**/*.ts'],
      exclude: ['src/telegram/**/*.test.ts', 'src/telegram/transports/fixtureTransport.ts'],
    },
  },
  lint: {
    extends: [correctness, antipattern],
    // Historical TeleVecha browser scenarios reference a client absent from this fork (UPSTREAM.md).
    ignorePatterns: ['coverage/**', 'dist/**', 'dist-server/**', 'test-results/**', 'e2e/**'],
    plugins: ['typescript', 'unicorn', 'oxc', 'effecttsgo'],
    options: { ...effectwebLint.options, typeAware: true, typeCheck: true },
    jsPlugins: effectwebLint.jsPlugins,
    rules: {
      ...effectwebLint.rules,
      'effecttsgo/experimental-api-usage': 'off',
      'effecttsgo/unstable-api-usage': 'off',
      'effecttsgo/global-error-in-effect-catch': 'off',
      'effecttsgo/global-error-in-effect-failure': 'off',
      'effecttsgo/unknown-in-effect-catch': 'off',
      'effecttsgo/lazy-effect': 'off',
      'effecttsgo/missing-effect-context': 'error',
      'effecttsgo/missing-effect-error': 'error',
      'effecttsgo/missing-layer-context': 'error',
      'effecttsgo/missing-return-yield-star': 'error',
      'effecttsgo/missing-star-in-yield-effect-gen': 'error',
      'effecttsgo/class-self-mismatch': 'error',
      'effecttsgo/non-object-effect-service-type': 'error',
      'typescript/no-misused-promises': 'error',
      'typescript/switch-exhaustiveness-check': 'error',
      'typescript/no-explicit-any': 'error',
      'typescript/no-floating-promises': ['error', { ignoreVoid: false }],
      'typescript/ban-ts-comment': [
        'error',
        {
          'ts-ignore': true,
          'ts-nocheck': true,
          'ts-expect-error': 'allow-with-description',
          minimumDescriptionLength: 10,
        },
      ],
      'effecttsgo/any-unknown-in-error-context': 'off',
      'effecttsgo/floating-effect': 'error',
      'no-console': ['error', { allow: ['debug', 'info', 'warn', 'error'] }],
    },
    overrides: [
      {
        files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
        rules: {
          'typescript/no-unsafe-argument': 'error',
          'typescript/no-unsafe-assignment': 'error',
          'typescript/no-unsafe-call': 'error',
          'typescript/no-unsafe-member-access': 'error',
          'typescript/no-unsafe-return': 'error',
        },
      },
    ],
  },
  fmt: {
    ignorePatterns: ['coverage/**', 'dist/**', 'test-results/**'],
    semi: true,
    singleQuote: true,
    objectWrap: 'collapse',
    // Generated bindings must keep the layout emitted by their generator.
    overrides: [{ files: ['**/*.generated.ts'], options: { objectWrap: 'preserve' } }],
  },
});
