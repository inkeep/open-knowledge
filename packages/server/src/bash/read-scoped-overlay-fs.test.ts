import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createBashInstance, execBash } from './index.ts';
import { ReadScopedOverlayFs } from './read-scoped-overlay-fs.ts';
import type { ScopedReads } from './read-scoped-overlay-fs.type-tests.ts';

test('scoped reads preserve virtual ancestors and cannot read outside the host mount', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'ok-scoped-host-boundary-'));
  const root = join(fixture, 'project');
  mkdirSync(root);
  writeFileSync(join(root, 'control.md'), 'SYNTHETIC_ADMITTED_HOST_READ');
  const outside = join(fixture, 'outside.md');
  writeFileSync(outside, 'SYNTHETIC_WITHHELD_HOST_READ');
  try {
    const bash = createBashInstance(root, { allows: () => true, observed: () => {} });
    expect((await execBash(bash, 'cat control.md')).stdout).toContain(
      'SYNTHETIC_ADMITTED_HOST_READ',
    );
    const result = await execBash(bash, `cat '${outside}'`);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain('SYNTHETIC_WITHHELD_HOST_READ');
    const ancestors = await execBash(bash, 'ls /home/user');
    expect(ancestors.exitCode).toBe(0);
    expect(ancestors.stdout).toContain('project');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('every classified read overrides the upstream filesystem member', () => {
  const reads: Record<ScopedReads, true> = {
    readFile: true,
    readFileBytes: true,
    readFileBuffer: true,
    exists: true,
    stat: true,
    lstat: true,
    readdir: true,
    readdirWithFileTypes: true,
    readlink: true,
    realpath: true,
    getAllPaths: true,
  };
  for (const key of Object.keys(reads))
    expect(Object.hasOwn(ReadScopedOverlayFs.prototype, key), key).toBe(true);
});
