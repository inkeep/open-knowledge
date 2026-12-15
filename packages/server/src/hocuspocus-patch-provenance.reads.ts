export const PATCHED_PACKAGE = '@hocuspocus/server@4.6.0';

export const PATCH_FILE = 'patches/@hocuspocus__server@4.6.0.patch';

export const WANTED_LOCKFILE = 'pnpm-lock.yaml';

export const WORKSPACE_FILE = 'pnpm-workspace.yaml';

export const ROUND_READS = {
  test: './hocuspocus-patch-provenance.uncached.test.ts',
  reads:
    'the Hocuspocus server patch, the workspace file that registers it and the lockfile that records its hash',
  include: [PATCH_FILE, WANTED_LOCKFILE, WORKSPACE_FILE],
};
