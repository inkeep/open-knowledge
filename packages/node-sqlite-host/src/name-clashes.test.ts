import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import { keepsBothSpellings } from '../../../test-support/capabilities.test-helper.ts';
import { opened } from './first-open-window.test-helper.ts';
import { fileActions } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const hosts: LocalFolderHost[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const NFC = 'Caf\u00e9';
const NFD = 'Cafe\u0301';

const caseSensitive = keepsBothSpellings('a', 'A');
const unicodeDistinct = keepsBothSpellings(NFC, NFD);

async function sandbox(files: readonly string[]): Promise<{ root: string; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-name-clashes-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  for (const relPath of files) await place(folder, relPath);
  return { root, folder };
}

async function place(folder: string, relPath: string): Promise<void> {
  await mkdir(dirname(join(folder, relPath)), { recursive: true });
  await writeFile(join(folder, relPath), `# ${relPath}\n`);
}

async function boot(root: string, folder: string): Promise<LocalFolderHost> {
  const okCli = join(root, 'ok-cli.mjs');
  await writeFile(okCli, '');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    localOpCliArgs: [process.execPath, okCli],
    verifyNameClashes: true,
  });
  hosts.push(host);
  return opened(host);
}

function idOf(host: LocalFolderHost, name: DocumentPath): string | undefined {
  return host.localBrain.storage.docRegistry.idForPath(name);
}

async function writeThroughApp(host: LocalFolderHost, path: string, markdown: string) {
  const agent = {
    rawAgentId: undefined,
    suppliedWriterId: undefined,
    displayName: 'Name clash test',
    clientName: undefined,
    clientVersion: undefined,
    label: undefined,
    colorSeed: undefined,
  };
  await host.runtime.application.editDocument({
    kind: 'agent-write-md',
    documentPath: path,
    body: { documentPath: path, markdown, position: 'replace' },
    agent,
    actor: 'name-clash-test',
    summary: { kind: 'value', value: 'Edit a held page' },
    attribution: { actor: 'name-clash-test', session: 'name-clash-test', summary: 'Edit' },
  });
}

test.skipIf(!caseSensitive)(
  'names that differ only by letter case and hard-linked pages are held on a fresh boot while every other page loads, and each is taken in once resolved',
  async () => {
    const { root, folder } = await sandbox(['Notes.md', 'notes.md', 'linked.md', 'kept/page.md']);
    await link(join(folder, 'linked.md'), join(folder, 'linked-too.md'));
    const host = await boot(root, folder);

    const pass = await host.localBrain.files.reconcile();
    expect(pass.heldNames).toEqual([
      { relPath: 'Notes.md', hazard: 'name-clash', kind: 'document', clashesWith: 'notes.md' },
      { relPath: 'linked-too.md', hazard: 'hard-link', kind: 'document' },
      { relPath: 'linked.md', hazard: 'hard-link', kind: 'document' },
      { relPath: 'notes.md', hazard: 'name-clash', kind: 'document', clashesWith: 'Notes.md' },
    ]);
    for (const path of ['Notes.md', 'notes.md', 'linked.md', 'linked-too.md'])
      expect(idOf(host, storedDocumentPath(path)), path).toBeUndefined();
    expect(idOf(host, storedDocumentPath('welcome.md'))).toBeDefined();
    expect(idOf(host, storedDocumentPath('kept/page.md'))).toBeDefined();
    await expect(host.localBrain.files.withFilesSettled(async () => 'ran')).rejects.toThrow(
      "names that differ from another's only by letter case or Unicode form, held until one is renamed: Notes.md (clashes with notes.md), notes.md (clashes with Notes.md); files with more than one hard link, held until the extra links are removed: linked-too.md, linked.md",
    );

    await rename(join(folder, 'notes.md'), join(folder, 'other.md'));
    await rm(join(folder, 'linked-too.md'));
    const released = await host.localBrain.files.reconcile();
    expect(released.heldNames).toBeUndefined();
    for (const path of ['Notes.md', 'other.md', 'linked.md'])
      expect(idOf(host, storedDocumentPath(path)), path).toBeDefined();
    expect(await host.localBrain.files.withFilesSettled(async () => 'ran')).toBe('ran');
  },
);

test.skipIf(!caseSensitive)(
  'folders whose names differ only by letter case are both held on a fresh boot, and a new one beside a stored folder is held naming it',
  async () => {
    const { root, folder } = await sandbox(['Docs/a.md', 'docs/b.md', 'Kept/c.md']);
    const host = await boot(root, folder);

    expect((await host.localBrain.files.reconcile()).heldNames).toEqual([
      { relPath: 'Docs', hazard: 'name-clash', kind: 'folder', clashesWith: 'docs' },
      { relPath: 'docs', hazard: 'name-clash', kind: 'folder', clashesWith: 'Docs' },
    ]);
    expect(idOf(host, storedDocumentPath('Kept/c.md'))).toBeDefined();

    await rename(join(folder, 'docs'), join(folder, 'more-docs'));
    expect((await host.localBrain.files.reconcile()).heldNames).toBeUndefined();
    const stored = idOf(host, storedDocumentPath('Docs/a.md'));
    expect(stored).toBeDefined();

    await place(folder, 'kept/d.md');
    const pass = await host.localBrain.files.reconcile();
    expect(pass.heldNames).toEqual([
      { relPath: 'kept', hazard: 'name-clash', kind: 'folder', clashesWith: 'Kept' },
    ]);
    expect(idOf(host, storedDocumentPath('Docs/a.md'))).toBe(stored);
    expect(idOf(host, storedDocumentPath('Kept/c.md'))).toBeDefined();
    expect(idOf(host, storedDocumentPath('kept/d.md'))).toBeUndefined();
  },
);

test.skipIf(!unicodeDistinct)(
  'pages whose names differ only by Unicode form are both held, and the refusal spells each name so the two can be told apart',
  async () => {
    const { root, folder } = await sandbox([`\u65e5\u672c/${NFC}.md`, `\u65e5\u672c/${NFD}.md`]);
    const host = await boot(root, folder);

    expect((await host.localBrain.files.reconcile()).heldNames).toEqual([
      {
        relPath: `\u65e5\u672c/${NFD}.md`,
        hazard: 'name-clash',
        kind: 'document',
        clashesWith: `\u65e5\u672c/${NFC}.md`,
      },
      {
        relPath: `\u65e5\u672c/${NFC}.md`,
        hazard: 'name-clash',
        kind: 'document',
        clashesWith: `\u65e5\u672c/${NFD}.md`,
      },
    ]);
    await expect(host.localBrain.files.withFilesSettled(async () => 'ran')).rejects.toThrow(
      '\u65e5\u672c/Cafe\\u0301.md (clashes with \u65e5\u672c/Caf\\u00e9.md), \u65e5\u672c/Caf\\u00e9.md (clashes with \u65e5\u672c/Cafe\\u0301.md)',
    );

    await rename(
      join(folder, '\u65e5\u672c', `${NFD}.md`),
      join(folder, '\u65e5\u672c', 'cafe.md'),
    );
    expect((await host.localBrain.files.reconcile()).heldNames).toBeUndefined();
    expect(idOf(host, storedDocumentPath(`\u65e5\u672c/${NFC}.md`))).toBeDefined();
    expect(idOf(host, storedDocumentPath('\u65e5\u672c/cafe.md'))).toBeDefined();
  },
);

test.skipIf(!caseSensitive)(
  'a page created or renamed beside a stored page whose name differs only by case is held naming the stored page, which keeps loading',
  async () => {
    const { root, folder } = await sandbox(['Notes.md', 'other.md']);
    const host = await boot(root, folder);
    await host.localBrain.files.reconcile();
    const notes = idOf(host, storedDocumentPath('Notes.md'));
    const other = idOf(host, storedDocumentPath('other.md'));
    expect(notes).toBeDefined();
    expect(other).toBeDefined();

    await place(folder, 'notes.md');
    await writeFile(join(folder, 'Notes.md'), '# Notes, edited on disk\n');
    const created = await host.localBrain.files.reconcile();
    expect(created.heldNames).toEqual([
      { relPath: 'notes.md', hazard: 'name-clash', kind: 'document', clashesWith: 'Notes.md' },
    ]);
    expect(idOf(host, storedDocumentPath('Notes.md'))).toBe(notes);
    const head = await host.localBrain.storage.collaborationPersistence.readStoredHead(
      storedDocumentPath('Notes.md'),
    );
    expect(head.ok && head.content).toContain('edited on disk');

    await rm(join(folder, 'notes.md'));
    await rename(join(folder, 'other.md'), join(folder, 'notes.md'));
    const renamed = await host.localBrain.files.reconcile();
    expect(renamed.heldNames).toEqual([
      { relPath: 'notes.md', hazard: 'name-clash', kind: 'document', clashesWith: 'Notes.md' },
    ]);
    expect(idOf(host, storedDocumentPath('other.md'))).toBe(other);
    await expect(host.localBrain.files.flushDocuments([other ?? ''])).rejects.toThrow(
      'is held because the name notes.md differs from Notes.md only by letter case or Unicode form; renaming one of them releases the page',
    );

    await rename(join(folder, 'notes.md'), join(folder, 'renamed.md'));
    const released = await host.localBrain.files.reconcile();
    expect(released.heldNames).toBeUndefined();
    expect(idOf(host, storedDocumentPath('renamed.md'))).toBe(other);
    expect(idOf(host, storedDocumentPath('Notes.md'))).toBe(notes);
  },
);

test('a stored page given a second hard link while the host runs keeps its id and its app edits, which reach disk once the extra link is removed', async () => {
  const { root, folder } = await sandbox(['note.md', 'other.md']);
  const host = await boot(root, folder);
  await host.localBrain.files.reconcile();
  const note = idOf(host, storedDocumentPath('note.md'));
  const other = idOf(host, storedDocumentPath('other.md'));

  await link(join(folder, 'note.md'), join(folder, 'note-copy.md'));
  await writeThroughApp(host, 'note.md', '# Edited in the app\n');
  const held = await host.localBrain.files.reconcile();
  expect(held.heldNames).toEqual([
    { relPath: 'note-copy.md', hazard: 'hard-link', kind: 'document' },
    { relPath: 'note.md', hazard: 'hard-link', kind: 'document' },
  ]);
  expect(idOf(host, storedDocumentPath('note.md'))).toBe(note);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# note.md\n');
  await expect(host.localBrain.files.withFilesSettled(async () => 'ran')).rejects.toThrow(
    'files with more than one hard link, held until the extra links are removed: note-copy.md, note.md',
  );

  await rm(join(folder, 'note-copy.md'));
  await host.localBrain.files.reconcile();
  const released = await host.localBrain.files.reconcile();
  expect(released.heldNames).toBeUndefined();
  expect(idOf(host, storedDocumentPath('note.md'))).toBe(note);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# Edited in the app\n');

  await link(join(folder, 'other.md'), join(folder, 'other-copy.md'));
  await host.localBrain.files.reconcile();
  await rm(join(folder, 'other.md'));
  await host.localBrain.files.reconcile();
  expect(idOf(host, storedDocumentPath('other-copy.md'))).toBe(other);
  expect(idOf(host, storedDocumentPath('other.md'))).toBeUndefined();
});

async function createThroughApp(host: LocalFolderHost, path: string) {
  const created = await fetch(`${host.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path, content: '' }),
  });
  return { status: created.status, body: await created.json() };
}

function duplicateThroughApp(host: LocalFolderHost, kind: 'file' | 'folder', path: string) {
  return fileActions(host).duplicate({ kind, path });
}

async function rebootWithNamesStoredBeforeTheRefusal(
  host: LocalFolderHost,
  root: string,
  folder: string,
  names: Readonly<Record<string, string>>,
): Promise<LocalFolderHost> {
  const db = host.localBrain.project.db;
  for (const [from, to] of Object.entries(names))
    for (const [table, suffix] of [
      ['docs', '.md'],
      ['folders', ''],
    ])
      await db.query(
        `UPDATE ${table} SET name = ? WHERE name = ? AND parent_folder_id IS NULL AND deleted_at IS NULL`,
        [`${to}${suffix}`, `${from}${suffix}`],
      );
  await host.close();
  hosts.splice(hosts.indexOf(host), 1);
  return boot(root, folder);
}

test('a page or folder created in the app whose name folds onto one already on disk is refused naming it, and nothing is written', async () => {
  const { root, folder } = await sandbox(['STRASSE.md', 'STRASSE/inside.md']);
  const host = await boot(root, folder);
  await host.localBrain.files.reconcile();

  const answers = [];
  for (const path of ['straße.md', 'straße/page.md'])
    answers.push(await createThroughApp(host, path));

  expect(answers).toEqual([
    {
      status: 409,
      body: expect.objectContaining({
        code: 'NAME_COLLISION',
        data: { clashesWith: 'STRASSE.md' },
      }),
    },
    {
      status: 409,
      body: expect.objectContaining({ code: 'NAME_COLLISION', data: { clashesWith: 'STRASSE' } }),
    },
  ]);
  expect(idOf(host, storedDocumentPath('straße.md'))).toBeUndefined();
  expect(idOf(host, storedDocumentPath('straße/page.md'))).toBeUndefined();
  expect((await host.localBrain.files.reconcile()).heldNames).toBeUndefined();
  expect(await readdir(folder)).not.toContain('straße.md');
  expect(await readdir(folder)).not.toContain('straße');
});

test('a page and a folder stored as straße beside STRASSE before the store refused that name are held naming it, and the rest of the folder keeps publishing', async () => {
  const { root, folder } = await sandbox(['STRASSE.md', 'STRASSE/inside.md', 'x.md', 'x/page.md']);
  const first = await boot(root, folder);
  await first.localBrain.files.reconcile();
  const host = await rebootWithNamesStoredBeforeTheRefusal(first, root, folder, { x: 'straße' });

  await writeThroughApp(host, 'welcome.md', '# Welcome, edited in the app\n');
  const pass = await host.localBrain.files.reconcile();
  expect(pass.heldNames).toEqual([
    { relPath: 'straße', hazard: 'name-clash', kind: 'folder', clashesWith: 'STRASSE' },
    { relPath: 'straße.md', hazard: 'name-clash', kind: 'document', clashesWith: 'STRASSE.md' },
    { relPath: 'straße/page.md', hazard: 'name-clash', kind: 'document', clashesWith: 'STRASSE' },
  ]);
  expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe('# Welcome, edited in the app\n');
  expect(await readdir(folder)).not.toContain('straße.md');
  expect(await readdir(folder)).not.toContain('straße');
});

test('a page created in the app whose name folds onto a published page is refused naming it, even when its name sorts first, and the published page keeps its id and an edit on disk', async () => {
  const { root, folder } = await sandbox(['straße.md']);
  const host = await boot(root, folder);
  await host.localBrain.files.reconcile();
  const published = idOf(host, storedDocumentPath('straße.md'));

  expect(await createThroughApp(host, 'STRASSE.md')).toEqual({
    status: 409,
    body: expect.objectContaining({ code: 'NAME_COLLISION', data: { clashesWith: 'straße.md' } }),
  });
  await writeFile(join(folder, 'straße.md'), '# Edited on disk\n');
  expect((await host.localBrain.files.reconcile()).heldNames).toBeUndefined();
  expect(idOf(host, storedDocumentPath('STRASSE.md'))).toBeUndefined();
  expect(idOf(host, storedDocumentPath('straße.md'))).toBe(published);
  const head = await host.localBrain.storage.collaborationPersistence.readStoredHead(
    storedDocumentPath('straße.md'),
  );
  expect(head.ok && head.content).toContain('Edited on disk');
  expect((await readdir(folder)).filter((name) => name.endsWith('.md')).sort()).toEqual([
    'straße.md',
    'welcome.md',
  ]);
});

test('a page stored as STRASSE beside a published straße before the store refused that name is held naming it, even when its name sorts first, and the published page keeps its id and an edit on disk', async () => {
  const { root, folder } = await sandbox(['straße.md', 'x.md']);
  const first = await boot(root, folder);
  await first.localBrain.files.reconcile();
  const published = idOf(first, storedDocumentPath('straße.md'));
  const host = await rebootWithNamesStoredBeforeTheRefusal(first, root, folder, { x: 'STRASSE' });

  await writeFile(join(folder, 'straße.md'), '# Edited on disk\n');
  const pass = await host.localBrain.files.reconcile();
  expect(pass.heldNames).toEqual([
    {
      relPath: 'STRASSE.md',
      hazard: 'name-clash',
      kind: 'document',
      clashesWith: 'straße.md',
    },
  ]);
  expect(idOf(host, storedDocumentPath('straße.md'))).toBe(published);
  const head = await host.localBrain.storage.collaborationPersistence.readStoredHead(
    storedDocumentPath('straße.md'),
  );
  expect(head.ok && head.content).toContain('Edited on disk');
  expect(await readdir(folder)).not.toContain('STRASSE.md');
});

test('a page or a folder duplicated beside a copy whose name folds onto its own copy name takes the next number, and every copy stays', async () => {
  const { root, folder } = await sandbox([
    'Straße.md',
    'strasse copy.md',
    'Gaße/page.md',
    'gasse copy/page.md',
  ]);
  const host = await boot(root, folder);
  await host.localBrain.files.reconcile();

  expect(await duplicateThroughApp(host, 'file', 'Straße.md')).toMatchObject({
    status: 201,
    body: { path: 'Straße copy 2.md' },
  });
  expect(await duplicateThroughApp(host, 'folder', 'Gaße')).toMatchObject({
    status: 201,
    body: { folder: { path: 'Gaße copy 2' } },
  });
  expect(idOf(host, storedDocumentPath('Straße copy 2.md'))).toBeDefined();
  expect(idOf(host, storedDocumentPath('Gaße copy 2/page.md'))).toBeDefined();
  expect(idOf(host, storedDocumentPath('strasse copy.md'))).toBeDefined();
  expect(idOf(host, storedDocumentPath('gasse copy/page.md'))).toBeDefined();
  expect(idOf(host, storedDocumentPath('Straße copy.md'))).toBeUndefined();
  expect(idOf(host, storedDocumentPath('Gaße copy/page.md'))).toBeUndefined();
});

test('a folder holding a pair stored before the store refused such names is refused as a case clash when duplicated, not reported missing, and nothing is copied', async () => {
  const { root, folder } = await sandbox(['box/strasse.md', 'box/x.md']);
  const first = await boot(root, folder);
  await first.localBrain.files.reconcile();
  await first.localBrain.project.db.query(
    `UPDATE docs SET name = ? WHERE name = ? AND deleted_at IS NULL AND parent_folder_id =
       (SELECT folder_id FROM folders WHERE name = ? AND parent_folder_id IS NULL AND deleted_at IS NULL)`,
    ['Straße.md', 'x.md', 'box'],
  );
  await first.close();
  hosts.splice(hosts.indexOf(first), 1);
  const host = await boot(root, folder);

  const answer = await duplicateThroughApp(host, 'folder', 'box');
  const pair = ['box copy/strasse.md', 'box copy/Straße.md'];
  expect(answer).toMatchObject({
    status: 409,
    body: { code: 'NAME_COLLISION', data: { clashesWith: 'box copy/Straße.md' } },
  });
  expect(pair).toContain(answer.body.data.clashesWith);
  for (const name of pair) expect(answer.body.message).toContain(`'${name}'`);
  expect(idOf(host, storedDocumentPath('box copy/strasse.md'))).toBeUndefined();
  expect(idOf(host, storedDocumentPath('box copy/Straße.md'))).toBeUndefined();
});
