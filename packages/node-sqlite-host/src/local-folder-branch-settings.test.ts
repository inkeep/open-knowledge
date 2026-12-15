import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  ).trim();
}

async function bootFolderWithSettings(): Promise<{ host: LocalFolderHost; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-branch-settings-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), 'validation:\n  links: warning\n');
  await writeFile(join(folder, '.gitignore'), '.openknowledge/local/\n');
  await writeFile(join(folder, 'plan.md'), '# Plan\n');
  git(folder, 'init', '-q', '-b', 'main');
  git(folder, 'add', '.');
  git(folder, 'commit', '-q', '-m', 'main');
  git(folder, 'checkout', '-q', '-b', 'other');
  git(folder, 'rm', '-q', '.openknowledge/config.yml');
  git(folder, 'commit', '-q', '-m', 'other');
  git(folder, 'checkout', '-q', 'main');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  await host.opening;
  return { host, folder };
}

test('a setting changed through the app just before a checkout is not reverted by Sync other instead', async () => {
  const { host, folder } = await bootFolderWithSettings();
  await host.localBrain.files.reconcile();

  const changed = await fetch(`${host.url}/v1/brains/local/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ set: { 'validation.links': 'off' } }),
  });
  expect(changed.status).toBe(200);
  git(folder, 'commit', '-q', '-am', 'links off');
  git(folder, 'checkout', '-q', 'other');
  await expect
    .poll(async () => (await host.localBrain.files.reconcile()).fenced?.reasons[0])
    .toBe('mismatch@.:refs/heads/main:refs/heads/other');

  const switched = await fetch(`${host.url}/v1/local/folder-sync/switch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ branch: 'other' }),
  });
  expect(await switched.json()).toMatchObject({ outcome: 'switched' });
  expect(await readFile(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toContain(
    'links: off',
  );
});
