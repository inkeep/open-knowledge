import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { brainSettingsCopyPath } from '@inkeep/openknowledge-core/brain-discovery';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  connectFetchMcpClient,
  uploadOverV1,
  v1UploadAnswer,
} from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test, vi } from 'vitest';
import { fileIdAt } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const POLL_DEADLINE_MS = 15_000;
const MAIN_SETTINGS = 'content:\n  attachmentFolderPath: ./media\n';
const OTHER_SETTINGS = 'content:\n  attachmentFolderPath: ./other-media\n';
const FOLDER_SETTING = 'content.attachmentFolderPath';
const PAUSED =
  "isn't available while the folder is on other; check out main, or sync other instead.";

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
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

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string) {
  const deadline = Date.now() + POLL_DEADLINE_MS;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(25);
  }
}

async function bootOnMain() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-branch-writers-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await mkdir(join(folder, 'media'));
  await writeFile(join(folder, '.openknowledge', 'config.yml'), MAIN_SETTINGS);
  await writeFile(join(folder, '.gitignore'), '.openknowledge/local/\n');
  await writeFile(join(folder, 'plan.md'), '# Plan\n\nOn main.\n');
  await writeFile(join(folder, 'media', 'logo.png'), PNG);
  git(folder, 'init', '-q', '-b', 'main');
  git(folder, 'add', '.');
  git(folder, 'commit', '-q', '-m', 'main');
  git(folder, 'checkout', '-q', '-b', 'other');
  await writeFile(join(folder, '.openknowledge', 'config.yml'), OTHER_SETTINGS);
  await writeFile(join(folder, 'plan.md'), '# Plan\n\nOn other.\n');
  git(folder, 'commit', '-q', '-am', 'other');
  git(folder, 'checkout', '-q', 'main');
  const host = await startHost(root, folder);
  await until(
    () => host.localBrain.files.reconcile(),
    (pass) => pass.fenced === undefined,
    'folder sync to run',
  );
  return { host, root, folder };
}

async function startHost(root: string, folder: string): Promise<LocalFolderHost> {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  await host.opening;
  return host;
}

async function switchTo(host: LocalFolderHost, folder: string, branch: string, fenced: boolean) {
  git(folder, 'checkout', '-q', branch);
  await until(
    () => host.localBrain.files.reconcile(),
    (pass) =>
      fenced
        ? pass.fenced?.reasons.some((reason) => reason.startsWith('mismatch@')) === true
        : pass.fenced === undefined,
    fenced ? `a pause on ${branch}` : `sync to resume on ${branch}`,
  );
}

async function folderBytes(folder: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const relPath = relative(folder, path);
      if (relPath === '.git' || relPath === join('.openknowledge', 'local')) continue;
      if (entry.isDirectory()) await walk(path);
      else
        files[relPath] = createHash('sha256')
          .update(await readFile(path))
          .digest('hex');
    }
  };
  await walk(folder);
  return files;
}

async function upload(host: LocalFolderHost, name: string) {
  return v1UploadAnswer(await uploadOverV1(host.url, PNG, { name, parentDocumentPath: 'plan.md' }));
}

async function uploadAsAgent(host: LocalFolderHost, name: string): Promise<unknown> {
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  try {
    const result = await client.callTool({
      name: 'upload',
      arguments: {
        name,
        parentDocumentPath: 'plan.md',
        content: PNG.toString('base64'),
        size: PNG.byteLength,
        sha256: createHash('sha256').update(PNG).digest('hex'),
      },
    });
    return result.structuredContent;
  } finally {
    await client.close();
  }
}

async function deleteAsset(host: LocalFolderHost, path: string): Promise<Response> {
  const assetId = await fileIdAt(host, 'asset', path);
  return fetch(`${host.url}/v1/brains/local/assets/${encodeURIComponent(assetId)}`, {
    method: 'DELETE',
    headers: { 'openknowledge-connection-type': 'cli' },
  });
}

function changeSettings(host: LocalFolderHost, value: string): Promise<Response> {
  return fetch(`${host.url}/v1/brains/local/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ set: { [FOLDER_SETTING]: value }, reset: [] }),
  });
}

async function attachmentFolder(host: LocalFolderHost): Promise<unknown> {
  const response = await fetch(`${host.url}/v1/brains/local/settings`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(200);
  const { settings } = (await response.json()) as {
    readonly settings: Record<string, { readonly value: unknown }>;
  };
  return settings[FOLDER_SETTING]?.value;
}

test('while the folder is on another branch, attachment upload and delete and a settings change each leave the folder as it is and say why', async () => {
  const { host, folder } = await bootOnMain();
  expect(await attachmentFolder(host)).toBe('./media');
  await switchTo(host, folder, 'other', true);
  const before = await folderBytes(folder);

  expect(await upload(host, 'new.png')).toMatchObject({
    status: 409,
    type: 'urn:openknowledge:error:sync-not-active',
    problem: { title: expect.stringContaining("Adding an attachment isn't available.") },
  });

  expect(await uploadAsAgent(host, 'agent.png')).toMatchObject({
    error: {
      code: 'sync-not-active',
      message:
        "Adding an attachment isn't available. The folder is on branch other but this brain syncs from main, so folder sync is paused. Ask the user to check out main, or to switch the brain to other. Nothing was saved.",
      retryable: false,
    },
  });

  const deleted = await deleteAsset(host, 'media/logo.png');
  expect(deleted.status).toBe(409);
  expect(await deleted.json()).toMatchObject({
    code: 'GIT_OPERATION_IN_PROGRESS',
    message: `Folder sync is paused. Deleting an attachment ${PAUSED}`,
    data: { committed: false },
  });

  const held = await fetch(`${host.url}/v1/brains/local/settings`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(held.status).toBe(200);
  const decision = (await held.json()).settings[FOLDER_SETTING].capabilities.change;
  expect(decision).toEqual({ allowed: false, reasons: ['git_operation_in_progress'] });
  const changed = await changeSettings(host, './elsewhere');
  expect(changed.status).toBe(409);
  expect((await changed.clone().json()).code.toLowerCase()).toBe(decision.reasons[0]);
  expect(await changed.json()).toMatchObject({
    code: 'GIT_OPERATION_IN_PROGRESS',
    message: `Folder sync is paused. Changing the brain settings ${PAUSED}`,
  });

  expect(await attachmentFolder(host)).toBe('./media');
  expect(await folderBytes(folder)).toEqual(before);
  expect(git(folder, 'status', '--porcelain')).toBe('');
});

test('sending the bytes another branch put at an attachment name, while the folder is on that branch, is refused at create and says why', async () => {
  const { host, folder } = await bootOnMain();
  const otherLogo = Buffer.concat([PNG, Buffer.from('other branch')]);
  await switchTo(host, folder, 'other', true);
  await writeFile(join(folder, 'media', 'logo.png'), otherLogo);
  git(folder, 'commit', '-q', '-am', 'other logo');
  await switchTo(host, folder, 'main', false);
  await switchTo(host, folder, 'other', true);

  expect(
    await uploadOverV1(host.url, otherLogo, { name: 'logo.png', parentDocumentPath: 'plan.md' }),
  ).toMatchObject({
    kind: 'refused',
    phase: 'create',
    failure: {
      status: 409,
      problem: {
        type: 'urn:openknowledge:error:sync-not-active',
        title: expect.stringContaining("Adding an attachment isn't available."),
      },
    },
  });
});

test('a restore from the trash while the folder is on another branch names both branches', async () => {
  const { host, folder } = await bootOnMain();
  const trashed = await deleteAsset(host, 'media/logo.png');
  expect(trashed.status).toBe(200);
  const { trashEntry } = (await trashed.json()) as { trashEntry: { id: string } };
  const trashEntryId = trashEntry.id;
  await switchTo(host, folder, 'other', true);
  const before = await folderBytes(folder);

  const restored = await fetch(
    `${host.url}/v1/brains/local/trash/${encodeURIComponent(trashEntryId)}/restore`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: '{}',
    },
  );
  expect(restored.status).toBe(409);
  expect(await restored.json()).toMatchObject({
    code: 'GIT_OPERATION_IN_PROGRESS',
    message: `Folder sync is paused. Restoring from the trash ${PAUSED}`,
    data: { committed: false },
  });
  expect(await folderBytes(folder)).toEqual(before);
});

test('back on the locked branch, the refused attachment upload and delete and settings change run as usual', async () => {
  const { host, folder } = await bootOnMain();
  await switchTo(host, folder, 'other', true);
  expect((await upload(host, 'new.png')).status).toBe(409);
  expect((await deleteAsset(host, 'media/logo.png')).status).toBe(409);
  expect((await changeSettings(host, './elsewhere')).status).toBe(409);

  await switchTo(host, folder, 'main', false);
  const uploaded = await upload(host, 'new.png');
  expect(uploaded.status).toBe(200);
  expect(await readFile(join(folder, 'media', 'new.png'))).toEqual(PNG);
  expect((await deleteAsset(host, 'media/logo.png')).status).toBe(200);
  await expect(readFile(join(folder, 'media', 'logo.png'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  expect((await changeSettings(host, './elsewhere')).status).toBe(200);
  expect(await readFile(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toBe(
    'content:\n  attachmentFolderPath: ./elsewhere\n',
  );
});

test('a restart while the folder is on another branch keeps reading the settings the brain had on its locked branch', async () => {
  const { host, root, folder } = await bootOnMain();
  await switchTo(host, folder, 'other', true);
  await host.close();
  hosts.splice(hosts.indexOf(host), 1);

  const restarted = await startHost(root, folder);
  await until(
    () => restarted.localBrain.files.reconcile(),
    (pass) => pass.fenced?.reasons.some((reason) => reason.startsWith('mismatch@')) === true,
    'the pause on other after the restart',
  );
  expect(await readFile(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toBe(OTHER_SETTINGS);
  expect(await attachmentFolder(restarted)).toBe('./media');
  const changed = await changeSettings(restarted, './elsewhere');
  expect(changed.status).toBe(409);
  expect(await changed.json()).toMatchObject({
    message: `Folder sync is paused. Changing the brain settings ${PAUSED}`,
  });
  expect(await attachmentFolder(restarted)).toBe('./media');

  await switchTo(restarted, folder, 'main', false);
  await writeFile(
    join(folder, '.openknowledge', 'config.yml'),
    'content:\n  attachmentFolderPath: ./edited-on-main\n',
  );
  await until(
    () => attachmentFolder(restarted),
    (value) => value === './edited-on-main',
    "the folder's settings file to be read again on main",
  );
});

test('a folder paused for a submodule on its locked branch, with no saved settings copy, reads the settings of its locked branch', async () => {
  const { host, root, folder } = await bootOnMain();
  const library = join(root, 'library');
  await mkdir(library);
  await writeFile(join(library, 'README.md'), '# Library\n');
  git(library, 'init', '-q', '-b', 'main');
  git(library, 'add', '.');
  git(library, 'commit', '-q', '-m', 'library');
  git(folder, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', library, 'vendor/lib');
  await rm(brainSettingsCopyPath(folder));

  await until(
    () => host.localBrain.files.reconcile(),
    (pass) => pass.fenced?.reasons.some((reason) => reason.startsWith('submodule@')) === true,
    'the submodule pause',
  );
  expect(await attachmentFolder(host)).toBe('./media');
});

test('a checkout that lands after the entry check still stops an attachment upload and delete before they touch the folder', async () => {
  const { host, folder } = await bootOnMain();
  const { folderBranch } = host.localBrain;
  await switchTo(host, folder, 'other', true);
  const before = await folderBytes(folder);
  const entryCheckPassed = (): void => {
    vi.spyOn(folderBranch, 'settled').mockResolvedValueOnce(undefined);
  };

  entryCheckPassed();
  expect(await upload(host, 'new.png')).toMatchObject({
    status: 409,
    type: 'urn:openknowledge:error:sync-not-active',
    problem: { title: expect.stringContaining("Adding an attachment isn't available.") },
  });

  entryCheckPassed();
  const deleted = await deleteAsset(host, 'media/logo.png');
  expect(deleted.status).toBe(409);
  expect(await deleted.json()).toMatchObject({
    message: `Folder sync is paused. Deleting an attachment ${PAUSED}`,
  });

  expect(await folderBytes(folder)).toEqual(before);
  await switchTo(host, folder, 'main', false);
  expect(host.localBrain.storage.docRegistry.resolveAssetPath('media/logo.png')).toBeDefined();
});
