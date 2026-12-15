import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, test } from 'vitest';
import { stripComments } from '../../../../test-support/strip-comments.test-helper.mjs';
import { isTestOnlySourceFile } from '../../../../test-support/test-only-source-file.mjs';
import { OPEN_PATH_SCAN_ROOT } from './shell-open-path-sanctioned-sites.reads.ts';

const SRC_ROOT = join(__dirname, '..', '..', '..', '..', OPEN_PATH_SCAN_ROOT);

const SANCTIONED_SITES = ['main/asset-allowlist.ts', 'main/index.ts'];

const OPEN_PATH_RE = /\bopenPath\b/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sourceFiles(abs));
      continue;
    }
    if (!entry.name.endsWith('.ts') && !entry.name.endsWith('.tsx')) continue;
    if (isTestOnlySourceFile(entry.name, 'vitest')) continue;
    out.push(abs);
  }
  return out;
}

function sitesNamingOpenPath(): string[] {
  const hits: string[] = [];
  for (const abs of sourceFiles(SRC_ROOT)) {
    const source = readFileSync(abs, 'utf-8');
    if (!OPEN_PATH_RE.test(stripComments(source, { path: abs }))) continue;
    hits.push(relative(SRC_ROOT, abs).split(sep).join('/'));
  }
  return hits.sort();
}

describe('shell.openPath sanctioned call sites', () => {
  test('only the sanctioned files name openPath', () => {
    const found = sitesNamingOpenPath();
    if (found.join('\n') !== SANCTIONED_SITES.join('\n')) {
      throw new Error(
        [
          'The `shell.openPath` sanctioned-site set changed.',
          `Expected: ${SANCTIONED_SITES.join(', ')}`,
          `Found:    ${found.join(', ')}`,
          '',
          'Unguarded `shell.openPath` is RCE-class (AGENTS.md STOP rule). Renderer-supplied',
          'paths belong behind `openAssetSafely` (main/asset-allowlist.ts); the cloud local',
          'folder opens only the persisted binding via daemon/src/bindings/open-folder.ts.',
          'A new site needs its own admission gate and an entry in SANCTIONED_SITES here.',
        ].join('\n'),
      );
    }
    expect(found).toEqual(SANCTIONED_SITES);
  });

  test('the scan actually reads sources (positive regression)', () => {
    expect(sourceFiles(SRC_ROOT).length).toBeGreaterThan(50);
    expect(sitesNamingOpenPath()).toContain('main/asset-allowlist.ts');
  });
});
