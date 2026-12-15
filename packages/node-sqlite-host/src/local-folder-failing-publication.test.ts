import { existsSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLogger } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { isPublicationArtifactOf } from '../../daemon/src/publication-artifact.test-helper.ts';
import {
  deletePage,
  documentIdOf,
  fileActions,
  livePageNames,
  makeFolderHostSandbox,
  onDisk,
  renamePage,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { registerLongNamePageTests } from './long-name-page.test-helper.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const busy = vi.hoisted(() => ({
  paths: new Set<string>(),
  removals: new Set<string>(),
  code: 'EBUSY' as 'EBUSY' | 'EPERM',
  details: { EBUSY: 'resource busy or locked', EPERM: 'operation not permitted' },
  errnos: { EBUSY: -16, EPERM: -1 },
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  const refuse = (from: string, to: string): void => {
    if (!busy.paths.has(from) && !busy.paths.has(to)) return;
    throw Object.assign(
      new Error(`${busy.code}: ${busy.details[busy.code]}, rename '${from}' -> '${to}'`),
      { code: busy.code, errno: busy.errnos[busy.code], syscall: 'rename', path: from, dest: to },
    );
  };
  return {
    ...server,
    tracedRename: async (
      from: string,
      to: string,
      publish?: (from: string, to: string) => Promise<void>,
    ) => {
      refuse(from, to);
      return server.tracedRename(from, to, publish);
    },
    tracedRm: async (...args: Parameters<typeof server.tracedRm>) => {
      const [path] = args;
      if (busy.paths.has(String(path)))
        throw Object.assign(
          new Error(`${busy.code}: ${busy.details[busy.code]}, unlink '${String(path)}'`),
          { code: busy.code, errno: busy.errnos[busy.code], syscall: 'unlink', path },
        );
      return server.tracedRm(...args);
    },
    tracedExchange: async (from: string, to: string, exchange: () => Promise<boolean>) => {
      refuse(from, to);
      return server.tracedExchange(from, to, exchange);
    },
    tracedRmdirSync: (path: string) => {
      if (busy.paths.has(path) || busy.removals.has(path))
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), {
          code: 'EBUSY',
          errno: -16,
          syscall: 'rmdir',
          path,
        });
      return server.tracedRmdirSync(path);
    },
  };
});

function holdBusy(paths: readonly string[], code: typeof busy.code = 'EBUSY'): void {
  onTestFinished(releaseBusy);
  busy.code = code;
  for (const path of paths) busy.paths.add(path);
}

function releaseBusy(): void {
  busy.paths.clear();
  busy.removals.clear();
  busy.code = 'EBUSY';
}

function holdRemovalBusy(paths: readonly string[]): void {
  onTestFinished(releaseBusy);
  for (const path of paths) busy.removals.add(path);
}

function deleteFolder(host: LocalFolderHost, path: string) {
  return fileActions(host).delete({ kind: 'folder', path, includeDeleted: true });
}

async function writeAsAgent(host: LocalFolderHost, path: string, content: string) {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, path, {
    content,
    mode: 'replace',
  });
  expect(response.status).toBe(200);
  const { outcome, saved, nextStep, detail } = (await response.json()) as Record<string, unknown>;
  return { outcome, saved, nextStep, detail };
}

async function documentContent(host: LocalFolderHost, path: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

async function moveFolder(host: LocalFolderHost, fromPath: string, toPath: string) {
  const moved = await fileActions(host).move({ kind: 'folder', fromPath, toPath });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
}

function openEditor(host: LocalFolderHost, name: string): Promise<HocuspocusProvider> {
  return new Promise((resolve, reject) => {
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name,
      document: new Y.Doc(),
      onSynced: () => {
        clearTimeout(timer);
        resolve(provider);
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        provider.destroy();
        reject(new Error(`${name} was refused: ${reason}`));
      },
    });
    const timer = setTimeout(() => {
      provider.destroy();
      reject(new Error(`${name} did not sync`));
    }, 10_000);
  });
}

async function typeUntilOnDisk(
  host: LocalFolderHost,
  name: string,
  file: string,
  text: string,
): Promise<void> {
  const editor = await openEditor(host, name);
  try {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText(text)]);
    editor.document.getXmlFragment('default').push([paragraph]);
    await vi.waitFor(
      async () => {
        await host.localBrain.files.reconcile();
        expect(await onDisk(file)).toContain(text);
      },
      { timeout: 15_000, interval: 250 },
    );
  } finally {
    editor.destroy();
  }
}

test('a page whose file stays busy is held with its error while an editor edit to another page reaches disk, and lands once the file is free', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'a.md': '# A\n\nBase A.\n', 'b.md': '# B\n\nBase B.\n' },
    'ok-failing-publication-',
  );
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const pageA = join(sandbox.folder, 'a.md');
  const pageB = join(sandbox.folder, 'b.md');

  holdBusy([pageA]);
  const answer = await writeAsAgent(host, 'a.md', '# A\n\nAgent edit to A.\n');
  expect
    .soft(answer)
    .toMatchObject({ outcome: 'projection_held', saved: false, nextStep: 're_read' });
  expect
    .soft(answer.detail)
    .toEqual(
      expect.stringContaining(
        'OpenKnowledge could not write a.md (EBUSY: resource busy or locked)',
      ),
    );
  expect
    .soft(answer.detail)
    .toEqual(
      expect.stringContaining(
        'If later writes come back with the same error, tell the user which file it is and the error.',
      ),
    );
  expect(await documentContent(host, 'a.md')).toBe('# A\n\nAgent edit to A.\n');
  expect(await onDisk(pageA)).toBe('# A\n\nBase A.\n');

  await typeUntilOnDisk(host, 'b.md', pageB, 'Typed in the editor.');

  const held = await files.reconcile();
  expect(held.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'a.md', code: 'EBUSY' }),
  ]);
  await expect(files.withFilesSettled(async () => 'ran')).rejects.toThrow(
    'Local files have unresolved changes (files and folders OpenKnowledge could not write, retried on every pass: a.md (EBUSY: resource busy or locked))',
  );
  expect(await onDisk(pageA)).toBe('# A\n\nBase A.\n');

  releaseBusy();
  const landed = await files.reconcile();
  expect(landed.projection.failedPublications).toBeUndefined();
  expect(await onDisk(pageA)).toBe('# A\n\nAgent edit to A.\n');
  expect(await onDisk(pageB)).toContain('Typed in the editor.');
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});

test('a page whose file is busy for one pass lands on the next pass while the other page lands on the first', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'a.md': '# A\n\nBase A.\n', 'b.md': '# B\n\nBase B.\n' },
    'ok-failing-publication-',
  );
  onTestFinished(() => sandbox.close());
  const heldSaves = new Set(['a.md', 'b.md']);
  const host = await sandbox.start({ holdPublication: (relPath) => heldSaves.has(relPath) });
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const pageA = join(sandbox.folder, 'a.md');
  const pageB = join(sandbox.folder, 'b.md');

  await writeAsAgent(host, 'a.md', '# A\n\nAgent edit to A.\n');
  await writeAsAgent(host, 'b.md', '# B\n\nAgent edit to B.\n');
  expect({ a: await onDisk(pageA), b: await onDisk(pageB) }).toEqual({
    a: '# A\n\nBase A.\n',
    b: '# B\n\nBase B.\n',
  });

  holdBusy([pageA]);
  heldSaves.clear();
  const first = await files.reconcile();
  expect(first.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'a.md', code: 'EBUSY' }),
  ]);
  expect({ a: await onDisk(pageA), b: await onDisk(pageB) }).toEqual({
    a: '# A\n\nBase A.\n',
    b: '# B\n\nAgent edit to B.\n',
  });

  releaseBusy();
  const next = await files.reconcile();
  expect(next.projection.failedPublications).toBeUndefined();
  expect(await onDisk(pageA)).toBe('# A\n\nAgent edit to A.\n');
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});

test('pages in a folder whose rename keeps failing wait at the old path and say why, while an editor edit to another page reaches disk', async () => {
  const sandbox = await makeFolderHostSandbox(
    {
      'sub/page.md': '# Page\n\nSaved.\n',
      'sub/child/deep.md': '# Deep\n',
      'other.md': '# Other\n',
    },
    'ok-failing-publication-',
  );
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const oldFolder = join(sandbox.folder, 'sub');
  const newFolder = join(sandbox.folder, 'moved');

  holdBusy([oldFolder]);
  await moveFolder(host, 'sub', 'moved');

  const held = await files.reconcile();
  expect(held.projection.heldFolders).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ relPath: 'moved', reason: 'publication-failed' }),
    ]),
  );
  expect(await onDisk(join(oldFolder, 'page.md'))).toBe('# Page\n\nSaved.\n');
  expect(await onDisk(join(oldFolder, 'child', 'deep.md'))).toBe('# Deep\n');
  expect(existsSync(newFolder)).toBe(false);

  const answer = await writeAsAgent(host, 'moved/page.md', '# Page\n\nEdited in the app.\n');
  expect(answer).toMatchObject({ outcome: 'projection_held', saved: false, nextStep: 're_read' });
  expect(answer.detail).toEqual(expect.stringMatching(/folder moved.*EBUSY/));
  expect(answer.detail).toEqual(
    expect.stringContaining('tell the user which folder it is and the error'),
  );
  expect(existsSync(newFolder)).toBe(false);
  expect(await onDisk(join(oldFolder, 'page.md'))).toBe('# Page\n\nSaved.\n');

  await typeUntilOnDisk(host, 'other.md', join(sandbox.folder, 'other.md'), 'Typed in the editor.');
  await expect(files.withFilesSettled(async () => 'ran')).rejects.toThrow(
    'Local files have unresolved changes (files and folders OpenKnowledge could not write, retried on every pass: moved/ (EBUSY: resource busy or locked))',
  );
  expect(existsSync(newFolder)).toBe(false);

  releaseBusy();
  const landed = await files.reconcile();
  expect(landed.projection.heldFolders).toBeUndefined();
  expect(await onDisk(join(newFolder, 'page.md'))).toBe('# Page\n\nEdited in the app.\n');
  expect(await onDisk(join(newFolder, 'child', 'deep.md'))).toBe('# Deep\n');
  expect(existsSync(oldFolder)).toBe(false);
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});

test('a folder renamed while a page in it cannot be written waits with its other pages, and moves once the page is free', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    'ok-failing-publication-',
  );
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const oldFolder = join(sandbox.folder, 'sub');
  const newFolder = join(sandbox.folder, 'moved');

  holdBusy([join(oldFolder, 'a.md')]);
  const answer = await writeAsAgent(host, 'sub/a.md', '# A\n\nAgent edit.\n');
  expect(answer).toMatchObject({ outcome: 'projection_held', saved: false, nextStep: 're_read' });
  expect(answer.detail).toEqual(expect.stringMatching(/sub\/a\.md.*EBUSY/));
  await moveFolder(host, 'sub', 'moved');

  const held = await files.reconcile();
  expect(held.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'sub/a.md', code: 'EBUSY' }),
  ]);
  expect(existsSync(newFolder)).toBe(false);
  expect({
    a: await onDisk(join(oldFolder, 'a.md')),
    b: await onDisk(join(oldFolder, 'b.md')),
  }).toEqual({
    a: '# A\n',
    b: '# B\n',
  });

  releaseBusy();
  const landed = await files.reconcile();
  expect(landed.projection.failedPublications).toBeUndefined();
  expect(landed.projection.heldFolders).toBeUndefined();
  expect(existsSync(oldFolder)).toBe(false);
  expect({
    a: await onDisk(join(newFolder, 'a.md')),
    b: await onDisk(join(newFolder, 'b.md')),
  }).toEqual({
    a: '# A\n\nAgent edit.\n',
    b: '# B\n',
  });
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});

async function folderWithPagesAheadOfIt(
  sandbox: Awaited<ReturnType<typeof makeFolderHostSandbox>>,
) {
  let holdingFolder = true;
  const host = await sandbox.start({
    holdPublication: (relPath) => holdingFolder && relPath === 'moved',
  });
  await host.opening;
  await host.localBrain.files.reconcile();
  const newFolder = join(sandbox.folder, 'moved');
  const oldFolder = join(sandbox.folder, 'sub');

  await moveFolder(host, 'sub', 'moved');
  expect(readdirSync(newFolder).sort()).toEqual(['a.md', 'b.md']);
  expect(readdirSync(oldFolder)).toEqual([]);
  return {
    host,
    newFolder,
    oldFolder,
    releaseFolder: () => {
      holdingFolder = false;
    },
  };
}

test('pages that moved ahead of a folder whose rename was held land with it once the hold ends, and its emptied old folder is removed without anyone removing it', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    'ok-failing-publication-',
  );
  onTestFinished(() => sandbox.close());
  const { host, newFolder, oldFolder, releaseFolder } = await folderWithPagesAheadOfIt(sandbox);
  const files = host.localBrain.files;

  releaseFolder();
  const released = await files.reconcile();
  expect(released.projection.heldFolders).toBeUndefined();
  expect(existsSync(oldFolder)).toBe(false);
  expect(readdirSync(newFolder).sort()).toEqual(['a.md', 'b.md']);

  await typeUntilOnDisk(host, 'moved/b.md', join(newFolder, 'b.md'), 'Typed in the editor.');
  expect(await writeAsAgent(host, 'moved/a.md', '# A\n\nAgent edit.\n')).toMatchObject({
    outcome: 'applied',
    saved: true,
  });
  expect(await onDisk(join(newFolder, 'a.md'))).toBe('# A\n\nAgent edit.\n');
  expect(await writeAsAgent(host, 'moved/c.md', '# C\n')).toMatchObject({
    outcome: 'applied',
    saved: true,
  });
  expect(await onDisk(join(newFolder, 'c.md'))).toBe('# C\n');
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});

test('pages that moved ahead of a folder keep saving in place while a file that file sync leaves out, left in the old folder, keeps the folder held and is named, and the folder lands once the person moves the old folder away', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'sub/a.md': '# A\n', 'sub/b.md': '# B\n' },
    'ok-failing-publication-',
  );
  onTestFinished(() => sandbox.close());
  const { host, newFolder, oldFolder, releaseFolder } = await folderWithPagesAheadOfIt(sandbox);
  const files = host.localBrain.files;
  writeFileSync(join(oldFolder, '.DS_Store'), 'My own notes.\n');

  releaseFolder();
  const held = await files.reconcile();
  expect(held.projection.heldFolders).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        relPath: 'moved',
        reason: 'publication-failed',
        failure: {
          message: 'Folder rename conflicts with local files',
          needs: {
            kind: 'old-folder-on-disk',
            relPath: 'sub',
            holding: { names: ['.DS_Store'], count: 1 },
          },
        },
      }),
    ]),
  );

  await typeUntilOnDisk(host, 'moved/b.md', join(newFolder, 'b.md'), 'Typed in the editor.');
  expect(await writeAsAgent(host, 'moved/a.md', '# A\n\nAgent edit.\n')).toMatchObject({
    outcome: 'applied',
    saved: true,
  });
  expect(await onDisk(join(newFolder, 'a.md'))).toBe('# A\n\nAgent edit.\n');

  const created = await writeAsAgent(host, 'moved/c.md', '# C\n');
  expect(created).toMatchObject({ outcome: 'refused', saved: false, nextStep: 'none' });
  expect(created.detail).toEqual(
    expect.stringContaining(
      'OpenKnowledge cannot update the folder moved on disk (Folder rename conflicts with local files) until it changes there: the folder sub is still on disk next to moved, holding .DS_Store; once sub is gone, for example after moving what is left in it into moved, OpenKnowledge takes moved as the folder, which releases the page',
    ),
  );
  expect(created.detail).not.toEqual(expect.stringContaining('tries again'));
  await expect(files.withFilesSettled(async () => 'ran')).rejects.toThrow(
    'Local files have unresolved changes (files and folders OpenKnowledge cannot write until they change on disk: moved/ (Folder rename conflicts with local files; the folder sub is still on disk next to moved, holding .DS_Store))',
  );
  expect(readdirSync(oldFolder)).toEqual(['.DS_Store']);
  expect(await onDisk(join(oldFolder, '.DS_Store'))).toBe('My own notes.\n');

  const keptAway = join(sandbox.root, 'sub-kept');
  renameSync(oldFolder, keptAway);
  const released = await files.reconcile();
  expect(released.projection.heldFolders).toBeUndefined();
  expect(await onDisk(join(keptAway, '.DS_Store'))).toBe('My own notes.\n');
  expect(await onDisk(join(newFolder, 'c.md'))).toBe('# C\n');
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});

test('a deleted folder whose directory cannot be removed is held to that folder while the pass goes on, and is dropped once it is gone', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'gone/page.md': '# Gone\n', 'other.md': '# Other\n' },
    'ok-failing-publication-',
  );
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const goneFolder = join(sandbox.folder, 'gone');
  const warn = vi.spyOn(getLogger('local-folder-host'), 'warn');
  onTestFinished(() => warn.mockRestore());

  holdRemovalBusy([goneFolder]);
  const deleted = await deleteFolder(host, 'gone');

  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  expect(warn.mock.calls.map(([fields]) => fields)).toContainEqual(
    expect.objectContaining({
      outcome: 'projection-held',
      unwritten: ['gone/ (EBUSY: resource busy or locked)'],
    }),
  );
  expect(readdirSync(goneFolder)).toEqual([]);

  releaseBusy();
  const next = await files.reconcile();
  expect(existsSync(goneFolder)).toBe(false);
  expect(next.projection.heldFolders).toBeUndefined();
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});

test('a folder deleted while another app holds its directory open leaves only that empty directory while other pages keep saving, and the directory goes once the folder is free', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'gone/page.md': '# Gone\n', 'other.md': '# Other\n' },
    'ok-failing-publication-',
  );
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const goneFolder = join(sandbox.folder, 'gone');
  const registry = host.localBrain.storage.docRegistry;

  const page = await documentIdOf(host, 'gone/page.md');
  holdBusy([goneFolder]);
  const deleted = await deleteFolder(host, 'gone');

  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  expect(deleted.body).toMatchObject({ deleted: [{ kind: 'document', documentId: page }] });
  await files.reconcile();
  expect(registry.idForPath(storedDocumentPath('gone/page.md'))).toBeUndefined();
  expect(readdirSync(goneFolder)).toEqual([]);
  await typeUntilOnDisk(host, 'other.md', join(sandbox.folder, 'other.md'), 'Typed in the editor.');

  releaseBusy();
  await files.reconcile();
  expect(existsSync(goneFolder)).toBe(false);
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});

test.each(['EBUSY', 'EPERM'] as const)(
  'a page deleted in the app while another program holds its file (%s) keeps the file on disk and out of the pages, and removes it once the file is free',
  async (code) => {
    const sandbox = await makeFolderHostSandbox(
      { 'a.md': '# A\n\nBase A.\n', 'b.md': '# B\n\nBase B.\n' },
      'ok-failing-publication-',
    );
    onTestFinished(() => sandbox.close());
    const host = await sandbox.start();
    await host.opening;
    const files = host.localBrain.files;
    await files.reconcile();
    const pageA = join(sandbox.folder, 'a.md');

    holdBusy([pageA], code);
    expect(await deletePage(host, 'a.md')).toBe(200);
    for (let pass = 0; pass < 2; pass += 1) {
      const held = await files.reconcile();
      expect(held.projection.failedPublications).toEqual([
        expect.objectContaining({ relPath: 'a.md', code }),
      ]);
      expect(await onDisk(pageA)).toBe('# A\n\nBase A.\n');
      expect(await livePageNames(host)).toEqual(['b.md']);
    }
    await expect(files.withFilesSettled(async () => 'ran')).rejects.toThrow(
      `Local files have unresolved changes (files and folders OpenKnowledge could not write, retried on every pass: a.md (${code}: ${busy.details[code]}))`,
    );

    releaseBusy();
    const removed = await files.reconcile();
    expect(removed.projection.failedPublications).toBeUndefined();
    expect(await onDisk(pageA)).toBeNull();
    expect(
      readdirSync(sandbox.folder).filter(
        (name) => name.startsWith('a.md') || isPublicationArtifactOf(name, 'a.md'),
      ),
    ).toEqual([]);
    expect(await livePageNames(host)).toEqual(['b.md']);
    expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
  },
);

registerLongNamePageTests();

test('a page deleted in the app while another program holds its file comes in as a new page when that program saves a change to the file', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'a.md': '# A\n\nBase A.\n', 'b.md': '# B\n\nBase B.\n' },
    'ok-failing-publication-',
  );
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const pageA = join(sandbox.folder, 'a.md');
  const deleted = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('a.md'));
  expect(deleted).toBeDefined();

  holdBusy([pageA]);
  expect(await deletePage(host, 'a.md')).toBe(200);
  const held = await files.reconcile();
  expect(held.projection.failedPublications).toEqual([
    expect.objectContaining({ relPath: 'a.md', code: 'EBUSY' }),
  ]);
  writeFileSync(pageA, '# A\n\nSaved by the other program.\n');
  await files.reconcile();
  await files.reconcile();

  expect(await onDisk(pageA)).toBe('# A\n\nSaved by the other program.\n');
  expect(await livePageNames(host)).toEqual(['a.md', 'b.md']);
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('a.md'))).not.toBe(
    deleted,
  );
  expect(await documentContent(host, 'a.md')).toBe('# A\n\nSaved by the other program.\n');
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});

async function pageRenamedWhileItsOldFileIsHeld(code: typeof busy.code) {
  const sandbox = await makeFolderHostSandbox(
    { 'a.md': '# A\n\nBase A.\n', 'b.md': '# B\n\nBase B.\n' },
    'ok-failing-publication-',
  );
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start();
  await host.opening;
  const files = host.localBrain.files;
  await files.reconcile();
  const oldFile = join(sandbox.folder, 'a.md');
  const newFile = join(sandbox.folder, 'renamed.md');

  holdBusy([oldFile], code);
  await renamePage(host, 'a.md', 'renamed.md');
  for (let pass = 0; pass < 2; pass += 1) {
    const held = await files.reconcile();
    expect(held.projection.failedPublications).toEqual([expect.objectContaining({ code })]);
    expect({
      old: await onDisk(oldFile),
      renamed: await onDisk(newFile),
      pages: await livePageNames(host),
    }).toEqual({
      old: '# A\n\nBase A.\n',
      renamed: '# A\n\nBase A.\n',
      pages: ['b.md', 'renamed.md'],
    });
  }
  return { sandbox, host, files, oldFile, newFile };
}

test.each(['EBUSY', 'EPERM'] as const)(
  'a page renamed in the app while another program holds its old file (%s) keeps that file on disk and out of the pages, and removes it once the file is free',
  async (code) => {
    const { sandbox, host, files, oldFile, newFile } = await pageRenamedWhileItsOldFileIsHeld(code);
    await expect(files.withFilesSettled(async () => 'ran')).rejects.toThrow(
      `${code}: ${busy.details[code]}`,
    );

    releaseBusy();
    const removed = await files.reconcile();
    expect(removed.projection.failedPublications).toBeUndefined();
    expect({
      old: await onDisk(oldFile),
      leftovers: readdirSync(sandbox.folder).filter(
        (name) => name.startsWith('a.md') || isPublicationArtifactOf(name, 'a.md'),
      ),
      renamed: await onDisk(newFile),
      pages: await livePageNames(host),
      page: await documentContent(host, 'renamed.md'),
    }).toEqual({
      old: null,
      leftovers: [],
      renamed: '# A\n\nBase A.\n',
      pages: ['b.md', 'renamed.md'],
      page: '# A\n\nBase A.\n',
    });
    expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
  },
);

test('a page renamed in the app while another program holds its old file leaves a change that program saves there to come in as a new page, and keeps the renamed page', async () => {
  const { sandbox, host, files, oldFile, newFile } =
    await pageRenamedWhileItsOldFileIsHeld('EBUSY');
  const renamed = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'));

  writeFileSync(oldFile, '# A\n\nSaved by the other program.\n');
  await files.reconcile();
  await files.reconcile();

  expect({
    old: await onDisk(oldFile),
    leftovers: readdirSync(sandbox.folder).filter(
      (name) => name.startsWith('a.md.') || isPublicationArtifactOf(name, 'a.md'),
    ),
    renamed: await onDisk(newFile),
    pages: await livePageNames(host),
    added: await documentContent(host, 'a.md'),
    page: await documentContent(host, 'renamed.md'),
  }).toEqual({
    old: '# A\n\nSaved by the other program.\n',
    leftovers: [],
    renamed: '# A\n\nBase A.\n',
    pages: ['a.md', 'b.md', 'renamed.md'],
    added: '# A\n\nSaved by the other program.\n',
    page: '# A\n\nBase A.\n',
  });
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(
    renamed,
  );
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('a.md'))).not.toBe(
    renamed,
  );
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});
