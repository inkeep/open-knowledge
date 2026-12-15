import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import {
  deletePage,
  makeFolderHostSandbox,
  movePage,
  unsettledObligations,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const SAVED = '# Doc\n\nShared paragraph.\n\nTail.\n';
const EDITED_OUTSIDE = '# Doc\n\nShared paragraph, edited outside.\n\nTail.\n';

async function writeDocument(
  host: LocalFolderHost,
  content: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, 'doc.md', {
    content,
    mode: 'append',
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

async function openConflicts(host: LocalFolderHost): Promise<string[]> {
  const { rows } = await host.localBrain.project.db.query<{ reason: string }>(
    'SELECT reason FROM conflict_record WHERE resolved_at IS NULL',
    [],
  );
  return rows.map(({ reason }) => reason);
}

function editInApp(host: LocalFolderHost, addition: string): Promise<void> {
  const document = new Y.Doc();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('doc did not sync')), 10_000);
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name: 'doc',
      document,
      onSynced: () => {
        clearTimeout(timer);
        const source = document.getText('source');
        source.insert(source.length, addition);
        resolve();
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(`doc was refused: ${reason}`));
      },
    });
    onTestFinished(() => {
      provider.destroy();
      document.destroy();
    });
  });
}

async function pageHeldByAnOutsideEdit() {
  const sandbox = await makeFolderHostSandbox({ 'doc.md': SAVED }, 'ok-undone-outside-edit-');
  onTestFinished(() => sandbox.close());
  const heldPublication = new Set(['doc.md']);
  const heldIntake = new Set(['doc.md']);
  const host = await sandbox.start({
    holdPublication: (relPath) => heldPublication.has(relPath),
    holdIntake: (relPath) => heldIntake.has(relPath),
  });
  expect((await writeDocument(host, 'Agent line.\n')).body).toMatchObject({
    outcome: 'projection_held',
  });
  const file = await sandbox.write('doc.md', EDITED_OUTSIDE);
  heldPublication.clear();
  await host.localBrain.files.reconcile();
  expect(await openConflicts(host)).toEqual(['external-edit']);
  return { host, file, heldIntake };
}

test('an outside edit undone before file sync reads it releases the page at the next pass, and an app edit then reaches its file', async () => {
  const { host, file, heldIntake } = await pageHeldByAnOutsideEdit();

  await writeFile(file, SAVED);
  heldIntake.clear();
  await host.localBrain.files.reconcile();

  expect({ conflicts: await openConflicts(host), file: await readFile(file, 'utf8') }).toEqual({
    conflicts: [],
    file: `${SAVED}\nAgent line.\n`,
  });
  await editInApp(host, '\nApp line.\n');
  await expect
    .poll(() => readFile(file, 'utf8'), { timeout: 10_000 })
    .toBe(`${SAVED}\nAgent line.\n\nApp line.\n`);
});

test('a page deleted in the app while an outside edit holds it settles the deletion, and the edited file comes in as a page of its own', async () => {
  const { host, file, heldIntake } = await pageHeldByAnOutsideEdit();

  await host.localBrain.files.reconcile();
  expect(await openConflicts(host)).toEqual(['external-edit']);
  expect(await deletePage(host, 'doc.md')).toBe(200);
  heldIntake.clear();
  await host.localBrain.files.reconcile();

  expect({
    conflicts: await openConflicts(host),
    unsettled: await unsettledObligations(host),
    file: await readFile(file, 'utf8'),
    page: await documentText(host, 'doc'),
  }).toEqual({ conflicts: [], unsettled: [], file: EDITED_OUTSIDE, page: EDITED_OUTSIDE });
});

test('an agent write after an outside edit is undone saves, and the record clears', async () => {
  const { host, file } = await pageHeldByAnOutsideEdit();

  await writeFile(file, SAVED);
  const written = await writeDocument(host, 'Second line.\n');

  expect(written).toMatchObject({ status: 200, body: { outcome: 'applied', saved: true } });
  expect({ conflicts: await openConflicts(host), file: await readFile(file, 'utf8') }).toEqual({
    conflicts: [],
    file: `${SAVED}\nAgent line.\n\nSecond line.\n`,
  });
});

test('an outside edit still on disk when file sync reads it is taken in, and the record clears', async () => {
  const { host, file, heldIntake } = await pageHeldByAnOutsideEdit();

  heldIntake.clear();
  await host.localBrain.files.reconcile();

  expect({ conflicts: await openConflicts(host), file: await readFile(file, 'utf8') }).toEqual({
    conflicts: [],
    file: `${EDITED_OUTSIDE}\nAgent line.\n`,
  });
});

function onDisk(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function documentText(host: LocalFolderHost, docName: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${docName}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

async function pageRenamedOverAnOutsideEdit() {
  const sandbox = await makeFolderHostSandbox({ 'doc.md': SAVED }, 'ok-renamed-outside-edit-');
  onTestFinished(() => sandbox.close());
  const heldIntake = new Set(['doc.md']);
  const host = await sandbox.start({ holdIntake: (relPath) => heldIntake.has(relPath) });
  const oldFile = await sandbox.write('doc.md', EDITED_OUTSIDE);
  expect(await movePage(host, 'doc.md', 'renamed.md')).toBe(200);
  await host.localBrain.files.reconcile();
  expect(await openConflicts(host)).toEqual(['rename-versus-external-edit']);
  return { host, oldFile, newFile: join(sandbox.folder, 'renamed.md'), heldIntake };
}

test('a page renamed while its file has an outside edit reaches its new name once the edit is undone, and nothing is left at the old name', async () => {
  const { host, oldFile, newFile, heldIntake } = await pageRenamedOverAnOutsideEdit();

  await writeFile(oldFile, SAVED);
  heldIntake.clear();
  await host.localBrain.files.reconcile();

  expect({
    conflicts: await openConflicts(host),
    old: await onDisk(oldFile),
    renamed: await onDisk(newFile),
    page: await documentText(host, 'renamed'),
  }).toEqual({ conflicts: [], old: null, renamed: SAVED, page: SAVED });
});

test('a page renamed while its file has an outside edit takes the edit in at its new name when the edit is still on disk', async () => {
  const { host, oldFile, newFile, heldIntake } = await pageRenamedOverAnOutsideEdit();

  heldIntake.clear();
  await host.localBrain.files.reconcile();

  expect({
    conflicts: await openConflicts(host),
    old: await onDisk(oldFile),
    renamed: await onDisk(newFile),
    page: await documentText(host, 'renamed'),
  }).toEqual({ conflicts: [], old: null, renamed: EDITED_OUTSIDE, page: EDITED_OUTSIDE });
});
