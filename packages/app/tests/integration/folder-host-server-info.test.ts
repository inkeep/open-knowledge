import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { startLocalFolderHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { beforeAll, describe, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';

let skillsRevision: string | null = null;

async function seededSandbox(prefix: string): Promise<{ root: string; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'notes.md'), '# Notes\n\nAlpha.\n');
  execFileSync('git', ['init', '-q', '--initial-branch=main', folder], {
    env: Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
    ),
    stdio: 'pipe',
  });
  configureTestGitRepository(folder);
  return { root, folder };
}

beforeAll(async () => {
  const sandbox = await seededSandbox('ok-server-info-folder-host-');
  try {
    const host = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: sandbox.folder,
      stateRoot: join(sandbox.root, 'state'),
      authorityRegistryPath: testAuthorityRegistryPath,
      skillsHome: join(sandbox.root, 'home'),
      port: 0,
    });
    try {
      const api = createPublicApiClient({
        connection: { connectionType: 'cli' },
        origin: host.url,
        validation: 'full',
      });
      ({ skillsRevision } = await api.brains.server.status.get({ brainId: 'local' }));
    } finally {
      await host.close();
    }
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
}, 120_000);

describe('server status from the folder host for a Git folder brain', () => {
  test('reports a skills revision, so a reconnecting tab can skip rereading skills that did not change', () => {
    expect(skillsRevision).toEqual(expect.any(String));
    expect(skillsRevision).not.toBe('');
  });
});
