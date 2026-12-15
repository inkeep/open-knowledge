import { spawnSync } from 'node:child_process';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';
import { MODULE_GRAPH_ROOTS, MODULE_GRAPH_SCRIPTS } from './module-graph.reads.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const byRoot = MODULE_GRAPH_ROOTS.map((label) => ({
  label,
  entries: MODULE_GRAPH_SCRIPTS.filter((script) => dirname(script) === label).map((script) =>
    join(REPO_ROOT, script),
  ),
}));

describe.each(byRoot)('$label', ({ entries }) => {
  test('the root contributed scripts to the sweep', () => {
    expect(entries.length).toBeGreaterThan(0);
  });

  test.each(entries.map((path) => [relative(REPO_ROOT, path), path]))(
    '%s links under real node',
    (_label, path) => {
      const result = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(path).href)})`],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 20_000 },
      );

      expect(result.error).toBeUndefined();
      expect(result.stderr).not.toMatch(/does not provide an export named/);
      expect(result.stdout).toBe('');
      expect(result.status, result.stderr || '(no stderr)').toBe(0);
    },
  );
});
