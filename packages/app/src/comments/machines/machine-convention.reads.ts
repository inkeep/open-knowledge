export const MACHINE_NAME_SCAN_ROOT = 'packages/app/src';
export const ROUND_READS = {
  test: './machine-convention.test.ts',
  reads:
    'every app source module other than tests, which it scans for the machine names given to the comments transition telemetry helper, and the stepped machines and their sample helpers in this folder, which it imports through a glob',
  include: [`${MACHINE_NAME_SCAN_ROOT}/**/*.{ts,tsx,mts,cts}`],
  exclude: [`${MACHINE_NAME_SCAN_ROOT}/**/*.test.{ts,tsx,mts,cts}`],
};
