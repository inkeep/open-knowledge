import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OK_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const MODULE_GRAPH_ROOTS = ['.github/scripts', 'scripts'];

export const MODULE_GRAPH_SCRIPTS = MODULE_GRAPH_ROOTS.flatMap((root) =>
  readdirSync(join(OK_ROOT, root))
    .filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'))
    .sort()
    .map((name) => `${root}/${name}`),
);

export const ROUND_READS = {
  test: './module-graph.test.mjs',
  reads:
    'every script under .github/scripts and scripts, which it imports under real node, and the files those scripts read as they load',
  include: [
    ...MODULE_GRAPH_ROOTS.map((root) => `${root}/*.mjs`),
    'no-comments.config.jsonc',
    'pnpm-workspace.yaml',
    'test-support/*.json',
    'test-support/read-declarations-match.ts',
    'test-support/test-only-source-file.mjs',
    'test-support/unit-test-durations.mjs',
  ],
  exclude: MODULE_GRAPH_ROOTS.map((root) => `${root}/*.test.mjs`),
  roots: MODULE_GRAPH_SCRIPTS,
};
