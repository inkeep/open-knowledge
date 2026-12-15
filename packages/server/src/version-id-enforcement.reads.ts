export const SEAM_SERVED_PATHS = {
  rollbackRequest: 'packages/core/src/schemas/api/pages.ts',
  publicVersionSchemas: 'packages/core/src/public-api/schemas.ts',
  publicVersionRead: 'packages/core/src/public-api/families/shared.ts',
};

export const ROUND_READS = {
  test: './version-id-enforcement.test.ts',
  reads: 'the core and server sources that state or check the version id shape',
  include: Object.values(SEAM_SERVED_PATHS),
};
