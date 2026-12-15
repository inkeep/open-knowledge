import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { assert, expect, inject, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { acquireServerAuthority } from './server-authority.ts';

test("a server test resolves the user folder in the run's temporary home, never the launching user's", () => {
  const home = inject('okTestHome');
  assert.isDefined(home);
  expect(home).not.toBe(inject('okLaunchingHome'));
  expect({
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    homedir: homedir(),
    userFolder: openKnowledgeUserHomeDir(),
  }).toEqual({
    HOME: home,
    USERPROFILE: home,
    homedir: home,
    userFolder: openKnowledgeUserHomeDir(home),
  });
});

test("a server test claims content in the suite's private authority registry, never the OS user's", () => {
  const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-test-home-claim-')));
  const claim = acquireServerAuthority({
    scope: { kind: 'tree', path: brainDir, excluded: [] },
    projectDir: brainDir,
    serverInstanceId: randomUUID(),
  });
  try {
    const registry = new DatabaseSync(testAuthorityRegistryPath, { readOnly: true });
    try {
      expect(registry.prepare('SELECT project_dir FROM server_authority').all()).toEqual([
        { project_dir: brainDir },
      ]);
    } finally {
      registry.close();
    }
  } finally {
    claim.release();
    rmSync(brainDir, { recursive: true, force: true });
  }
});
