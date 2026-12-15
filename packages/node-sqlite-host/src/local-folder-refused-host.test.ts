import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { ServerAuthorityCollisionError, seedEphemeralBrainDir } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const CONFIG = '';

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function sandbox() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-refused-host-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), CONFIG);
  await writeFile(join(folder, 'draft.md'), '# Draft\n');
  const common = {
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  };
  const live = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    ...common,
  });
  hosts.push(live);
  expect(await live.settleProjection(10_000)).toBe(true);
  return { root, folder, common };
}

async function entries(dir: string): Promise<string[]> {
  const found = await readdir(dir, { recursive: true, withFileTypes: true });
  return found
    .map((entry) => {
      const path = relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/');
      return entry.isDirectory() ? `${path}/` : path;
    })
    .sort();
}

test('a folder host refused for a brain the live host already serves writes no state', async () => {
  const { root, folder, common } = await sandbox();
  const nested = join(folder, 'inner');
  await mkdir(join(nested, '.openknowledge'), { recursive: true });
  await writeFile(join(nested, '.openknowledge', 'config.yml'), CONFIG);
  await writeFile(join(nested, 'child.md'), '# Child\n');
  const refusedState = join(root, 'refused-state');

  await expect(
    startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: nested,
      stateRoot: refusedState,
      ...common,
    }),
  ).rejects.toBeInstanceOf(ServerAuthorityCollisionError);

  expect(await readdir(root)).not.toContain('refused-state');
  expect(await entries(nested)).toEqual([
    '.openknowledge/',
    '.openknowledge/config.yml',
    'child.md',
  ]);
});

test('a single-file host refused for a file the live host already serves writes no state', async () => {
  const { root, folder, common } = await sandbox();
  const session = join(root, 'ok-ephemeral-session');
  seedEphemeralBrainDir(session, folder);
  const seeded = await entries(session);

  await expect(
    startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      brainDir: session,
      ephemeral: true,
      singleDocRelPath: 'draft.md',
      ...common,
    }),
  ).rejects.toBeInstanceOf(ServerAuthorityCollisionError);

  expect(await entries(session)).toEqual(seeded);
});
