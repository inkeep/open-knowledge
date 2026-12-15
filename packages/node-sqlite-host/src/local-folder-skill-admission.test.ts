import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test, vi } from 'vitest';
import {
  forgetNativeSubscriptions,
  nativeSubscriptionOn,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { startLocalFolderHost } from './local-folder.ts';

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const roots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function boot() {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-skill-admission-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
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
  await host.opening;
  return { host, folder };
}

async function brainSkillNames(url: string): Promise<string[]> {
  const response = await fetch(`${url}/v1/brains/local/skills`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(200);
  const { items } = (await response.json()) as { items: Array<{ name: string }> };
  return items.map((skill) => skill.name);
}

test('a skill folder created after boot lists as a brain skill on its watcher event', async () => {
  const { host, folder } = await boot();
  expect(await brainSkillNames(host.url)).not.toContain('late-skill');
  const skill = join(folder, '.claude', 'skills', 'late-skill');
  await mkdir(skill, { recursive: true });
  await writeFile(
    join(skill, 'SKILL.md'),
    '---\nname: late-skill\ndescription: Created after boot.\n---\n\n# Late\n',
  );

  await nativeSubscriptionOn(folder).deliver([
    { path: join(folder, '.claude'), type: 'create' },
    { path: join(folder, '.claude', 'skills'), type: 'create' },
    { path: skill, type: 'create' },
    { path: join(skill, 'SKILL.md'), type: 'create' },
  ]);
  await host.localBrain.files.recheckDocuments([]);

  expect(await brainSkillNames(host.url)).toContain('late-skill');
});
