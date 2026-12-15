import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { emitCreateUntitledFile } from '@/lib/create-file-events';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { documentItem } from '@/test-utils/file-items.test-helper';
import {
  fileDuplicatedAnswer,
  fileMovedAnswer,
  fixtureId,
  fixtureLookupAnswer,
  parseFileActionRequest,
  serveFolderListings,
} from './file-tree-namespace.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const MODIFIED = '2026-11-01T00:00:00.000Z';
const CHECK_FILES = 'Could not confirm the change. Check Files before trying again.';
const NAME_TAKEN = 'Something with that name already exists.';
const PAGE_MAY_EXIST = 'Your page may already be created. Check Files before trying again.';
const NO_NEW_PAGES = 'You cannot add pages to this brain.';

type ListedItem =
  | { readonly kind: 'document'; readonly docName: string }
  | { readonly kind: 'folder'; readonly path: string };

type Answer = (body: Record<string, unknown>, listed: ListedItem[]) => Response | Promise<Response>;

interface ChangeServer {
  readonly duplicates: unknown[];
  readonly moves: unknown[];
  readonly creates: string[];
  readonly listings: () => number;
  readonly list: (item: ListedItem) => void;
  readonly holdListings: () => () => void;
}

function listingItem(item: ListedItem) {
  return item.kind === 'document'
    ? {
        kind: 'document',
        docName: item.docName,
        docExt: '.md',
        path: `${item.docName}.md`,
        title: item.docName,
        size: 1,
        modified: MODIFIED,
      }
    : { kind: 'folder', path: item.path, size: 0, modified: MODIFIED };
}

function refused(title: string): Response {
  const envelope = publicApiErrorEnvelope(
    'CONFLICT',
    title,
    { defined: true },
    { type: 'urn:openknowledge:error:already-exists', committed: false },
  );
  return new Response(envelope.body, envelope);
}

function forbidden(title: string): Response {
  const envelope = publicApiErrorEnvelope('FORBIDDEN', title);
  return new Response(envelope.body, envelope);
}

function gatewayTimeout(): Response {
  const envelope = publicApiErrorEnvelope('GATEWAY_TIMEOUT', 'Gateway Timeout');
  return new Response(envelope.body, envelope);
}

function noAnswer(): Response {
  throw new TypeError('Failed to fetch');
}

type Respond = (listed: ListedItem[]) => Response;

function held(): { answer: Answer; release: (respond: Respond) => void } {
  const answered = Promise.withResolvers<Respond>();
  onTestFinished(() => answered.resolve(() => refused('test over')));
  return {
    answer: (_body, listed) => answered.promise.then((respond) => respond(listed)),
    release: answered.resolve,
  };
}

function heldThenUnanswered(): { answer: Answer; release: () => void } {
  const answered = Promise.withResolvers<void>();
  onTestFinished(() => answered.resolve());
  return {
    answer: () => answered.promise.then(noAnswer),
    release: () => answered.resolve(),
  };
}

const notAsked: Answer = () => refused('not part of this test');

async function openChangeWindow({
  duplicate = notAsked,
  move = notAsked,
  create = notAsked,
  documents = ['source'],
}: {
  readonly duplicate?: Answer;
  readonly move?: Answer;
  readonly create?: Answer;
  readonly documents?: readonly string[];
}): Promise<ChangeServer> {
  const listed: ListedItem[] = [
    ...documents.map((docName): ListedItem => ({ kind: 'document', docName })),
    { kind: 'folder', path: 'notes' },
  ];
  let listingHold: Promise<void> | null = null;
  let listings = 0;
  const server: ChangeServer = {
    duplicates: [],
    moves: [],
    creates: [],
    listings: () => listings,
    list: (item) => {
      listed.push(item);
    },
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
      return listed.map(listingItem);
    },
    { revisionOf: () => JSON.stringify(listed) },
  );
  await openPaneWindow({
    documents,
    answerRequest: (url, init) => {
      const method = init?.method ?? 'GET';
      const listedFiles = files.answer(url.href, init);
      if (listedFiles !== undefined) return listedFiles;
      const lookup = fixtureLookupAnswer(url.href, init, (kind, path) =>
        listed.some((item) =>
          item.kind === 'folder'
            ? kind === 'folder' && item.path === path
            : kind === 'document' && `${item.docName}.md` === path,
        ),
      );
      if (lookup !== undefined) return lookup;
      if (method === 'GET' && url.pathname.includes('/documents/')) {
        for (const item of listed) {
          if (item.kind !== 'document') continue;
          const document = listedDocument(`${item.docName}.md`);
          if (url.pathname.endsWith(`/documents/${document.id}`)) return Response.json(document);
        }
      }
      const body = () => JSON.parse(String(init.body)) as Record<string, unknown>;
      const fileAction = parseFileActionRequest(url.href, init);
      if (fileAction?.action === 'duplicate') {
        server.duplicates.push({ route: url.pathname, body: fileAction.body });
        return Promise.resolve().then(() => duplicate(fileAction.body, listed));
      }
      if (fileAction?.action === 'move') {
        server.moves.push({ route: url.pathname, body: fileAction.body });
        return Promise.resolve().then(() => move(fileAction.body, listed));
      }
      if (url.pathname.endsWith('/documents') && method === 'POST') {
        server.creates.push(String(body().path));
        return Promise.resolve().then(() => create(body(), listed));
      }
      return undefined;
    },
  });
  return server;
}

function duplicated(listed: ListedItem[]): Response {
  listed.push({ kind: 'document', docName: 'source copy' });
  return fileDuplicatedAnswer('document', 'source copy.md');
}

function moved(listed: ListedItem[]): Response {
  const at = listed.findIndex((item) => item.kind === 'document' && item.docName === 'source');
  listed.splice(at, 1, { kind: 'document', docName: 'renamed' });
  return fileMovedAnswer(
    { kind: 'document', id: fixtureId('document', 'source.md') },
    'renamed.md',
  );
}

function listedDocument(path: string) {
  return documentItem(path, { id: fixtureId('document', path) });
}

function createdAt(path: string, listed: ListedItem[]): Response {
  const docName = path.replace(/\.md$/, '');
  listed.push({ kind: 'document', docName });
  return Response.json({ document: listedDocument(path) }, { status: 201 });
}

function createdUntitled(listed: ListedItem[]): Response {
  return createdAt('untitled.md', listed);
}

async function readFilesAgain(server: ChangeServer): Promise<void> {
  server.list({ kind: 'document', docName: 'listed-again' });
  emitDocumentsChanged(['files']);
  await expect.element(row('listed-again.md')).toBeVisible();
}

function tabName(path: string): RegExp {
  const name = path.replace(/\.md$/, '');
  return new RegExp(`^${name}(\\.md)?$`);
}

function row(name: string) {
  return page.getByRole('treeitem', { name, exact: true });
}

async function duplicateSource(): Promise<void> {
  await row('source.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
}

async function renameSourceFromItsTab(name: string): Promise<void> {
  await row('source.md').click();
  const tab = page.getByRole('button', { name: /^source(\.md)?$/ });
  await expect.element(tab).toBeVisible();
  await tab.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Rename/ }).click();
  const field = page.getByRole('textbox', { name: 'Name', exact: true });
  await field.fill(name);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
}

beforeEach(() => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  return () => online.mockRestore();
});

test('Duplicate shows a placeholder row beside the source before the server answers, then the copy the server named', async () => {
  const pending = held();
  const server = await openChangeWindow({ duplicate: pending.answer });

  await duplicateSource();

  await expect.poll(() => server.duplicates).toHaveLength(1);
  await expect.element(row('source.md (duplicating…)')).toBeVisible();
  expect(row('source copy.md').elements()).toHaveLength(0);

  pending.release(duplicated);

  await expect.element(row('source copy.md')).toBeVisible();
  await expect.element(row('source.md (duplicating…)')).not.toBeInTheDocument();
  await readFilesAgain(server);
  await expect.element(row('source copy.md')).toBeVisible();
  await expect.element(row('source.md')).toBeVisible();
});

test('a Duplicate the server refuses takes the placeholder away and says why', async () => {
  const pending = held();
  const server = await openChangeWindow({ duplicate: pending.answer });

  await duplicateSource();
  await expect.poll(() => server.duplicates).toHaveLength(1);
  await expect.element(row('source.md (duplicating…)')).toBeVisible();

  pending.release(() => refused(NAME_TAKEN));

  await expect.element(page.getByText(NAME_TAKEN, { exact: true })).toBeVisible();
  await expect.element(row('source.md (duplicating…)')).not.toBeInTheDocument();
  expect(row('source copy.md').elements()).toHaveLength(0);
});

test('a Duplicate that gets no answer keeps the placeholder, says it could not confirm, and the files read again decide', async () => {
  const server = await openChangeWindow({ duplicate: noAnswer });
  const releaseListings = server.holdListings();

  await duplicateSource();

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('source.md (duplicating…)')).toBeVisible();

  releaseListings();

  await expect.element(row('source.md (duplicating…)')).not.toBeInTheDocument();
  await expect.element(row('source.md')).toBeVisible();
});

test('renaming a page from its tab moves its row before the server answers', async () => {
  const pending = held();
  const server = await openChangeWindow({ move: pending.answer });

  await renameSourceFromItsTab('renamed.md');

  await expect.poll(() => server.moves).toHaveLength(1);
  await expect.element(row('renamed.md')).toBeVisible();
  expect(row('source.md').elements()).toHaveLength(0);

  pending.release(moved);

  await readFilesAgain(server);
  await expect.element(row('renamed.md')).toBeVisible();
  await expect.element(row('source.md')).not.toBeInTheDocument();
  await expect.element(row('renamed.md')).not.toHaveAttribute('aria-busy');
});

test('a rename from the tab the server refuses puts the row back and says why', async () => {
  const pending = held();
  const server = await openChangeWindow({ move: pending.answer });

  await renameSourceFromItsTab('renamed.md');
  await expect.poll(() => server.moves).toHaveLength(1);
  await expect.element(row('renamed.md')).toBeVisible();

  pending.release(() => refused(NAME_TAKEN));

  await expect.element(page.getByText(NAME_TAKEN, { exact: true })).toBeVisible();
  await expect.element(row('source.md')).toBeVisible();
  expect(row('renamed.md').elements()).toHaveLength(0);
});

test('a rename from the tab that gets no answer keeps the row where it was put, says it could not confirm, and the files read again decide', async () => {
  const pending = heldThenUnanswered();
  const server = await openChangeWindow({ move: pending.answer });
  const releaseListings = server.holdListings();

  await renameSourceFromItsTab('renamed.md');
  await expect.poll(() => server.moves).toHaveLength(1);
  await expect.element(row('renamed.md')).toBeVisible();

  pending.release();

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('renamed.md')).toBeVisible();
  expect(row('source.md').elements()).toHaveLength(0);

  releaseListings();

  await expect.element(row('source.md')).toBeVisible();
  expect(row('renamed.md').elements()).toHaveLength(0);
});

test('a new tab that creates a file shows its row before the server answers', async () => {
  const pending = held();
  const server = await openChangeWindow({ create: pending.answer });

  emitCreateUntitledFile({ paneId: 'no-such-pane' });

  await expect.poll(() => server.creates).toEqual(['untitled.md']);
  await expect.element(row('untitled.md')).toBeVisible();

  const listingsAtAnswer = server.listings();
  pending.release(createdUntitled);

  await expect.element(page.getByRole('button', { name: /^untitled(\.md)?$/ })).toBeVisible();
  await expect.poll(() => server.listings()).toBeGreaterThan(listingsAtAnswer);
  await expect.element(row('untitled.md')).toBeVisible();
});

test('a new file the server refuses takes its row away, keeps its tab and says why', async () => {
  const pending = held();
  const server = await openChangeWindow({ create: pending.answer });

  emitCreateUntitledFile({ paneId: 'no-such-pane' });
  await expect.poll(() => server.creates).toHaveLength(1);
  const created = server.creates[0] ?? expect.unreachable();
  await expect.element(row(created)).toBeVisible();

  pending.release(() => forbidden(NO_NEW_PAGES));

  await expect.element(page.getByText(NO_NEW_PAGES, { exact: true }).first()).toBeVisible();
  await expect.element(row(created)).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: tabName(created) })).toBeVisible();
});

test('a new file whose answer is unknown keeps its row and its tab and is sent again', async () => {
  let answers = 0;
  const server = await openChangeWindow({
    create: (body, listed) => {
      answers += 1;
      return answers === 1 ? gatewayTimeout() : createdAt(String(body.path), listed);
    },
  });

  emitCreateUntitledFile({ paneId: 'no-such-pane' });

  await expect.poll(() => server.creates).not.toHaveLength(0);
  const created = server.creates[0] ?? expect.unreachable();
  await expect.element(row(created)).toBeVisible();
  await expect.element(page.getByRole('button', { name: tabName(created) })).toBeVisible();
  expect(page.getByText(PAGE_MAY_EXIST, { exact: true }).elements()).toHaveLength(0);
  await expect.poll(() => server.creates, { timeout: 10_000 }).toEqual([created, created]);
  await expect.element(row(created)).toBeVisible();
  expect(page.getByText(PAGE_MAY_EXIST, { exact: true }).elements()).toHaveLength(0);
});

test('a folder cannot be moved to the trash while a new tab is still creating a page inside it', async () => {
  const pending = held();
  const server = await openChangeWindow({
    create: pending.answer,
    documents: ['source', 'notes/intro'],
  });
  await row('notes').click();
  await row('intro.md').click();
  await expect.poll(() => decodeURIComponent(location.href)).toContain('notes/intro');

  emitCreateUntitledFile({ paneId: 'no-such-pane' });
  await expect.poll(() => server.creates).toHaveLength(1);
  const created = server.creates[0] ?? expect.unreachable();
  expect(created.startsWith('notes/')).toBe(true);

  await row('notes').click({ button: 'right' });
  const trash = page.getByRole('menuitem', { name: 'Move to Trash', exact: true });
  await expect.element(trash).toHaveAttribute('aria-disabled', 'true');
  await userEvent.keyboard('{Escape}');

  pending.release((listed) => createdAt(created, listed));
  await expect
    .poll(() => decodeURIComponent(location.href))
    .toContain(created.replace(/\.md$/, ''));
  await readFilesAgain(server);

  await row('notes').click({ button: 'right' });
  await expect.element(trash).not.toHaveAttribute('aria-disabled', 'true');
});
