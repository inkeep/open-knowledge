import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { forgetNativeSubscriptions } from '../../server/src/parcel-watcher-double.test-helper.ts';
import { openLocalBrainRuntime } from './runtime.ts';

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return parcelWatcherModule;
});

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test('one asset pass catalogues the files of a skill folder that appeared since the last file pass', async () => {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-skill-folder-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(join(folder, '.agents', 'skills'), { recursive: true });
  await writeFile(join(folder, 'a.md'), '# A\n');
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  await runtime.files.reconcile();
  await runtime.assets.reconcile();

  const skill = join(folder, '.agents', 'skills', 'notes');
  await mkdir(skill);
  await writeFile(
    join(skill, 'SKILL.md'),
    '---\nname: notes\ndescription: Notes\n---\n\n# Notes\n',
  );
  await writeFile(join(skill, 'logo.png'), Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]));
  await runtime.assets.reconcile();

  expect(
    runtime.storage.docRegistry.resolveAssetPath('.agents/skills/notes/logo.png'),
  ).toBeDefined();
});

function stallSkillManifestProbes(): { blocking: string[]; ranWhileStalled: () => number } {
  const isManifest = (path: fs.PathLike) => String(path).endsWith(`${sep}SKILL.md`);
  const blocking: string[] = [];
  const lstatSync = fs.lstatSync;
  vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options?: never) => {
    if (isManifest(path)) blocking.push(String(path));
    return lstatSync(path, options);
  }) as typeof fs.lstatSync);
  const lstat = fsp.lstat;
  let ranWhileStalled = 0;
  vi.spyOn(fsp, 'lstat').mockImplementation((async (path: fs.PathLike, options?: never) => {
    if (isManifest(path))
      await new Promise<void>((resume) =>
        setImmediate(() => {
          ranWhileStalled++;
          resume();
        }),
      );
    return lstat(path, options);
  }) as typeof fsp.lstat);
  return { blocking, ranWhileStalled: () => ranWhileStalled };
}

async function writeSkill(skill: string): Promise<void> {
  await mkdir(skill, { recursive: true });
  await writeFile(
    join(skill, 'SKILL.md'),
    '---\nname: notes\ndescription: Notes\n---\n\n# Notes\n',
  );
  await writeFile(join(skill, 'logo.png'), Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]));
}

test('an asset pass keeps the event loop running while a SKILL.md probe is stalled', async () => {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-skill-stall-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(join(folder, '.agents', 'skills'), { recursive: true });
  await writeFile(join(folder, 'a.md'), '# A\n');
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());
  await runtime.files.reconcile();
  await runtime.assets.reconcile();
  await writeSkill(join(folder, '.agents', 'skills', 'notes'));

  const probes = stallSkillManifestProbes();
  await runtime.assets.reconcile();

  expect(probes.blocking).toEqual([]);
  expect(probes.ranWhileStalled()).toBeGreaterThan(0);
  expect(
    runtime.storage.docRegistry.resolveAssetPath('.agents/skills/notes/logo.png'),
  ).toBeDefined();
});

test('opening a folder that holds a skill keeps the event loop running while a SKILL.md probe is stalled', async () => {
  forgetNativeSubscriptions();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-skill-open-stall-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await writeSkill(join(folder, 'guides', 'notes'));
  await writeFile(join(folder, 'a.md'), '# A\n\n![[logo.png]]\n');

  const probes = stallSkillManifestProbes();
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
  });
  cleanups.push(() => runtime.close());

  expect(probes.blocking).toEqual([]);
  expect(probes.ranWhileStalled()).toBeGreaterThan(0);
});
