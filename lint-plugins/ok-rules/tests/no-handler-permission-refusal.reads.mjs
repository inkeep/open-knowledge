export const ROUND_READS = {
  test: './no-handler-permission-refusal.uncached.test.mjs',
  reads:
    'the rule, its fixture and README section, and every control-plane module, which it reads to find each one that builds public API handlers and check it is in scope',
  include: ['lint-plugins/ok-rules/**', 'oxlint.config.ts', 'packages/*/control-plane/**/*.ts'],
};
