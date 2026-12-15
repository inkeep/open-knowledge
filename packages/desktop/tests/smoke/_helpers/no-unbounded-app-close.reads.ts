export const SMOKE_SCAN_ROOT = 'packages/desktop/tests/smoke';

export const ROUND_READS = {
  test: './no-unbounded-app-close.test.ts',
  reads: 'desktop smoke source files inspected for unbounded app close calls',
  include: [`${SMOKE_SCAN_ROOT}/*.ts`],
};
