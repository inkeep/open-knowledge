import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { offlineWithoutServer } from '@/lib/server-reachability';
import { documentItem } from '@/test-utils/file-items.test-helper';
import {
  fileDeletedAnswer,
  type SentFileDelete,
  sentFileDelete,
} from './file-tree-delete-window.test-helper';
import { fixtureId, serveFolderListings } from './file-tree-namespace.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const MODIFIED = '2026-11-01T00:00:00.000Z';
const FILE_ERROR =
  'The trash could not keep this item, so nothing was deleted. OpenKnowledge could not move the file to the trash (EBUSY: resource busy or locked). Delete it again once that error clears.';
const CHECK_FILES = 'Could not confirm the change. Check Files before trying again.';

type DeleteAnswer = (sent: { readonly name: string }) => Response | Promise<Response>;

type ListedItem =
  | { readonly kind: 'document'; readonly docName: string }
  | { readonly kind: 'folder'; readonly path: string };

interface TrashServer {
  readonly deletes: SentFileDelete[];
  readonly nameOf: (sent: SentFileDelete) => string;
  readonly restores: string[];
  readonly listings: () => number;
  readonly holdListings: () => () => void;
}

function documentId(name: string): string {
  return fixtureId('document', `${name}.md`);
}

function sentDelete(name: string): SentFileDelete {
  return { kind: 'document', id: documentId(name), permanent: false };
}

function trashed({ name }: { readonly name: string }): Response {
  return fileDeletedAnswer(documentItem(`${name}.md`, { id: documentId(name) }), `doc:${name}:1`);
}

function refusedByTrash(): Response {
  const envelope = publicApiErrorEnvelope(
    'SERVICE_UNAVAILABLE',
    FILE_ERROR,
    { defined: true },
    { reason: 'storage_error', type: 'urn:openknowledge:error:trash-failed', committed: false },
  );
  return new Response(envelope.body, envelope);
}

function unconfirmedByGateway(): Response {
  const envelope = publicApiErrorEnvelope('GATEWAY_TIMEOUT', 'Gateway Timeout');
  return new Response(envelope.body, envelope);
}

function held(): { answer: DeleteAnswer; release: (response: Response) => void } {
  const answered = Promise.withResolvers<Response>();
  onTestFinished(() => answered.resolve(refusedByTrash()));
  return { answer: () => answered.promise, release: answered.resolve };
}

function listedId(item: ListedItem): string {
  return item.kind === 'document' ? documentId(item.docName) : fixtureId('folder', item.path);
}

function listedPath(item: ListedItem): string {
  return item.kind === 'document' ? item.docName : item.path;
}

async function openTrashWindow(answerDelete: DeleteAnswer): Promise<TrashServer> {
  const listed: ListedItem[] = [
    { kind: 'document', docName: 'source' },
    { kind: 'document', docName: 'other' },
    { kind: 'folder', path: 'notes' },
    { kind: 'document', docName: 'notes/Ideas' },
  ];
  let listings = 0;
  let listingHold: Promise<void> | null = null;
  const named = new Map(listed.map((item) => [listedId(item), listedPath(item)]));
  const server: TrashServer = {
    deletes: [],
    nameOf: (sent) => named.get(sent.id) ?? sent.id,
    restores: [],
    listings: () => listings,
    holdListings: () => {
      const gate = Promise.withResolvers<void>();
      onTestFinished(() => gate.resolve());
      listingHold = gate.promise;
      return () => {
        listingHold = null;
        gate.resolve();
      };
    },
  };
  const files = serveFolderListings(
    async () => {
      listings += 1;
      if (listingHold !== null) await listingHold;
      return listed.map((item) =>
        item.kind === 'document'
          ? { kind: 'document', docName: item.docName, docExt: '.md', size: 1, modified: MODIFIED }
          : { kind: 'folder', path: item.path, size: 0, modified: MODIFIED },
      );
    },
    { revisionOf: () => JSON.stringify(listed) },
  );
  await openPaneWindow({
    documents: ['source', 'other'],
    answerRequest: (url, init) => {
      const method = init?.method ?? 'GET';
      const answered = files.answer(url.href, init);
      if (answered !== undefined) return answered;
      const sent = sentFileDelete(url, init);
      if (sent !== undefined) {
        server.deletes.push(sent);
        return Promise.resolve(answerDelete({ name: server.nameOf(sent) })).then((answer) => {
          const at = listed.findIndex((item) => listedId(item) === sent.id);
          if (answer.ok && at >= 0) listed.splice(at, 1);
          return answer;
        });
      }
      const restore = /\/trash\/([^/]+)\/restore$/.exec(url.pathname);
      if (restore !== null && method === 'POST') {
        const entryId = decodeURIComponent(restore[1] ?? '');
        server.restores.push(entryId);
        listed.unshift({ kind: 'document', docName: 'source' });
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

const SENDS_OF_A_LOST_CHANGE = 4;

beforeEach(() => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  return () => online.mockRestore();
});

function row(name: string) {
  return page.getByRole('treeitem', { name: `${name}.md`, exact: true });
}

async function confirmTrash(): Promise<void> {
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();
}

async function moveToTrash(name: string): Promise<void> {
  await row(name).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to Trash', exact: true }).click();
  await confirmTrash();
}

test('Move to Trash takes the row away before the server answers, and offers Undo once it does', async () => {
  const pending = held();
  const server = await openTrashWindow(pending.answer);

  await moveToTrash('source');

  await expect.poll(() => server.deletes).toEqual([sentDelete('source')]);
  await expect.element(row('source')).not.toBeInTheDocument();
  expect(page.getByText('Moved source.md to the Trash', { exact: true }).elements()).toHaveLength(
    0,
  );

  pending.release(trashed({ name: 'source' }));

  await expect
    .element(page.getByText('Moved source.md to the Trash', { exact: true }))
    .toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
  await expect.element(row('source')).not.toBeInTheDocument();
  await expect.element(row('other')).toBeVisible();
});

test('a Move to Trash the server refuses brings the row back and says why', async () => {
  const pending = held();
  const server = await openTrashWindow(pending.answer);

  await moveToTrash('source');
  await expect.poll(() => server.deletes).toHaveLength(1);
  await expect.element(row('source')).not.toBeInTheDocument();

  pending.release(refusedByTrash());

  await expect.element(page.getByText(FILE_ERROR, { exact: true })).toBeVisible();
  await expect.element(row('source')).toBeVisible();
  expect(page.getByRole('button', { name: 'Undo', exact: true }).elements()).toHaveLength(0);
});

test('moving two rows to the Trash when the second is refused keeps the first in the Trash and names the one that came back', async () => {
  let answered = 0;
  const server = await openTrashWindow((sent) => {
    answered += 1;
    return answered === 1 ? trashed(sent) : refusedByTrash();
  });

  await row('source').click();
  await row('other').click({ modifiers: ['ControlOrMeta'] });
  await expect.element(row('other')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Delete}');
  await confirmTrash();

  await expect.poll(() => server.deletes).toHaveLength(2);
  const [first, second] = server.deletes.map(server.nameOf);
  await expect.element(page.getByText(FILE_ERROR, { exact: true })).toBeVisible();
  await expect
    .element(page.getByText(`Not moved to the Trash: ${second}.md.`, { exact: true }))
    .toBeVisible();
  await expect.element(row(second ?? '')).toBeVisible();
  await expect.element(row(first ?? '')).not.toBeInTheDocument();
});

test('a Move to Trash that gets no answer keeps the row away, says it could not confirm, and the files read again decide', async () => {
  const server = await openTrashWindow(() => {
    throw new TypeError('Failed to fetch');
  });
  const listingsBefore = server.listings();
  const releaseListings = server.holdListings();

  await moveToTrash('source');

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.poll(() => server.listings()).toBeGreaterThan(listingsBefore);
  await expect.element(row('source')).not.toBeInTheDocument();

  releaseListings();

  await expect.element(row('source')).toBeVisible();
  expect(server.deletes).toEqual(Array(SENDS_OF_A_LOST_CHANGE).fill(sentDelete('source')));
});

test('while a Move to Trash waits for the server, another row can still be renamed', async () => {
  const pending = held();
  const server = await openTrashWindow(pending.answer);

  await moveToTrash('source');
  await expect.poll(() => server.deletes).toHaveLength(1);
  await row('other').click();
  await userEvent.keyboard('{F2}');

  await expect
    .element(page.getByRole('textbox', { name: 'Rename other.md', exact: true }))
    .toBeVisible();
  await userEvent.keyboard('{Escape}');
  pending.release(trashed({ name: 'source' }));
  await expect
    .element(page.getByText('Moved source.md to the Trash', { exact: true }))
    .toBeVisible();
});

test('moving a row to the Trash again after Undo takes it away before the server answers', async () => {
  let answered = 0;
  const pending = held();
  const server = await openTrashWindow((sent) => {
    answered += 1;
    return answered === 1 ? trashed(sent) : pending.answer(sent);
  });

  await moveToTrash('source');
  await expect
    .element(page.getByText('Moved source.md to the Trash', { exact: true }))
    .toBeVisible();
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect.poll(() => server.restores).toEqual(['doc:source:1']);
  await expect.element(row('source')).toBeVisible();

  await moveToTrash('source');

  await expect.poll(() => server.deletes).toHaveLength(2);
  await expect.element(row('source')).not.toBeInTheDocument();
});

test('a Move to Trash the gateway times out keeps the row away, says it could not confirm, and the files read again decide', async () => {
  const server = await openTrashWindow(unconfirmedByGateway);
  const releaseListings = server.holdListings();

  await moveToTrash('source');

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('source')).not.toBeInTheDocument();

  releaseListings();

  await expect.element(row('source')).toBeVisible();
});

test('a Move to Trash that gets no answer while the computer is offline but this brain’s server still answers keeps the row away and says it could not confirm', async () => {
  const server = await openTrashWindow(() => {
    throw new TypeError('Failed to fetch');
  });
  const releaseListings = server.holdListings();
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  window.dispatchEvent(new Event('offline'));
  expect(offlineWithoutServer()).toBe(true);
  await expect.poll(() => offlineWithoutServer()).toBe(false);
  expect(navigator.onLine).toBe(false);

  await moveToTrash('source');

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('source')).not.toBeInTheDocument();
  expect(page.getByText('Couldn’t move to the Trash', { exact: true }).elements()).toHaveLength(0);
  releaseListings();
});

test('a Move to Trash whose connection drops after it was sent keeps the row away and says it could not confirm', async () => {
  const server = await openTrashWindow(() => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    throw new TypeError('Failed to fetch');
  });
  onTestFinished(() => vi.restoreAllMocks());
  const releaseListings = server.holdListings();

  await moveToTrash('source');

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('source')).not.toBeInTheDocument();
  releaseListings();
});

test('moving two rows to the Trash when the first gets no answer names the row that came back', async () => {
  const server = await openTrashWindow(() => {
    throw new TypeError('Failed to fetch');
  });
  const releaseListings = server.holdListings();

  await row('source').click();
  await row('other').click({ modifiers: ['ControlOrMeta'] });
  await expect.element(row('other')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Delete}');
  await confirmTrash();

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  expect(server.deletes).toHaveLength(SENDS_OF_A_LOST_CHANGE);
  expect(new Set(server.deletes.map(server.nameOf)).size).toBe(1);
  const [sent] = server.deletes.map(server.nameOf);
  const unsent = sent === 'source' ? 'other' : 'source';
  await expect
    .element(page.getByText(`Not moved to the Trash: ${unsent}.md.`, { exact: true }))
    .toBeVisible();
  await expect.element(row(unsent)).toBeVisible();
  await expect.element(row(sent ?? '')).not.toBeInTheDocument();
  releaseListings();
});
