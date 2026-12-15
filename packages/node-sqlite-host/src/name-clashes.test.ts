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

function idOf(host: LocalFolderHost, name: string): string | undefined {
  return host.localBrain.storage.docRegistry.idForName(name);
}

async function writeThroughApp(host: LocalFolderHost, docName: string, markdown: string) {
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
    docName,
    body: { docName, markdown, position: 'replace' },
    agent,
    actor: 'name-clash-test',
    summary: { kind: 'value', value: 'Edit a held page' },
    attribution: { actor: 'name-clash-test', session: 'name-clash-test', summary: 'Edit' },
  });
}

test('names that differ only by letter case and hard-linked pages are held on a fresh boot while every other page loads, and each is taken in once resolved', async () => {
  const { root, folder } = await sandbox(['Notes.md', 'notes.mdx', 'linked.md', 'kept/page.md']);
  await link(join(folder, 'linked.md'), join(folder, 'linked-too.md'));
  const host = await boot(root, folder);

  const pass = await host.localBrain.files.reconcile();
  expect(pass.heldNames).toEqual([
    { relPath: 'Notes.md', hazard: 'name-clash', kind: 'document', clashesWith: 'notes.mdx' },
    { relPath: 'linked-too.md', hazard: 'hard-link', kind: 'document' },
    { relPath: 'linked.md', hazard: 'hard-link', kind: 'document' },
    { relPath: 'notes.mdx', hazard: 'name-clash', kind: 'document', clashesWith: 'Notes.md' },
  ]);
  for (const name of ['Notes', 'notes', 'linked', 'linked-too'])
    expect(idOf(host, name), name).toBeUndefined();
  expect(idOf(host, 'welcome')).toBeDefined();
  expect(idOf(host, 'kept/page')).toBeDefined();
  await expect(host.localBrain.files.withFilesSettled(async () => 'ran')).rejects.toThrow(
    "names that differ from another's only by letter case or Unicode form, held until one is renamed: Notes.md (clashes with notes.mdx), notes.mdx (clashes with Notes.md); files with more than one hard link, held until the extra links are removed: linked-too.md, linked.md",
  );

  await rename(join(folder, 'notes.mdx'), join(folder, 'other.mdx'));
  await rm(join(folder, 'linked-too.md'));
  const released = await host.localBrain.files.reconcile();
  expect(released.heldNames).toBeUndefined();
  for (const name of ['Notes', 'other', 'linked']) expect(idOf(host, name), name).toBeDefined();
  expect(await host.localBrain.files.withFilesSettled(async () => 'ran')).toBe('ran');
});

test.skipIf(!caseSensitive)(
  'folders whose names differ only by letter case are both held on a fresh boot, and a new one beside a stored folder is held naming it',
  async () => {
    const { root, folder } = await sandbox(['Docs/a.md', 'docs/b.md', 'Kept/c.md']);
    const host = await boot(root, folder);

    expect((await host.localBrain.files.reconcile()).heldNames).toEqual([
      { relPath: 'Docs', hazard: 'name-clash', kind: 'folder', clashesWith: 'docs' },
      { relPath: 'docs', hazard: 'name-clash', kind: 'folder', clashesWith: 'Docs' },
    ]);
    expect(idOf(host, 'Kept/c')).toBeDefined();

    await rename(join(folder, 'docs'), join(folder, 'more-docs'));
    expect((await host.localBrain.files.reconcile()).heldNames).toBeUndefined();
    const stored = idOf(host, 'Docs/a');
    expect(stored).toBeDefined();

    await place(folder, 'kept/d.md');
    const pass = await host.localBrain.files.reconcile();
    expect(pass.heldNames).toEqual([
      { relPath: 'kept', hazard: 'name-clash', kind: 'folder', clashesWith: 'Kept' },
    ]);
    expect(idOf(host, 'Docs/a')).toBe(stored);
    expect(idOf(host, 'Kept/c')).toBeDefined();
    expect(idOf(host, 'kept/d')).toBeUndefined();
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
    expect(idOf(host, `\u65e5\u672c/${NFC}`)).toBeDefined();
    expect(idOf(host, '\u65e5\u672c/cafe')).toBeDefined();
  },
);

test('a page created or renamed beside a stored page whose name differs only by case is held naming the stored page, which keeps loading', async () => {
  const { root, folder } = await sandbox(['Notes.md', 'other.md']);
  const host = await boot(root, folder);
  await host.localBrain.files.reconcile();
  const notes = idOf(host, 'Notes');
  const other = idOf(host, 'other');
  expect(notes).toBeDefined();
  expect(other).toBeDefined();

  await place(folder, 'notes.mdx');
  await writeFile(join(folder, 'Notes.md'), '# Notes, edited on disk\n');
  const created = await host.localBrain.files.reconcile();
  expect(created.heldNames).toEqual([
    { relPath: 'notes.mdx', hazard: 'name-clash', kind: 'document', clashesWith: 'Notes.md' },
  ]);
  expect(idOf(host, 'Notes')).toBe(notes);
  const head = await host.localBrain.storage.collaborationPersistence.readStoredHead('Notes');
  expect(head.ok && head.content).toContain('edited on disk');

  await rm(join(folder, 'notes.mdx'));
  await rename(join(folder, 'other.md'), join(folder, 'notes.mdx'));
  const renamed = await host.localBrain.files.reconcile();
  expect(renamed.heldNames).toEqual([
    { relPath: 'notes.mdx', hazard: 'name-clash', kind: 'document', clashesWith: 'Notes.md' },
  ]);
  expect(idOf(host, 'other')).toBe(other);
  await expect(host.localBrain.files.flushDocuments([other ?? ''])).rejects.toThrow(
    'is held because the name notes.mdx differs from Notes.md only by letter case or Unicode form; renaming one of them releases the page',
  );

  await rename(join(folder, 'notes.mdx'), join(folder, 'renamed.mdx'));
  const released = await host.localBrain.files.reconcile();
  expect(released.heldNames).toBeUndefined();
  expect(idOf(host, 'renamed')).toBe(other);
  expect(idOf(host, 'Notes')).toBe(notes);
});

test('a stored page given a second hard link while the host runs keeps its id and its app edits, which reach disk once the extra link is removed', async () => {
  const { root, folder } = await sandbox(['note.md', 'other.md']);
  const host = await boot(root, folder);
  await host.localBrain.files.reconcile();
  const note = idOf(host, 'note');
  const other = idOf(host, 'other');

  await link(join(folder, 'note.md'), join(folder, 'note-copy.md'));
  await writeThroughApp(host, 'note', '# Edited in the app\n');
  const held = await host.localBrain.files.reconcile();
  expect(held.heldNames).toEqual([
    { relPath: 'note-copy.md', hazard: 'hard-link', kind: 'document' },
    { relPath: 'note.md', hazard: 'hard-link', kind: 'document' },
  ]);
  expect(idOf(host, 'note')).toBe(note);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# note.md\n');
  await expect(host.localBrain.files.withFilesSettled(async () => 'ran')).rejects.toThrow(
    'files with more than one hard link, held until the extra links are removed: note-copy.md, note.md',
  );

  await rm(join(folder, 'note-copy.md'));
  await host.localBrain.files.reconcile();
  const released = await host.localBrain.files.reconcile();
  expect(released.heldNames).toBeUndefined();
  expect(idOf(host, 'note')).toBe(note);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# Edited in the app\n');

  await link(join(folder, 'other.md'), join(folder, 'other-copy.md'));
  await host.localBrain.files.reconcile();
  await rm(join(folder, 'other.md'));
  await host.localBrain.files.reconcile();
  expect(idOf(host, 'other-copy')).toBe(other);
  expect(idOf(host, 'other')).toBeUndefined();
});

async function createThroughApp(host: LocalFolderHost, path: string) {
  const created = await fetch(`${host.url}/api/create-page`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ path }),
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
      body: expect.objectContaining({ reason: 'case-clash', clashesWith: 'STRASSE.md' }),
    },
    {
      status: 409,
      body: expect.objectContaining({ reason: 'case-clash', clashesWith: 'STRASSE' }),
    },
  ]);
  expect(idOf(host, 'straße')).toBeUndefined();
  expect(idOf(host, 'straße/page')).toBeUndefined();
  expect((await host.localBrain.files.reconcile()).heldNames).toBeUndefined();
  expect(await readdir(folder)).not.toContain('straße.md');
  expect(await readdir(folder)).not.toContain('straße');
});

test('a page and a folder stored as straße beside STRASSE before the store refused that name are held naming it, and the rest of the folder keeps publishing', async () => {
  const { root, folder } = await sandbox(['STRASSE.md', 'STRASSE/inside.md', 'x.md', 'x/page.md']);
  const first = await boot(root, folder);
  await first.localBrain.files.reconcile();
  const host = await rebootWithNamesStoredBeforeTheRefusal(first, root, folder, { x: 'straße' });

  await writeThroughApp(host, 'welcome', '# Welcome, edited in the app\n');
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
  const published = idOf(host, 'straße');

  expect(await createThroughApp(host, 'STRASSE.md')).toEqual({
    status: 409,
    body: expect.objectContaining({ reason: 'case-clash', clashesWith: 'straße.md' }),
  });
  await writeFile(join(folder, 'straße.md'), '# Edited on disk\n');
  expect((await host.localBrain.files.reconcile()).heldNames).toBeUndefined();
  expect(idOf(host, 'STRASSE')).toBeUndefined();
  expect(idOf(host, 'straße')).toBe(published);
  const head = await host.localBrain.storage.collaborationPersistence.readStoredHead('straße');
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
  const published = idOf(first, 'straße');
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
  expect(idOf(host, 'straße')).toBe(published);
  const head = await host.localBrain.storage.collaborationPersistence.readStoredHead('straße');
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

  expect(await duplicateThroughApp(host, 'file', 'Straße')).toMatchObject({
    status: 201,
    body: { document: { path: 'Straße copy 2.md' } },
  });
  expect(await duplicateThroughApp(host, 'folder', 'Gaße')).toMatchObject({
    status: 201,
    body: { folder: { path: 'Gaße copy 2' } },
  });
  expect(idOf(host, 'Straße copy 2')).toBeDefined();
  expect(idOf(host, 'Gaße copy 2/page')).toBeDefined();
  expect(idOf(host, 'strasse copy')).toBeDefined();
  expect(idOf(host, 'gasse copy/page')).toBeDefined();
  expect(idOf(host, 'Straße copy')).toBeUndefined();
  expect(idOf(host, 'Gaße copy/page')).toBeUndefined();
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
  expect(idOf(host, 'box copy/strasse')).toBeUndefined();
  expect(idOf(host, 'box copy/Straße')).toBeUndefined();
});
