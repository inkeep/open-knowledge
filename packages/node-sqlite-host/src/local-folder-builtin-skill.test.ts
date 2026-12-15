import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { resolveBundledSkillDir } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import { startLocalFolderHost } from './local-folder.ts';

const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test('a copy of the openknowledge skill in a brain is served as the managed built-in', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-builtin-skill-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  for (const editor of ['.agents', '.claude'])
    await cp(resolveBundledSkillDir('discovery'), join(folder, editor, 'skills', 'openknowledge'), {
      recursive: true,
    });
  const home = join(root, 'home');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: home,
    agentThreads: { globalDir: join(home, '.openknowledge') },
  });
  closers.push(() => host.close());

  const response = await fetch(`${host.url}/v1/brains/local/skills`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(200);
  const { items } = (await response.json()) as {
    items: Array<{
      name: string;
      managed: boolean;
      hosts: string[];
      unservableReason: string | null;
    }>;
  };
  expect(
    items.map(({ name, managed, hosts, unservableReason }) => ({
      name,
      managed,
      hosts,
      unservableReason,
    })),
  ).toEqual([
    {
      name: 'openknowledge',
      managed: true,
      hosts: ['agents', 'claude'],
      unservableReason: null,
    },
  ]);
});
