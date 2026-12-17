import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { IgnorePolicyUnavailableError } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { exportLocalBrainForCloud } from './cloud-export.ts';
import { inventoryLocalBrainForCloud } from './cloud-inventory.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

let base: string;
let brainDir: string;
let contentDir: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-root-policy-')));
  brainDir = join(base, 'project');
  contentDir = join(brainDir, 'docs');
  stateRoot = join(base, 'state');
  await mkdir(contentDir, { recursive: true });
  await mkdir(stateRoot);
  await writeFile(join(base, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(base, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  vi.stubEnv('GIT_CONFIG_COUNT', '0');
  vi.stubEnv('GIT_DIR', undefined);
  vi.stubEnv('GIT_WORK_TREE', undefined);
  vi.stubEnv('GIT_COMMON_DIR', undefined);
  vi.stubEnv('GIT_CONFIG_PARAMETERS', undefined);
  vi.stubEnv('GIT_CONFIG', undefined);
  vi.stubEnv('XDG_CONFIG_HOME', join(base, 'xdg'));
  await writeFile(join(contentDir, 'control.md'), '# Synthetic admitted content\n');
  await writeFile(join(contentDir, 'private.md'), '# Synthetic withheld content\n');
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  vi.unstubAllEnvs();
  await rm(base, { recursive: true, force: true });
});

async function start(): Promise<LocalBrainRuntime> {
  runtime = await openLocalBrainRuntime({
    folder: contentDir,
    projectDir: brainDir,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  return runtime;
}

async function importBeforeExclusion(): Promise<void> {
  const active = await start();
  expect(active.storage.docRegistry.lookupForLoad(storedDocumentPath('control.md'))).toBeDefined();
  expect(active.storage.docRegistry.lookupForLoad(storedDocumentPath('private.md'))).toBeDefined();
  await active.close();
  runtime = undefined;
  await writeFile(join(brainDir, '.gitignore'), '/docs/private.md\n');
}

test('initial local import honors brain-root ignore rules above the content folder', async () => {
  await writeFile(join(brainDir, '.gitignore'), '/docs/private.md\n');
  const active = await start();
  expect(active.storage.docRegistry.lookupForLoad(storedDocumentPath('control.md'))).toBeDefined();
  expect(
    active.storage.docRegistry.lookupForLoad(storedDocumentPath('private.md')),
  ).toBeUndefined();
});

test('Cloud inventory applies current brain-root rules to already imported documents', async () => {
  await importBeforeExclusion();
  const inventory = await inventoryLocalBrainForCloud({
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    contentDir,
    projectDir: brainDir,
    stateRoot,
    ownerLocalIds: [],
  });
  expect(inventory.counts.documents).toBe(1);
});

test('Cloud export omits brain-root exclusions from its manifest and seed payloads', async () => {
  await importBeforeExclusion();
  const exported = await exportLocalBrainForCloud({
    maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
    contentDir,
    projectDir: brainDir,
    stateRoot,
    ownerLocalIds: [],
    include: { history: false, comments: false, attachments: false, settings: false },
  });
  expect(exported.manifest.counts.docs).toBe(1);
  expect(exported.seeds.map((seed) => seed.documentPath)).toEqual(['control.md']);
});

test.each(['import', 'inventory', 'export'] as const)(
  'intermediate ignore rules constrain %s',
  async (surface) => {
    const parent = join(brainDir, 'area');
    await mkdir(parent);
    const nestedContent = join(parent, 'docs');
    await rename(contentDir, nestedContent);
    contentDir = nestedContent;
    if (surface !== 'import') {
      const active = await start();
      expect(
        active.storage.docRegistry.lookupForLoad(storedDocumentPath('private.md')),
      ).toBeDefined();
      await active.close();
      runtime = undefined;
    }
    await writeFile(join(parent, '.gitignore'), 'docs/private.md\n');
    if (surface === 'import') {
      const active = await start();
      expect(
        active.storage.docRegistry.lookupForLoad(storedDocumentPath('control.md')),
      ).toBeDefined();
      expect(
        active.storage.docRegistry.lookupForLoad(storedDocumentPath('private.md')),
      ).toBeUndefined();
    } else if (surface === 'inventory') {
      const inventory = await inventoryLocalBrainForCloud({
        maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
        contentDir,
        projectDir: brainDir,
        stateRoot,
        ownerLocalIds: [],
      });
      expect(inventory.counts.documents).toBe(1);
    } else {
      const exported = await exportLocalBrainForCloud({
        maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
        contentDir,
        projectDir: brainDir,
        stateRoot,
        ownerLocalIds: [],
        include: { history: false, comments: false, attachments: false, settings: false },
      });
      expect(exported.manifest.counts.docs).toBe(1);
      expect(exported.seeds.map((seed) => seed.documentPath)).toEqual(['control.md']);
    }
  },
);

test('a subfolder ignore file that cannot be read is skipped on first open while the other rules still apply', async () => {
  const sub = join(contentDir, 'sub');
  await mkdir(join(sub, '.gitignore'), { recursive: true });
  await writeFile(join(sub, 'kept.md'), '# Synthetic kept content\n');
  await writeFile(join(sub, 'secret.md'), '# Synthetic withheld content\n');
  await writeFile(join(brainDir, '.gitignore'), '/docs/sub/secret.md\n');
  const active = await start();
  expect(active.storage.docRegistry.lookupForLoad(storedDocumentPath('control.md'))).toBeDefined();
  expect(active.storage.docRegistry.lookupForLoad(storedDocumentPath('sub/kept.md'))).toBeDefined();
  expect(
    active.storage.docRegistry.lookupForLoad(storedDocumentPath('sub/secret.md')),
  ).toBeUndefined();
});

test('an imported brain still reopens when a subfolder ignore file becomes unreadable', async () => {
  const sub = join(contentDir, 'sub');
  await mkdir(sub);
  await writeFile(join(sub, 'kept.md'), '# Synthetic kept content\n');
  const first = await start();
  expect(first.storage.docRegistry.lookupForLoad(storedDocumentPath('sub/kept.md'))).toBeDefined();
  await first.close();
  runtime = undefined;
  await mkdir(join(sub, '.gitignore'));
  const reopened = await start();
  expect(
    reopened.storage.docRegistry.lookupForLoad(storedDocumentPath('control.md')),
  ).toBeDefined();
  expect(
    reopened.storage.docRegistry.lookupForLoad(storedDocumentPath('sub/kept.md')),
  ).toBeDefined();
});

test.each(['inventory', 'export'] as const)(
  'copying to Cloud refuses a brain whose subfolder ignore file cannot be read (%s)',
  async (surface) => {
    const sub = join(contentDir, 'sub');
    await mkdir(sub);
    await writeFile(join(sub, 'kept.md'), '# Synthetic kept content\n');
    const active = await start();
    expect(
      active.storage.docRegistry.lookupForLoad(storedDocumentPath('sub/kept.md')),
    ).toBeDefined();
    await active.close();
    runtime = undefined;
    await mkdir(join(sub, '.gitignore'));
    const copy =
      surface === 'inventory'
        ? inventoryLocalBrainForCloud({
            maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
            contentDir,
            projectDir: brainDir,
            stateRoot,
            ownerLocalIds: [],
          })
        : exportLocalBrainForCloud({
            maxFileBytes: CLOUD_UPLOAD_LIMITS.maxSize,
            contentDir,
            projectDir: brainDir,
            stateRoot,
            ownerLocalIds: [],
            include: { history: false, comments: false, attachments: false, settings: false },
          });
    await expect(copy).rejects.toBeInstanceOf(IgnorePolicyUnavailableError);
  },
);

test('a folder symlink that points at itself does not stop the first open', async () => {
  await symlink('loop', join(contentDir, 'loop'));
  const active = await start();
  expect(active.storage.docRegistry.lookupForLoad(storedDocumentPath('control.md'))).toBeDefined();
  expect(active.storage.docRegistry.lookupForLoad(storedDocumentPath('private.md'))).toBeDefined();
});
