import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentDesktopProduct, LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { afterEach, expect, test, vi } from 'vitest';
import { inventoryLocalBrainForCloud } from './cloud-inventory.ts';
import { readOwnerLocalIdsForCloud } from './cloud-owner.ts';
import { readBrainConversion } from './conversion.ts';
import { openLocalBrainRuntime } from './runtime.ts';

const home = vi.hoisted(() => ({ path: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home.path || actual.homedir() };
});

afterEach(() => {
  vi.unstubAllEnvs();
  home.path = '';
});

test('the Cloud edition checks a brain kept in its own home folder', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-home-')));
  home.path = join(base, 'home');
  await mkdir(home.path);
  const folder = join(base, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await writeFile(join(folder, '.openknowledge', 'config.yml'), 'validation:\n  links: off\n');
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  expect(currentDesktopProduct().mcpServerName).toBe('openknowledge-cloud');
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  try {
    const inventory = await inventoryLocalBrainForCloud({
      maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
      contentDir: folder,
      projectDir: folder,
      ownerLocalIds: [],
    });
    expect(inventory.counts.documents).toBe(1);
    expect(inventory.settings).toEqual({ 'validation.links': 'off' });
    expect(await readBrainConversion(folder)).toBeNull();
  } finally {
    await runtime.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('the Cloud edition claims the owner id it keeps in its own home folder for a brain inside a git repository', async () => {
  const owner = 'local-11111111-1111-4111-8111-111111111111';
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ok-cloud-home-')));
  try {
    home.path = join(base, 'home');
    await mkdir(home.path);
    const folder = join(base, 'repo', 'notes');
    await mkdir(folder, { recursive: true });
    execFileSync('git', ['init', '-q'], {
      cwd: join(base, 'repo'),
      stdio: 'ignore',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    });
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const localDir = join(brainStateRoot(folder), OPENKNOWLEDGE_DIR, LOCAL_DIR);
    expect(localDir.startsWith(home.path)).toBe(true);
    await mkdir(localDir, { recursive: true });
    await writeFile(
      join(localDir, 'principal.json'),
      JSON.stringify({ id: owner, display_name: 'Me' }),
    );

    expect(await readOwnerLocalIdsForCloud({ projectDir: folder, contentDir: folder })).toEqual({
      ids: [owner],
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
