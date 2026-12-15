export const SOURCE_SCAN_ROOTS = ['packages/server/src', 'packages/core/src', 'packages/app/src'];
export const CONTRACT_SEARCH_ROOTS = [
  ...SOURCE_SCAN_ROOTS,
  'packages/app/tests',
  'packages/cli/src',
  'packages/desktop/src',
];

export const ROUND_READS = {
  test: './origin-undoability-sweep.uncached.test.ts',
  reads: 'source origin declarations and the contract tests discovered under their search roots',
  include: CONTRACT_SEARCH_ROOTS.map((root) => `${root}/**/*.{ts,tsx}`),
};
