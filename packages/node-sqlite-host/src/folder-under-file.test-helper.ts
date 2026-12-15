import { lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import {
  bootFolderHostRig,
  call,
  documentHistory,
  fileActions,
  filesIn,
  unsettledObligations,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const FILE_IN_THE_WAY = 'plain file\n';

interface Answer {
  readonly status: number;
  readonly body: {
    readonly code?: string;
    readonly message?: string;
    readonly data?: Readonly<Record<string, unknown>>;
    readonly deleted?: readonly { readonly kind: string; readonly documentId?: string }[];
    readonly trashEntry?: { readonly id: string } | null;
    readonly restoredPath?: string;
  };
}

const moveFolder = (host: LocalFolderHost, fromPath: string, toPath: string): Promise<Answer> =>
  fileActions(host).move({ kind: 'folder', fromPath, toPath });

const deleteFolder = (host: LocalFolderHost, path: string): Promise<Answer> =>
  fileActions(host).delete({ kind: 'folder', path, includeDeleted: true });

const restore = (host: LocalFolderHost, entryId: string): Promise<Answer> =>
  call(host, 'POST', `trash/${encodeURIComponent(entryId)}/restore`, {});

async function trashed(host: LocalFolderHost) {
  const response = await fetch(`${host.url}/v1/brains/local/trash`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const { items } = (await response.json()) as {
    items: { kind: string; path: string; fileCount: number }[];
  };
  return items.map(({ kind, path, fileCount }) => ({ kind, path, fileCount }));
}

async function documentContent(host: LocalFolderHost, path: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

function fileText(path: string): string {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined) return 'absent';
  if (entry.isDirectory()) return 'a folder';
  return readFileSync(path, 'utf8');
}

const refusalOf = ({ status, body }: Answer) => ({
  status,
  message: body.message,
  code: body.code,
});

const notDeleted = ({ status, body }: Answer) => ({
  status,
  code: body.code,
  message: body.message,
  data: body.data,
});

const unsettledBrainRefusal = {
  status: 409,
  code: 'CONCURRENT_OPERATION',
  message:
    'The trash could not keep this item, so nothing was deleted. OpenKnowledge did not move the folder sub/deeper to the trash, since items in the brain are still moving into or out of place. Delete sub/deeper again once they have.',
  data: undefined,
};

const fileInTheWay = {
  status: 409,
  message: 'A file named sub already exists.',
  code: 'NAME_COLLISION',
};

async function bootWhereFolderParentBecameFile(edit: 'waiting' | 'none') {
  const heldSaves = new Set<string>();
  const rig = await bootFolderHostRig(
    { 'sub/deeper/page.md': '# Page\n', 'top.md': '# Top\n' },
    { holdPublication: (relPath) => heldSaves.has(relPath) },
  );
  onTestFinished(() => rig.close());
  await rig.host.opening;
  const { host, folder } = rig;
  const files = host.localBrain.files;
  await files.reconcile();
  if (edit === 'waiting') {
    heldSaves.add('sub/deeper/page.md');
    const appended = await writeDocumentAt(
      `${host.url}/v1/brains/local`,
      'sub/deeper/page.md',
      { content: 'Agent line.\n', mode: 'append' },
      { create: false },
    );
    await appended.body?.cancel();
    expect(await documentContent(host, 'sub/deeper/page.md')).toContain('Agent line.');
  }
  rmSync(join(folder, 'sub'), { recursive: true });
  writeFileSync(join(folder, 'sub'), FILE_IN_THE_WAY);
  heldSaves.clear();
  const pass = await files.reconcile();
  expect(pass.projection.heldFolders?.map(({ relPath }) => relPath) ?? []).toEqual(
    edit === 'waiting' ? ['sub'] : [],
  );
  const reconcile = async (passes: number) => {
    for (let count = 0; count < passes; count += 1) await files.reconcile();
  };
  const pageId = (name: DocumentPath) => host.localBrain.storage.docRegistry.idForPath(name);
  const settled = () => files.withFilesSettled(async () => 'ran');
  return { host, folder, reconcile, pageId, settled };
}

export function registerFolderUnderFileTests(): void {
  test('a folder whose parent became a file while an agent edit to a page in it waits is not deleted in the app while the file stands, keeping its page, the edit and its history, and once the file goes it is deleted to the trash with its page and nothing comes back', async () => {
    const { host, folder, reconcile, pageId, settled } =
      await bootWhereFolderParentBecameFile('waiting');
    const page = pageId(storedDocumentPath('sub/deeper/page.md'));
    const history = await documentHistory(host, 'sub/deeper/page.md');

    const refused = await deleteFolder(host, 'sub/deeper');

    expect({
      refused: notDeleted(refused),
      page: pageId(storedDocumentPath('sub/deeper/page.md')),
      content: await documentContent(host, 'sub/deeper/page.md'),
      versionsBefore: history.versions.length,
      history: await documentHistory(host, 'sub/deeper/page.md'),
      sub: fileText(join(folder, 'sub')),
      trash: await trashed(host),
    }).toEqual({
      refused: unsettledBrainRefusal,
      page,
      content: '# Page\n\nAgent line.\n',
      versionsBefore: 1,
      history,
      sub: FILE_IN_THE_WAY,
      trash: [],
    });

    rmSync(join(folder, 'sub'));
    await reconcile(2);
    const landed = fileText(join(folder, 'sub', 'deeper', 'page.md'));
    const deleted = await deleteFolder(host, 'sub/deeper');
    await reconcile(2);

    expect({
      landed,
      status: deleted.status,
      deletedPages: deleted.body.deleted?.filter(({ kind }) => kind === 'document'),
      page: pageId(storedDocumentPath('sub/deeper/page.md')),
      sub: filesIn(join(folder, 'sub')),
      trash: await trashed(host),
      pending: await unsettledObligations(host),
      settled: await settled(),
    }).toEqual({
      landed: '# Page\n\nAgent line.\n',
      status: 200,
      deletedPages: [{ kind: 'document', documentId: page }],
      page: undefined,
      sub: [],
      trash: [{ kind: 'folder', path: 'sub/deeper', fileCount: 1 }],
      pending: [],
      settled: 'ran',
    });
  });

  test('a folder whose parent became a file while an agent edit to a page in it waits, moved in the app, lands with its page and the edit and leaves the file alone', async () => {
    const { host, folder, reconcile, pageId, settled } =
      await bootWhereFolderParentBecameFile('waiting');
    const page = pageId(storedDocumentPath('sub/deeper/page.md'));

    expect((await moveFolder(host, 'sub/deeper', 'moved')).status).toBe(200);
    await reconcile(2);

    const landed = fileText(join(folder, 'moved', 'page.md'));
    expect(landed).toContain('Agent line.');
    expect({
      landed,
      page: pageId(storedDocumentPath('moved/page.md')),
      sub: fileText(join(folder, 'sub')),
      pending: await unsettledObligations(host),
    }).toEqual({
      landed: await documentContent(host, 'moved/page.md'),
      page,
      sub: FILE_IN_THE_WAY,
      pending: [],
    });

    rmSync(join(folder, 'sub'));
    await reconcile(2);

    expect({
      landed: fileText(join(folder, 'moved', 'page.md')),
      sub: filesIn(join(folder, 'sub')),
      oldPage: pageId(storedDocumentPath('sub/deeper/page.md')),
      pending: await unsettledObligations(host),
      settled: await settled(),
    }).toEqual({ landed, sub: [], oldPage: undefined, pending: [], settled: 'ran' });
  });

  test('a folder whose parent became a file is not deleted in the app while the file stands, and once deleted after the file goes, restoring it while a file stands at its parent folder again lands it at the top of the brain with its page and the edit, leaving the file alone', async () => {
    const { host, folder, reconcile, pageId } = await bootWhereFolderParentBecameFile('waiting');
    const page = pageId(storedDocumentPath('sub/deeper/page.md'));
    const refused = await deleteFolder(host, 'sub/deeper');
    rmSync(join(folder, 'sub'));
    await reconcile(2);
    const deleted = await deleteFolder(host, 'sub/deeper');
    await reconcile(2);
    rmSync(join(folder, 'sub'), { recursive: true });
    writeFileSync(join(folder, 'sub'), FILE_IN_THE_WAY);
    await reconcile(1);

    const restored = await restore(host, deleted.body.trashEntry?.id ?? '');
    await reconcile(2);

    expect({
      refused: notDeleted(refused),
      deleted: deleted.status,
      restored: { status: restored.status, restoredPath: restored.body.restoredPath },
      landed: fileText(join(folder, 'deeper', 'page.md')),
      content: await documentContent(host, 'deeper/page.md'),
      page: pageId(storedDocumentPath('deeper/page.md')),
      sub: fileText(join(folder, 'sub')),
    }).toEqual({
      refused: unsettledBrainRefusal,
      deleted: 200,
      restored: { status: 200, restoredPath: 'deeper' },
      landed: '# Page\n\nAgent line.\n',
      content: '# Page\n\nAgent line.\n',
      page,
      sub: FILE_IN_THE_WAY,
    });
  });

  test('a page deleted in the app before its folder became a file is restored at the top of the brain while the file stands, leaving the file alone', async () => {
    const rig = await bootFolderHostRig({ 'sub/deeper/page.md': '# Page\n', 'top.md': '# Top\n' });
    onTestFinished(() => rig.close());
    await rig.host.opening;
    const { host, folder } = rig;
    const files = host.localBrain.files;
    await files.reconcile();
    const deleted: Answer = await fileActions(host).delete({
      kind: 'file',
      path: 'sub/deeper/page.md',
    });
    expect(deleted.status).toBe(200);
    const entryId = deleted.body.trashEntry?.id ?? '';
    rmSync(join(folder, 'sub'), { recursive: true });
    writeFileSync(join(folder, 'sub'), FILE_IN_THE_WAY);
    await files.reconcile();

    const restored = await restore(host, entryId);
    await files.reconcile();

    expect({
      restored: { status: restored.status, restoredPath: restored.body.restoredPath },
      landed: fileText(join(folder, 'page.md')),
      content: await documentContent(host, 'page.md'),
      sub: fileText(join(folder, 'sub')),
      pagesInTrash: (await trashed(host)).filter(({ kind }) => kind === 'document'),
    }).toEqual({
      restored: { status: 200, restoredPath: 'page.md' },
      landed: '# Page\n',
      content: '# Page\n',
      sub: FILE_IN_THE_WAY,
      pagesInTrash: [],
    });
  });

  test('a folder whose parent became a file with no edit waiting is gone from the app, so moving or deleting it answers that it is not found and leaves the file alone', async () => {
    const { host, folder, pageId } = await bootWhereFolderParentBecameFile('none');

    expect({
      page: pageId(storedDocumentPath('sub/deeper/page.md')),
      move: (await moveFolder(host, 'sub/deeper', 'moved')).status,
      delete: (await deleteFolder(host, 'sub/deeper')).status,
      sub: fileText(join(folder, 'sub')),
      moved: fileText(join(folder, 'moved')),
    }).toEqual({
      page: undefined,
      move: 404,
      delete: 404,
      sub: FILE_IN_THE_WAY,
      moved: 'absent',
    });
  });

  test('moving a page or a folder to a path under the file is still refused, naming the file', async () => {
    const { host, folder } = await bootWhereFolderParentBecameFile('waiting');

    expect({
      page: refusalOf(
        await fileActions(host).move({ kind: 'file', fromPath: 'top.md', toPath: 'sub/top.md' }),
      ),
      folder: refusalOf(await moveFolder(host, 'sub/deeper', 'sub/other')),
      top: fileText(join(folder, 'top.md')),
      sub: fileText(join(folder, 'sub')),
    }).toEqual({ page: fileInTheWay, folder: fileInTheWay, top: '# Top\n', sub: FILE_IN_THE_WAY });
  });
}
