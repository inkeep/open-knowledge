import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import { startLocalFolderHost } from './local-folder.ts';

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function sandbox() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-preflight-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(folder);
  return {
    root,
    folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    home: join(root, 'home'),
  };
}

test('missing brain configuration cannot activate a SQLite import', async () => {
  const box = await sandbox();
  await writeFile(join(box.folder, 'note.md'), '# Preserved\n');

  await expect(
    startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: box.folder,
      stateRoot: box.stateRoot,
      authorityRegistryPath: box.authorityRegistryPath,
      skillsHome: box.home,
    }),
  ).rejects.toThrow();

  await expect(access(join(box.folder, '.openknowledge/local/brain.json'))).rejects.toThrow();
  await expect(access(join(box.stateRoot, 'brains'))).rejects.toThrow();
  expect(await readFile(join(box.folder, 'note.md'), 'utf8')).toBe('# Preserved\n');
});
