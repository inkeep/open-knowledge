import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerInfoSuccessSchema } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { startLocalFolderHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { beforeAll, describe, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';

let advertised: ReturnType<typeof ServerInfoSuccessSchema.parse> | undefined;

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
      const response = await fetch(`${host.url}/api/server-info`);
      expect(response.status, await response.clone().text()).toBe(200);
      advertised = ServerInfoSuccessSchema.parse(await response.json());
    } finally {
      await host.close();
    }
  } finally {
    await rm(sandbox.root, { recursive: true, force: true });
  }
}, 120_000);

describe('server-info from the folder host for a Git folder brain', () => {
  test('advertises creating a page with its initial content in one step', () => {
    expect(advertised?.documentCreation?.initialContent).toBe(true);
  });

  test('reports a skills revision, so a reconnecting tab can skip rereading skills that did not change', () => {
    expect(advertised?.skillsRevision).toEqual(expect.any(String));
    expect(advertised?.skillsRevision).not.toBe('');
  });
});
