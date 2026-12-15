import { LINT_INPUTS } from './lint-inputs.mjs';

export const PLAYWRIGHT_SPEC_GLOB = 'packages/**/*.e2e.ts';

export const ROUND_READS = {
  test: './oxlint-config-bans.uncached.test.mjs',
  reads: 'tracked Playwright spec paths, copied lint inputs and paths the test checks for existence',
  include: [
    PLAYWRIGHT_SPEC_GLOB,
    ...LINT_INPUTS.map((path) => (path === 'lint-plugins' ? 'lint-plugins/**' : path)),
    'packages/app/src/{components,lib}/handoff/**',
    'packages/app/src/editor/source-polish/**',
    'packages/app/src/editor/{editor-cache,observers}.ts',
    'packages/app/src/editor/TiptapEditor.tsx',
    'packages/app/src/lib/local-menu-action-bus.ts',
    'packages/app/tests/{stress,a11y}/**',
    'packages/server/src/{agent-presence,agent-sessions,bridge-intake,bridge-watchdog,cc1-broadcast,server-observers}.ts',
  ],
};
