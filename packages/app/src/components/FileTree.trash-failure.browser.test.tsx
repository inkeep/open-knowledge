import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  assetItem,
  documentItem,
  filesListedAt,
  folderItem,
} from '@/test-utils/file-items.test-helper';
import {
  fileDeletedAnswer,
  type SentFileDelete,
  sentFileDelete,
} from './file-tree-delete-window.test-helper';
import { fixtureId, serveFolderListings } from './file-tree-namespace.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const MODIFIED = '2026-11-01T00:00:00.000Z';

const STILL_MOVING =
  'The trash could not keep this item, so nothing was deleted. OpenKnowledge did not move the folder notes to the trash, since draft.md in it is still moving to drafts. Delete notes again once it has.';

interface DesktopTrashServer {
  readonly deletes: SentFileDelete[];
  readonly restores: string[];
}

function sourceDelete(): SentFileDelete {
  return { kind: 'document', id: documentItem('source.md').id, permanent: false };
}

async function openDesktopBrain(answerDelete: () => Response): Promise<DesktopTrashServer> {
  const listing = ['source.md', 'other.md'];
  const server: DesktopTrashServer = { deletes: [], restores: [] };
  await openPaneWindow({
    documents: listing,
    answerRequest: (url, init) => {
      if (url.pathname.endsWith('/documents/lookup') && (init?.method ?? 'GET') === 'GET') {
        const path = url.searchParams.get('path') ?? '';
        if (listing.includes(path)) return Response.json(documentItem(path));
        const envelope = publicApiErrorEnvelope(
          'NOT_FOUND',
          'Document not found',
          { defined: true },
          { resource: 'document' },
        );
        return new Response(envelope.body, envelope);
      }
      const sent = sentFileDelete(url, init);
      if (sent !== undefined) {
        server.deletes.push(sent);
        const answer = answerDelete();
        const listed = listing.findIndex((path) => documentItem(path).id === sent.id);
        if (answer.ok && listed >= 0) listing.splice(listed, 1);
        return answer;
      }
      const restore = /\/trash\/([^/]+)\/restore$/.exec(url.pathname);
      if (restore !== null && init?.method === 'POST') {
        const entryId = decodeURIComponent(restore[1] ?? '');
        server.restores.push(entryId);
        listing.unshift('source.md');
        return Response.json({
          entry: {
            id: entryId,
            kind: 'document',
            path: 'source.md',
            deletedAt: new Date(1).toISOString(),
            createdAt: new Date(1).toISOString(),
            expiresAt: new Date(86_400_001).toISOString(),
            bytes: 1,
            fileCount: 1,
          },
          restoredPath: 'source.md',
          filesMissing: false,
        });
      }
      return undefined;
    },
  });
  return server;
}

const row = (path: string) => page.getByRole('treeitem', { name: path, exact: true });

async function moveSourceToTrash(): Promise<void> {
  await row('source.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();
}

const undoChord = navigator.platform.includes('Mac') ? '{Meta>}z{/Meta}' : '{Control>}z{/Control}';
const redoChord = navigator.platform.includes('Mac')
  ? '{Meta>}{Shift>}z{/Shift}{/Meta}'
  : '{Control>}{Shift>}z{/Shift}{/Control}';

test('a desktop delete moves the page to the brain Trash and offers Undo', async () => {
  const server = await openDesktopBrain(() =>
    fileDeletedAnswer(documentItem('source.md'), 'doc:source:1'),
  );

  await moveSourceToTrash();

  const notice = page
    .getByRole('region', { name: 'Notifications', exact: true })
    .getByRole('dialog', { name: 'Moved source.md to the Trash', exact: true });
  await expect.element(notice).toBeVisible();
  expect(server.deletes).toEqual([sourceDelete()]);
  await expect.poll(() => row('source.md').elements().length).toBe(0);

  await notice.getByRole('button', { name: 'Undo', exact: true }).click();

  await expect.poll(() => server.restores).toEqual(['doc:source:1']);
  await expect.element(row('source.md')).toBeVisible();
  await expect.element(notice).not.toBeInTheDocument();
  expect(server.restores).toEqual(['doc:source:1']);
});

test('Cmd/Ctrl+Z after a desktop delete restores it, and redo deletes it again', async () => {
  const server = await openDesktopBrain(() =>
    fileDeletedAnswer(documentItem('source.md'), 'doc:source:1'),
  );
  await moveSourceToTrash();
  await expect.poll(() => row('source.md').elements().length).toBe(0);
  await row('other.md').click();

  await userEvent.keyboard(undoChord);

  await expect.poll(() => server.restores).toEqual(['doc:source:1']);
  await expect.element(row('source.md')).toBeVisible();

  await userEvent.keyboard(redoChord);

  await expect.poll(() => server.deletes).toEqual([sourceDelete(), sourceDelete()]);
  await expect.poll(() => row('source.md').elements().length).toBe(0);
});

const FILE_ERROR =
  'The trash could not keep this item, so nothing was deleted. OpenKnowledge could not move the file source.md to the trash (EBUSY: resource busy or locked). Delete it again once that error clears.';

test('a desktop delete the trash refuses on a file error shows the server reason, deletes nothing and offers no permanent delete', async () => {
  const server = await openDesktopBrain(() => {
    const envelope = publicApiErrorEnvelope(
      'SERVICE_UNAVAILABLE',
      FILE_ERROR,
      { defined: true },
      { reason: 'storage_error', type: 'urn:openknowledge:error:trash-failed', committed: false },
    );
    return new Response(envelope.body, envelope);
  });

  await moveSourceToTrash();

  await expect.element(page.getByText(FILE_ERROR, { exact: true })).toBeVisible();
  expect(server.deletes).toEqual([sourceDelete()]);
  await expect.element(row('source.md')).toBeVisible();
  expect(page.getByRole('alertdialog').elements()).toHaveLength(0);
  expect(page.getByRole('button', { name: /Delete Permanently/i }).elements()).toHaveLength(0);
  expect(page.getByRole('button', { name: 'Undo', exact: true }).elements()).toHaveLength(0);
});

async function openDesktopFolder(answerDelete: () => Response): Promise<SentFileDelete[]> {
  const deletes: SentFileDelete[] = [];
  const files = serveFolderListings(() => [
    { kind: 'document', docName: 'source.md', docExt: '.md', size: 1, modified: MODIFIED },
    { kind: 'folder', path: 'notes', size: 0, modified: MODIFIED },
  ]);
  await openPaneWindow({
    documents: ['source.md'],
    answerRequest: (url, init) => {
      const listed = files.answer(url.href, init);
      if (listed !== undefined) return listed;
      const sent = sentFileDelete(url, init);
      if (sent !== undefined) {
        deletes.push(sent);
        return answerDelete();
      }
      return undefined;
    },
  });
  return deletes;
}

async function moveNotesToTrash(): Promise<void> {
  const folder = page.getByRole('treeitem', { name: 'notes', exact: true });
  await expect.element(folder).toBeVisible();
  await folder.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();
}

function stillMovingAnswer(stillMoving: object): Response {
  return publicApiError(503, 'SERVICE_UNAVAILABLE', STILL_MOVING, {
    reason: 'busy',
    type: 'urn:openknowledge:error:concurrent-operation',
    committed: false,
    stillMoving,
  });
}

test.each([
  {
    name: 'one item',
    stillMoving: {
      folder: 'notes',
      items: [{ path: 'draft.md', movingTo: 'drafts' }],
      total: 1,
    },
    toast: 'Nothing was deleted: draft.md in notes is still moving. Try again once it has moved.',
  },
  {
    name: 'more items than the answer lists',
    stillMoving: {
      folder: 'notes',
      items: [
        { path: 'a.md', movingTo: 'drafts' },
        { path: 'b.md', movingTo: '' },
        { path: 'old/', movingTo: 'drafts' },
      ],
      total: 5,
    },
    toast:
      'Nothing was deleted: a.md, b.md, old/, and 2 more in notes are still moving. Try again once they have moved.',
  },
])(
  'a desktop folder delete refused while items in it are still moving names them ($name), deletes nothing and offers no permanent delete',
  async ({ stillMoving, toast }) => {
    const deletes = await openDesktopFolder(() => stillMovingAnswer(stillMoving));

    await moveNotesToTrash();

    await expect.element(page.getByText(toast, { exact: true })).toBeVisible();
    expect(deletes).toEqual([
      { kind: 'folder', id: fixtureId('folder', 'notes'), permanent: false },
    ]);
    await expect.element(page.getByRole('treeitem', { name: 'notes', exact: true })).toBeVisible();
    expect(page.getByRole('alertdialog').elements()).toHaveLength(0);
    expect(page.getByRole('button', { name: /Delete Permanently/i }).elements()).toHaveLength(0);
    expect(page.getByRole('button', { name: 'Undo', exact: true }).elements()).toHaveLength(0);
  },
);

test.each([
  {
    kind: 'folder' as const,
    entry: { kind: 'folder', path: 'guides', size: 0, updatedAt: '2026-11-01T00:00:00.000Z' },
    rowName: 'guides',
    toast: 'Moved guides/ to the Trash',
  },
  {
    kind: 'asset' as const,
    entry: {
      kind: 'asset',
      path: 'diagram.png',
      assetExt: '.png',
      size: 4,
      updatedAt: '2026-11-01T00:00:00.000Z',
    },
    rowName: 'diagram.png',
    toast: 'Moved diagram.png to the Trash',
  },
])(
  'a desktop delete of a $kind goes to the brain Trash with Undo',
  async ({ kind, entry, rowName, toast }) => {
    const listed = [entry];
    const deletes: SentFileDelete[] = [];
    const id = fixtureId(kind, entry.path);
    const files = serveFolderListings(
      () => [
        { kind: 'document', docName: 'source.md', docExt: '.md', size: 1, modified: MODIFIED },
        ...listed,
      ],
      { revisionOf: () => JSON.stringify(listed) },
    );
    await openPaneWindow({
      documents: ['source.md'],
      answerRequest: (url, init) => {
        const answered = files.answer(url.href, init);
        if (answered !== undefined) return answered;
        const sent = sentFileDelete(url, init);
        if (sent !== undefined) {
          deletes.push(sent);
          listed.length = 0;
          return fileDeletedAnswer(
            kind === 'folder' ? folderItem(entry.path, { id }) : assetItem(entry.path, { id }),
            `${kind}:1`,
          );
        }
        return undefined;
      },
    });
    const target = page.getByRole('treeitem', { name: rowName, exact: true });
    await expect.element(target).toBeVisible();

    await target.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
    await page
      .getByRole('alertdialog')
      .getByRole('button', { name: 'Move to Trash', exact: true })
      .click();

    await expect.element(page.getByText(toast, { exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
    expect(deletes).toEqual([{ kind, id, permanent: false }]);
  },
);

test('redo deletes the restored page beside a page of the same name with another extension', async () => {
  const listed = ['plan.md', 'plan.mdx'];
  const deletes: SentFileDelete[] = [];
  const restores: string[] = [];
  await openPaneWindow({
    documents: ['plan.md'],
    answerRequest: (url, init) => {
      if (url.pathname.endsWith('/files') && (init?.method ?? 'GET') === 'GET')
        return Response.json(
          filesListedAt(
            listed.map((path) => documentItem(path)),
            url,
          ),
        );
      const sent = sentFileDelete(url, init);
      if (sent !== undefined) {
        deletes.push(sent);
        const at = listed.findIndex((path) => documentItem(path).id === sent.id);
        if (at >= 0) listed.splice(at, 1);
        return fileDeletedAnswer(documentItem('plan.md'), 'doc:plan:1');
      }
      const restore = /\/trash\/([^/]+)\/restore$/.exec(url.pathname);
      if (restore !== null && init?.method === 'POST') {
        restores.push(decodeURIComponent(restore[1] ?? ''));
        listed.unshift('plan.md');
        return Response.json({
          entry: {
            id: 'doc:plan:1',
            kind: 'document',
            path: 'plan.md',
            deletedAt: new Date(1).toISOString(),
            createdAt: new Date(1).toISOString(),
            expiresAt: new Date(86_400_001).toISOString(),
            bytes: 1,
            fileCount: 1,
          },
          restoredPath: 'plan.md',
          filesMissing: false,
        });
      }
      return undefined;
    },
  });
  const planDelete: SentFileDelete = {
    kind: 'document',
    id: documentItem('plan.md').id,
    permanent: false,
  };
  await expect.element(page.getByRole('treeitem', { name: 'plan.mdx', exact: true })).toBeVisible();
  await page.getByRole('treeitem', { name: 'plan.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();
  await expect.poll(() => deletes).toEqual([planDelete]);
  await expect
    .poll(() => page.getByRole('treeitem', { name: 'plan.md', exact: true }).elements().length)
    .toBe(0);
  await page.getByRole('treeitem', { name: 'plan.mdx', exact: true }).click();

  await userEvent.keyboard(undoChord);
  await expect.poll(() => restores).toEqual(['doc:plan:1']);
  await expect.element(page.getByRole('treeitem', { name: 'plan.md', exact: true })).toBeVisible();

  await userEvent.keyboard(redoChord);

  await expect.poll(() => deletes).toEqual([planDelete, planDelete]);
  expect(listed).toEqual(['plan.mdx']);
});
