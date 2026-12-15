import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  bootFolderHostRig,
  deletePage,
  fileActions,
  filesIn,
  movePage,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

async function appendAsAgent(host: LocalFolderHost, path: string, content: string) {
  const response = await writeDocumentAt(
    `${host.url}/v1/brains/local`,
    path,
    { content, mode: 'append' },
    { create: false },
  );
  await response.body?.cancel();
}

async function answerAsAgent(host: LocalFolderHost, path: string, content: string) {
  const response = await writeDocumentAt(
    `${host.url}/v1/brains/local`,
    path,
    { content, mode: 'append' },
    { create: false },
  );
  expect(response.status).toBe(200);
  const { outcome, saved, nextStep, detail } = (await response.json()) as Record<string, unknown>;
  return { outcome, saved, nextStep, detail };
}

async function openConflicts(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ reason: string }>(
    'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
    [],
  );
  return rows.map(({ reason }) => reason);
}

async function documentContent(host: LocalFolderHost, path: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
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

function typeParagraph(provider: HocuspocusProvider, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  provider.document.getXmlFragment('default').push([paragraph]);
}

test('a file put where a folder stood holds the folder while a page in it has an edit waiting, other pages keep syncing both ways, and removing the file saves the edit', async () => {
  const heldSaves = new Set<string>();
  const rig = await bootFolderHostRig(
    {
      'sub/inside.md': '# Inside\n',
      'outside.md': '# Outside\n',
      'typed.md': '# Typed\n',
    },
    { holdPublication: (relPath) => heldSaves.has(relPath) },
  );
  onTestFinished(() => rig.close());
  await rig.host.opening;
  const { host, folder } = rig;
  const files = host.localBrain.files;
  await files.reconcile();
  const inside = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/inside.md'));
  if (inside === undefined) throw new Error('sub/inside.md was not taken in');

  heldSaves.add('sub/inside.md');
  await appendAsAgent(host, 'sub/inside.md', 'Agent line.\n');
  expect(await documentContent(host, 'sub/inside.md')).toContain('Agent line.');
  expect(await readFile(join(folder, 'sub', 'inside.md'), 'utf8')).toBe('# Inside\n');

  rmSync(join(folder, 'sub'), { recursive: true });
  writeFileSync(join(folder, 'sub'), 'plain file\n');
  heldSaves.clear();
  await writeFile(join(folder, 'outside.md'), '# Outside, changed on disk\n');

  const held = await files.reconcile();
  expect(held.projection.heldFolders).toEqual([
    { folderId: expect.any(String), relPath: 'sub', reason: 'folder-replaced' },
  ]);
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/inside.md'))).toBe(
    inside,
  );
  expect(await documentContent(host, 'outside.md')).toBe('# Outside, changed on disk\n');
  await expect(files.flushDocuments([inside])).rejects.toThrow(
    'Local document sub/inside.md is held',
  );
  await expect(files.withFilesSettled(async () => 'ran')).rejects.toThrow('replaced folders: sub');

  const editor = await openEditor(host, 'typed.md');
  try {
    typeParagraph(editor, 'Typed in the app');
    await vi.waitFor(
      async () =>
        expect(await readFile(join(folder, 'typed.md'), 'utf8')).toContain('Typed in the app'),
      { timeout: 15_000 },
    );
  } finally {
    editor.destroy();
  }
  expect(readFileSync(join(folder, 'sub'), 'utf8')).toBe('plain file\n');

  await rm(join(folder, 'sub'));
  const released = await files.reconcile();
  expect(released.projection.heldFolders).toBeUndefined();
  const saved = await readFile(join(folder, 'sub', 'inside.md'), 'utf8');
  expect(saved).toContain('Agent line.');
  expect(saved).toBe(await documentContent(host, 'sub/inside.md'));
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/inside.md'))).toBe(
    inside,
  );
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
});

function fileText(path: string): string {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return 'absent';
  if (!entry.isFile()) return entry.isDirectory() ? 'a folder' : 'not a file';
  return readFileSync(path, 'utf8');
}

async function bootWithEditWaitingWhereFolderBecameFile() {
  const heldSaves = new Set<string>();
  const rig = await bootFolderHostRig(
    { 'sub/inside.md': '# Inside\n' },
    { holdPublication: (relPath) => heldSaves.has(relPath) },
  );
  onTestFinished(() => rig.close());
  await rig.host.opening;
  const { host, folder } = rig;
  const files = host.localBrain.files;
  await files.reconcile();
  const inside = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/inside.md'));
  if (inside === undefined) throw new Error('sub/inside.md was not taken in');

  heldSaves.add('sub/inside.md');
  await appendAsAgent(host, 'sub/inside.md', 'Agent line.\n');
  expect(await documentContent(host, 'sub/inside.md')).toContain('Agent line.');
  rmSync(join(folder, 'sub'), { recursive: true });
  writeFileSync(join(folder, 'sub'), 'plain file\n');
  heldSaves.clear();
  const held = await files.reconcile();
  expect(held.projection.heldFolders?.map(({ relPath }) => relPath)).toEqual(['sub']);
  return { host, folder, files, inside };
}

test('a second agent edit to a page whose folder became a file waits with the first, and once the file goes the page is saved once with both', async () => {
  const { host, folder, files } = await bootWithEditWaitingWhereFolderBecameFile();

  await appendAsAgent(host, 'sub/inside.md', 'Second line.\n');
  await files.reconcile();
  expect(fileText(join(folder, 'sub'))).toBe('plain file\n');

  await rm(join(folder, 'sub'));
  await files.reconcile();

  const saved = fileText(join(folder, 'sub', 'inside.md'));
  expect(saved).toContain('Agent line.');
  expect(saved).toContain('Second line.');
  expect({
    saved,
    settled: await files.withFilesSettled(async () => 'ran'),
  }).toEqual({ saved: await documentContent(host, 'sub/inside.md'), settled: 'ran' });
});

test('a page whose folder became a file while an agent edit waits to save, deleted in the app, stays deleted, leaves the file alone, and is not written once the file goes', async () => {
  const { host, folder, files } = await bootWithEditWaitingWhereFolderBecameFile();

  expect(await deletePage(host, 'sub/inside.md')).toBe(200);
  for (let pass = 0; pass < 2; pass += 1) await files.reconcile();

  expect({
    page: host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/inside.md')),
    sub: fileText(join(folder, 'sub')),
  }).toEqual({ page: undefined, sub: 'plain file\n' });

  await rm(join(folder, 'sub'));
  for (let pass = 0; pass < 2; pass += 1) await files.reconcile();

  expect({
    page: host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/inside.md')),
    inside: fileText(join(folder, 'sub', 'inside.md')),
    settled: await files.withFilesSettled(async () => 'ran'),
  }).toEqual({ page: undefined, inside: 'absent', settled: 'ran' });
});

test('a page whose folder became a file while an agent edit waits to save, renamed in the app, lands at its new name with the edit and leaves the file alone', async () => {
  const { host, folder, files, inside } = await bootWithEditWaitingWhereFolderBecameFile();

  expect(await movePage(host, 'sub/inside.md', 'free.md')).toBe(200);
  for (let pass = 0; pass < 2; pass += 1) await files.reconcile();

  const landed = fileText(join(folder, 'free.md'));
  expect(landed).toContain('Agent line.');
  expect({
    landed,
    page: host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('free.md')),
    sub: fileText(join(folder, 'sub')),
  }).toEqual({
    landed: await documentContent(host, 'free.md'),
    page: inside,
    sub: 'plain file\n',
  });

  await rm(join(folder, 'sub'));
  await files.reconcile();

  expect({
    landed: fileText(join(folder, 'free.md')),
    files: filesIn(folder),
    sub: filesIn(join(folder, 'sub')),
    oldPage: host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/inside.md')),
    settled: await files.withFilesSettled(async () => 'ran'),
  }).toEqual({
    landed,
    files: ['free.md', 'sub'],
    sub: [],
    oldPage: undefined,
    settled: 'ran',
  });
});

test('a file put where a renamed folder stood, before the rename reached disk, holds both paths while other pages keep syncing both ways', async () => {
  let holdingRename = false;
  const rig = await bootFolderHostRig(
    {
      'sub/inside.md': '# Inside\n',
      'outside.md': '# Outside\n',
      'typed.md': '# Typed\n',
    },
    {
      holdPublication: (relPath) =>
        holdingRename && (relPath === 'sub2' || relPath.startsWith('sub2/')),
    },
  );
  onTestFinished(() => rig.close());
  await rig.host.opening;
  const { host, folder } = rig;
  const files = host.localBrain.files;
  await files.reconcile();
  const inside = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/inside.md'));
  if (inside === undefined) throw new Error('sub/inside.md was not taken in');

  holdingRename = true;
  const moved = await fileActions(host).move({ kind: 'folder', fromPath: 'sub', toPath: 'sub2' });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub2/inside.md'))).toBe(
    inside,
  );
  expect(await readFile(join(folder, 'sub', 'inside.md'), 'utf8')).toBe('# Inside\n');

  rmSync(join(folder, 'sub'), { recursive: true });
  writeFileSync(join(folder, 'sub'), 'plain file\n');
  holdingRename = false;
  await writeFile(join(folder, 'outside.md'), '# Outside, changed on disk\n');

  const held = await files.reconcile();
  const folderId = held.projection.heldFolders?.[0]?.folderId;
  expect(held.projection.heldFolders).toEqual([
    { folderId, relPath: 'sub', reason: 'folder-replaced' },
    { folderId, relPath: 'sub2', reason: 'folder-replaced' },
  ]);
  expect(await documentContent(host, 'outside.md')).toBe('# Outside, changed on disk\n');
  await expect(files.withFilesSettled(async () => 'ran')).rejects.toThrow(
    'replaced folders: sub, sub2',
  );

  const editor = await openEditor(host, 'typed.md');
  try {
    typeParagraph(editor, 'Typed in the app');
    await vi.waitFor(
      async () =>
        expect(await readFile(join(folder, 'typed.md'), 'utf8')).toContain('Typed in the app'),
      { timeout: 15_000 },
    );
  } finally {
    editor.destroy();
  }
  expect(readFileSync(join(folder, 'sub'), 'utf8')).toBe('plain file\n');
  expect(existsSync(join(folder, 'sub2'))).toBe(false);
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub2/inside.md'))).toBe(
    inside,
  );
});

const QUIET = '# Quiet\n';

interface WaitingPages {
  readonly inside: string;
  readonly quiet: string;
}

async function bootWithWaitingFolderRename(extraFiles: Readonly<Record<string, string>> = {}) {
  let holdingRename = false;
  const rig = await bootFolderHostRig(
    {
      'sub/inside.md': '# Inside\n',
      'sub/quiet.md': QUIET,
      'typed.md': '# Typed\n',
      ...extraFiles,
    },
    {
      holdPublication: (relPath) =>
        holdingRename && (relPath === 'sub2' || relPath.startsWith('sub2/')),
    },
  );
  onTestFinished(() => rig.close());
  await rig.host.opening;
  const { host, folder } = rig;
  const files = host.localBrain.files;
  await files.reconcile();
  const inside = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/inside.md'));
  if (inside === undefined) throw new Error('sub/inside.md was not taken in');
  const quiet = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/quiet.md'));
  if (quiet === undefined) throw new Error('sub/quiet.md was not taken in');

  holdingRename = true;
  const moved = await fileActions(host).move({ kind: 'folder', fromPath: 'sub', toPath: 'sub2' });
  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  await appendAsAgent(host, 'sub2/inside.md', 'Agent line.\n');
  expect(await documentContent(host, 'sub2/inside.md')).toContain('Agent line.');
  expect(await readFile(join(folder, 'sub', 'inside.md'), 'utf8')).toBe('# Inside\n');
  return {
    host,
    folder,
    files,
    pages: { inside, quiet },
    releaseRename: () => {
      holdingRename = false;
    },
  };
}

async function expectTypedEditOnDisk(host: LocalFolderHost, folder: string): Promise<void> {
  const editor = await openEditor(host, 'typed.md');
  try {
    typeParagraph(editor, 'Typed in the app');
    await vi.waitFor(
      async () =>
        expect(await readFile(join(folder, 'typed.md'), 'utf8')).toContain('Typed in the app'),
      { timeout: 15_000 },
    );
  } finally {
    editor.destroy();
  }
}

async function expectFolderAtNewPath(
  host: LocalFolderHost,
  folder: string,
  { inside, quiet }: WaitingPages,
): Promise<void> {
  const files = host.localBrain.files;
  await expectTypedEditOnDisk(host, folder);
  const landed = await files.reconcile();
  expect(landed.conflicts).toEqual([]);
  expect(landed.projection.conflicts).toEqual([]);
  expect(landed.projection.heldFolders).toBeUndefined();
  const saved = await readFile(join(folder, 'sub2', 'inside.md'), 'utf8');
  expect(saved).toContain('Agent line.');
  expect(saved).toBe(await documentContent(host, 'sub2/inside.md'));
  expect(existsSync(join(folder, 'sub'))).toBe(false);
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub2/inside.md'))).toBe(
    inside,
  );
  expect(
    host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/inside.md')),
  ).toBeUndefined();
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub2/quiet.md'))).toBe(
    quiet,
  );
  expect(await documentContent(host, 'sub2/quiet.md')).toBe(QUIET);
  expect(await readFile(join(folder, 'sub2', 'quiet.md'), 'utf8')).toBe(QUIET);
  expect(await files.withFilesSettled(async () => 'ran')).toBe('ran');
}

test('a renamed folder deleted on disk before the rename reached disk is published at its new path', async () => {
  const { host, folder, pages, releaseRename } = await bootWithWaitingFolderRename();

  rmSync(join(folder, 'sub'), { recursive: true });
  releaseRename();

  await expectFolderAtNewPath(host, folder, pages);
});

test('a renamed folder whose old directory is deleted and then replaced by an empty one at its new path, before the rename reached disk, is published there with no page deleted', async () => {
  const { host, folder, pages, releaseRename } = await bootWithWaitingFolderRename({
    'sub/other.md': '# Other\n',
  });
  const other = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub2/other.md'));
  if (other === undefined) throw new Error('sub/other.md was not taken in');

  rmSync(join(folder, 'sub'), { recursive: true });
  mkdirSync(join(folder, 'sub2'));
  releaseRename();

  await expectFolderAtNewPath(host, folder, pages);
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub2/other.md'))).toBe(
    other,
  );
  expect(await documentContent(host, 'sub2/other.md')).toBe('# Other\n');
  expect(readFileSync(join(folder, 'sub2', 'other.md'), 'utf8')).toBe('# Other\n');
});

async function projectedFolders(host: LocalFolderHost) {
  return (
    await host.localBrain.project.db.query<{ rel_path: string; birth: string | null }>(
      'SELECT rel_path, birth FROM local_projected_folders ORDER BY rel_path',
      [],
    )
  ).rows;
}

test('a renamed folder moved on disk to its new path before the rename reached disk is still that folder by its birth time, and its pages keep their documents there', async () => {
  const { host, folder, pages, releaseRename } = await bootWithWaitingFolderRename();
  const { birthtimeNs } = lstatSync(join(folder, 'sub'), { bigint: true });
  const birth = process.platform === 'linux' && birthtimeNs > 0n ? String(birthtimeNs) : null;
  expect(await projectedFolders(host)).toEqual([{ rel_path: 'sub', birth }]);

  renameSync(join(folder, 'sub'), join(folder, 'sub2'));
  releaseRename();

  await expectFolderAtNewPath(host, folder, pages);
  expect(await projectedFolders(host)).toEqual([{ rel_path: 'sub2', birth }]);
});

test('removing a file that took the old path of a renamed folder publishes the folder at its new path', async () => {
  const { host, folder, files, pages, releaseRename } = await bootWithWaitingFolderRename();

  rmSync(join(folder, 'sub'), { recursive: true });
  writeFileSync(join(folder, 'sub'), 'plain file\n');
  releaseRename();
  const held = await files.reconcile();
  expect(held.projection.heldFolders?.map(({ relPath, reason }) => ({ relPath, reason }))).toEqual([
    { relPath: 'sub', reason: 'folder-replaced' },
    { relPath: 'sub2', reason: 'folder-replaced' },
  ]);

  await rm(join(folder, 'sub'));
  await expectFolderAtNewPath(host, folder, pages);
});

test('a renamed folder whose old directory is gone is published into a directory already at its new path, beside the page there', async () => {
  const { host, folder, pages, releaseRename } = await bootWithWaitingFolderRename();

  mkdirSync(join(folder, 'sub2'));
  writeFileSync(join(folder, 'sub2', 'other.md'), '# Other\n');
  rmSync(join(folder, 'sub'), { recursive: true });
  releaseRename();

  await expectFolderAtNewPath(host, folder, pages);
  expect(readFileSync(join(folder, 'sub2', 'other.md'), 'utf8')).toBe('# Other\n');
  expect(await documentContent(host, 'sub2/other.md')).toBe('# Other\n');
});

test('a file with its own text at the new path of a renamed page holds that page until the file is removed, and the folder then lands there', async () => {
  const { host, folder, files, pages, releaseRename } = await bootWithWaitingFolderRename();

  mkdirSync(join(folder, 'sub2'));
  writeFileSync(join(folder, 'sub2', 'inside.md'), 'Outside text\n');
  rmSync(join(folder, 'sub'), { recursive: true });
  releaseRename();
  const held = await files.reconcile();
  expect(held.namespaceChanges).toEqual([]);
  expect(held.projection.conflicts).toEqual([pages.inside]);
  expect(await openConflicts(host)).toEqual(['external-edit']);
  await expect(files.withFilesSettled(async () => 'ran')).rejects.toThrow(
    'conflicting docs: sub2/inside.md',
  );
  expect(await answerAsAgent(host, 'sub2/inside.md', 'Held line.\n')).toEqual({
    outcome: 'refused',
    saved: false,
    nextStep: 'none',
    detail:
      "sub2/inside.md is a file OpenKnowledge did not write, at the path the page is being renamed to, and it comes in as a page of its own if renamed; renaming or removing that file, or making it hold exactly the page's text, releases the page. The edit is kept in the document. OpenKnowledge saves it to the file only once that is done. Tell the user which file it is. Do not repeat this write.",
  });
  expect(readFileSync(join(folder, 'sub2', 'inside.md'), 'utf8')).toBe('Outside text\n');

  await rm(join(folder, 'sub2', 'inside.md'));
  await expectFolderAtNewPath(host, folder, pages);
});

const ATTACHMENT = 'attachment bytes\n';

async function servedAttachment(host: LocalFolderHost, path: string) {
  const response = await fetch(
    `${host.url}/v1/brains/local/assets/download?path=${encodeURIComponent(path)}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  return { status: response.status, body: await response.text() };
}

function catalogFolders(host: LocalFolderHost) {
  return host.localBrain.storage.docRegistry
    .folderGraph()
    .map(({ path, assets }) => ({
      path,
      assets: (assets ?? []).map(({ path: assetPath, assetId }) => ({ path: assetPath, assetId })),
    }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

async function bootWithWaitingAttachmentFolderRename() {
  const waiting = await bootWithWaitingFolderRename({ 'sub/logo.png': ATTACHMENT });
  const registry = waiting.host.localBrain.storage.docRegistry;
  const assetId = registry.resolveAssetPath('sub2/logo.png')?.assetId;
  if (assetId === undefined) throw new Error('sub/logo.png did not move with its folder');
  const pass = await waiting.files.reconcile();
  expect(pass.projection.heldFolders).toBeUndefined();
  expect(catalogFolders(waiting.host)).toEqual([
    { path: '', assets: [] },
    { path: 'sub2', assets: [{ path: 'sub2/logo.png', assetId }] },
  ]);
  return { ...waiting, assetId };
}

test('a folder with an attachment, moved while the move waits to reach disk, keeps no folder at its old path and lands with the attachment', async () => {
  const { host, folder, pages, assetId, releaseRename } =
    await bootWithWaitingAttachmentFolderRename();
  expect(readFileSync(join(folder, 'sub', 'logo.png'), 'utf8')).toBe(ATTACHMENT);

  releaseRename();

  await expectFolderAtNewPath(host, folder, pages);
  expect(readFileSync(join(folder, 'sub2', 'logo.png'), 'utf8')).toBe(ATTACHMENT);
  expect(await servedAttachment(host, 'sub2/logo.png')).toEqual({ status: 200, body: ATTACHMENT });
  expect((await servedAttachment(host, 'sub/logo.png')).status).toBe(404);
  expect(catalogFolders(host)).toEqual([
    { path: '', assets: [] },
    { path: 'sub2', assets: [{ path: 'sub2/logo.png', assetId }] },
  ]);
});

test('a folder with an attachment, deleted on disk while its move waits to reach disk, lands at its new path with its pages and drops the attachment deleted with it', async () => {
  const { host, folder, pages, releaseRename } = await bootWithWaitingAttachmentFolderRename();

  rmSync(join(folder, 'sub'), { recursive: true });
  releaseRename();

  await expectFolderAtNewPath(host, folder, pages);
  expect(existsSync(join(folder, 'sub2', 'logo.png'))).toBe(false);
  expect((await servedAttachment(host, 'sub2/logo.png')).status).toBe(404);
  expect((await servedAttachment(host, 'sub/logo.png')).status).toBe(404);
  expect(catalogFolders(host)).toEqual([
    { path: '', assets: [] },
    { path: 'sub2', assets: [] },
  ]);
});
