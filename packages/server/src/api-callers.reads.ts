export const SCAN_ROOTS = [
  'packages/app/src',
  'packages/cli/src',
  'packages/core/src',
  'packages/daemon/src',
  'packages/desktop/src',
  'packages/server/src',
] as const;

export const DOCS_ROOT = 'docs/content';

export const FOREIGN_API_ORIGINS = {
  'openknowledge.ai intake': {
    reason: 'feedback and bug reports post to the hosted intake, resolved against its base URL',
    paths: [
      '/api/bug-report',
      '/api/bug-report/complete',
      '/api/feedback',
      '/api/feedback/attachment',
    ],
  },
  'retired agent write routes': {
    reason:
      'two docs pages name the agent write routes every host now answers as retired; a literal naming one in any other file is a caller of a retired route',
    paths: ['/api/agent-patch', '/api/agent-write-md', '/api/frontmatter-patch'],
    files: ['docs/content/reference/local-host-upgrade.mdx', 'docs/content/reference/mcp.mdx'],
  },
  'retired Cloud file links': {
    reason:
      'the link builder recognises file links a Cloud brain served before the /v1 download routes, so a link stored in a document migrates on read, and the upgrade guide names the path as retired; a literal naming it in any other file is a caller of a retired route',
    paths: ['/api/asset'],
    files: [
      'packages/core/src/utils/asset-href.ts',
      'docs/content/reference/local-host-upgrade.mdx',
    ],
  },
  'retired skills listing reads': {
    reason:
      'the skills.sh leaderboard and publisher reads moved to /v1/skill-registry, and the host upgrade page names their old paths as retired; a literal naming them in any other file is a caller of a retired route',
    paths: ['/api/skills/popular', '/api/skills/publisher'],
    files: ['docs/content/reference/local-host-upgrade.mdx'],
  },
  'retired page and document listings': {
    reason:
      'the page and document listings moved to /v1/brains/{brainId}/documents, and the host upgrade page names their old paths as retired; a literal naming them in any other file is a caller of a retired route',
    paths: ['/api/pages', '/api/documents'],
    files: ['docs/content/reference/local-host-upgrade.mdx'],
  },
  'retired page and folder actions': {
    reason:
      'folder create, duplicate, version restore and agent undo moved to /v1/brains/{brainId}, and the host upgrade page names their old paths as retired; a literal naming them in any other file is a caller of a retired route',
    paths: ['/api/agent-undo', '/api/create-folder', '/api/duplicate-path', '/api/rollback'],
    files: ['docs/content/reference/local-host-upgrade.mdx'],
  },
  'retired app bootstrap': {
    reason:
      'app bootstrap moved to /v1/brains/{brainId}/bootstrap, and the host upgrade page names the old path as retired',
    paths: ['/api/config'],
    files: ['docs/content/reference/local-host-upgrade.mdx'],
  },
  'retired file upload': {
    reason:
      'file uploads moved to /v1/brains/{brainId}/uploads, and the host upgrade page names the old path as retired; a literal naming it in any other file is a caller of a retired route',
    paths: ['/api/upload'],
    files: ['docs/content/reference/local-host-upgrade.mdx'],
  },
} as const satisfies Readonly<
  Record<
    string,
    {
      readonly reason: string;
      readonly paths: readonly string[];
      readonly files?: readonly string[];
    }
  >
>;

export const CLOUD_RUNTIME_API_MODULES = {
  'packages/server/src/brain-http.ts': 'registers the Cloud project runtime /api app',
  'packages/server/src/brain-api-contract.ts': 'declares the Cloud project runtime /api operations',
  'packages/server/src/http/brain-http-boundary.ts': 'labels Cloud project runtime /api routes',
  'packages/core/src/cloud-page-route.ts':
    'labels Cloud project runtime /api routes in Sentry events',
  'packages/server/src/brain-retiring-routes.ts':
    'lists the Cloud project runtime /api routes retiring at desktop 1.0',
  'packages/core/src/constants/cloud-startup.ts':
    'names the Cloud web startup route the Cloud Worker answers and the brain reads it carries',
} as const satisfies Readonly<Record<string, string>>;

export const LOCAL_CALLER_FLOORS = {
  'packages/app/src': 5,
  'packages/cli/src': 0,
  'packages/core/src': 0,
  'packages/daemon/src': 0,
  'packages/desktop/src': 0,
  'packages/server/src': 0,
  'docs/content': 2,
} as const satisfies Readonly<Record<(typeof SCAN_ROOTS)[number] | typeof DOCS_ROOT, number>>;

export const ROUND_READS = {
  test: './api-callers.uncached.test.ts',
  reads:
    'every non-test source file under the six package roots it scans, the docs content tree, the pending-migration list, the exception set, the retiring project routes and the test-only file predicate',
  include: [
    ...SCAN_ROOTS.map((root) => `${root}/**`),
    `${DOCS_ROOT}/**`,
    'test-support/test-only-source-file.mjs',
  ],
  exclude: [
    '**/*.test.ts',
    '**/*.test.tsx',
    '**/*.e2e.ts',
    '**/*.type-tests.ts',
    '**/*.d.ts',
    '**/tests/**',
    '**/locales/**',
  ],
};
