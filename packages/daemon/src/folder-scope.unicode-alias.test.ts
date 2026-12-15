import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { RelPath } from './asset-model.ts';
import { createFolderScope } from './folder-scope.ts';

let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'ok-folder-scope-alias-'));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

test('an allow rule for a Unicode alias does not admit a file the filesystem stores under the ignored spelling', (ctx) => {
  const stored = 'privé/résumé.png';
  const requested = stored.normalize('NFC');
  mkdirSync(join(folder, 'privé'));
  writeFileSync(join(folder, stored), 'png bytes');
  writeFileSync(join(folder, '.gitignore'), `${stored}\n!${requested}\n`);
  const aliased = existsSync(join(folder, requested));
  expect(
    !aliased && process.env.RUNNER_ENVIRONMENT === 'github-hosted' && process.platform === 'darwin',
    'GitHub-hosted macOS runners resolve both Unicode spellings to one file, so this leg fails instead of skipping',
  ).toBe(false);
  ctx.skip(!aliased, 'this filesystem keeps the two Unicode spellings as different names');
  const scope = createFolderScope(folder);

  expect(scope.assetAdmission(requested as RelPath)).toEqual({ kind: 'excluded' });
  expect(scope.assetAdmission('privé/other.png' as RelPath)).toEqual({ kind: 'admitted' });
});
