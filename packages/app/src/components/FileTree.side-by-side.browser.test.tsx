import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  emitFileTreeMenuActionDelete,
  emitFileTreeMenuActionRename,
} from '@/lib/file-tree-menu-action-events';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import {
  filesListedAt,
  folderItem,
  isWholeBrainListing,
} from '@/test-utils/file-items.test-helper';
import {
  type FileActionFixtureRequest,
  fileDuplicatedAnswer,
  fileMovedAnswer,
  fixtureFileItem,
  fixtureId,
  fixtureLookupAnswer,
  type FileActionFixtureItem as ListedItem,
  parseFileActionRequest,
  parseNamespaceRequest,
} from './file-tree-namespace.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const CHECK_FILES = 'Could not confirm the change. Check Files before trying again.';
const NAME_TAKEN = 'Something with that name already exists.';

type Answer = (
  request: FileActionFixtureRequest,
  listed: ListedItem[],
) => Response | Promise<Response>;

interface SideBySideServer {
  readonly duplicates: Record<string, unknown>[];
  readonly moves: Record<string, unknown>[];
  readonly creates: string[];
}

function refused(title: string): Response {
  const envelope = publicApiErrorEnvelope('CONFLICT', title, undefined, {
    type: 'urn:openknowledge:error:already-exists',
    committed: false,
  });
  return new Response(envelope.body, envelope);
}

type Respond = (listed: ListedItem[], request: FileActionFixtureRequest) => Response;

function held(): { answer: Answer; release: (respond: Respond) => void } {
  const answered = Promise.withResolvers<Respond>();
  onTestFinished(() => answered.resolve(() => refused('test over')));
  return {
    answer: (request, listed) => answered.promise.then((respond) => respond(listed, request)),
    release: answered.resolve,
  };
}

function heldThenUnanswered(): { answer: Answer; release: () => void } {
  const answered = Promise.withResolvers<void>();
  onTestFinished(() => answered.resolve());
  return {
    answer: () =>
      answered.promise.then(() => {
        throw new TypeError('Failed to fetch');
      }),
    release: () => answered.resolve(),
  };
}

function renamedTo(from: string, to: string): Respond {
  return (listed, request) => {
    const at = listed.findIndex((item) => item.id === request.id && item.path === from);
    if (at < 0) throw new Error(`Expected a move of ${from}`);
    listed[at] = fixtureFileItem('document', to, request.id);
    return fileMovedAnswer(request, to);
  };
}

function answerEachMove(answers: readonly Answer[]): Answer {
  let next = 0;
  return (request, listed) => {
    const answer = answers[next];
    next += 1;
    if (answer === undefined) return refused('no answer planned for this move');
    return answer(request, listed);
  };
}

const notAsked: Answer = () => refused('not part of this test');

async function openSideBySideWindow({
  duplicate = notAsked,
  move = notAsked,
  create = () => refused('not part of this test'),
}: {
  readonly duplicate?: Answer;
  readonly move?: Answer;
  readonly create?: () => Response;
}): Promise<SideBySideServer> {
  const listed: ListedItem[] = [
    folderItem('notes', { id: fixtureId('folder', 'notes'), hasChildren: true }),
    fixtureFileItem('document', 'other.md'),
    fixtureFileItem('document', 'source.md'),
    fixtureFileItem('document', 'notes/draft.md'),
  ];
  const server: SideBySideServer = { duplicates: [], moves: [], creates: [] };
  const revision = () => JSON.stringify(listed.map((item) => item.path));
  await openPaneWindow({
    documents: ['source.md', 'other.md'],
    answerRequest: (url, init) => {
      const method = init?.method ?? 'GET';
      const namespace = parseNamespaceRequest(url.href, init);
      if (namespace?.kind === 'children') {
        return Response.json({
          ...filesListedAt(listed, url),
          folderRevision: isWholeBrainListing(url) ? null : revision(),
        });
      }
      if (namespace?.kind === 'revisions') {
        return Response.json({
          items: namespace.folderIds.map((folderId) => ({ folderId, revision: revision() })),
        });
      }
      if (namespace?.kind === 'folder') {
        return Response.json(listed.find((item) => item.id === namespace.folderIds[0]));
      }
      if (method === 'GET' && url.pathname.endsWith('/lookup')) {
        const found = listed.find(
          (item) =>
            url.pathname.endsWith(`/${item.kind}s/lookup`) &&
            item.path === url.searchParams.get('path'),
        );
        return found ? Response.json(found) : fixtureLookupAnswer(url.href, init, () => false);
      }
      const action = parseFileActionRequest(url.href, init);
      const sent = (request: FileActionFixtureRequest) => ({
        kind: request.kind,
        id: request.id,
        ...sentFileChange(init.body),
      });
      if (action?.action === 'duplicate') {
        server.duplicates.push(sent(action));
        return Promise.resolve().then(() => duplicate(action, listed));
      }
      if (action?.action === 'move') {
        server.moves.push(sent(action));
        return Promise.resolve().then(() => move(action, listed));
      }
      if (url.pathname.endsWith('/documents') && method === 'POST') {
        server.creates.push(String(sentFileChange(init.body).path));
        return Promise.resolve().then(create);
      }
      return undefined;
    },
  });
  await expect.element(row('other.md')).toBeVisible();
  return server;
}

function row(name: string) {
  return page.getByRole('treeitem', { name, exact: true });
}

function menuItem(name: string) {
  return page.getByRole('menuitem', { name, exact: true });
}

async function openRowMenu(name: string): Promise<void> {
  await row(name).click({ button: 'right' });
  await expect.element(menuItem('Rename')).toBeVisible();
}

async function renameInline(name: string, nextName: string): Promise<void> {
  await openRowMenu(name);
  await expect.element(menuItem('Rename')).toBeEnabled();
  await menuItem('Rename').click();
  const field = page.getByRole('textbox', { name: `Rename ${name}`, exact: true });
  await field.fill(nextName);
  await userEvent.keyboard('{Enter}');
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

test('while a rename waits for its answer, another page can be duplicated and its request goes out', async () => {
  const pending = held();
  const server = await openSideBySideWindow({ move: pending.answer });

  await renameSourceFromItsTab('renamed.md');
  await expect.poll(() => server.moves).toHaveLength(1);

  await openRowMenu('other.md');
  await expect.element(menuItem('Duplicate')).toBeEnabled();
  await menuItem('Duplicate').click();

  await expect
    .poll(() => server.duplicates)
    .toEqual([{ kind: 'document', id: fixtureId('document', 'other.md') }]);
  pending.release(renamedTo('source.md', 'renamed.md'));
  await expect.element(row('renamed.md')).toBeVisible();
  await expect.element(row('renamed.md')).not.toHaveAttribute('aria-busy');
});

test('while a rename waits for its answer, another page can be renamed inline and its request goes out', async () => {
  const first = held();
  const second = held();
  const server = await openSideBySideWindow({
    move: answerEachMove([first.answer, second.answer]),
  });

  await renameSourceFromItsTab('renamed.md');
  await expect.poll(() => server.moves).toHaveLength(1);

  await renameInline('other.md', 'moved-aside.md');

  await expect.poll(() => server.moves).toHaveLength(2);
  expect(server.moves[1]).toMatchObject({
    kind: 'document',
    id: fixtureId('document', 'other.md'),
    path: 'moved-aside.md',
  });
  second.release(renamedTo('other.md', 'moved-aside.md'));
  first.release(renamedTo('source.md', 'renamed.md'));
  await expect.element(row('moved-aside.md')).toBeVisible();
  await expect.element(row('renamed.md')).toBeVisible();
  await expect.element(row('moved-aside.md')).not.toHaveAttribute('aria-busy');
  await expect.element(row('renamed.md')).not.toHaveAttribute('aria-busy');
});

test('while a duplicate waits for its answer, a new file can be named in a folder and its create goes out', async () => {
  const pending = held();
  const server = await openSideBySideWindow({
    duplicate: pending.answer,
    create: () => Response.json({ documentPath: 'notes/plan.md', path: 'notes/plan.md' }),
  });

  await openRowMenu('source.md');
  await menuItem('Duplicate').click();
  await expect.poll(() => server.duplicates).toHaveLength(1);

  await row('notes').click({ button: 'right' });
  await expect.element(menuItem('New file')).toBeEnabled();
  await menuItem('New file').click();
  const field = page.getByRole('textbox', { name: /^Rename / });
  await field.fill('plan.md');
  await userEvent.keyboard('{Enter}');

  await expect.poll(() => server.creates).toEqual(['notes/plan.md']);
});

test('a row being renamed shows it is busy and offers no other change until its answer arrives', async () => {
  const pending = held();
  const server = await openSideBySideWindow({ move: pending.answer });

  await renameSourceFromItsTab('renamed.md');
  await expect.poll(() => server.moves).toHaveLength(1);

  await expect.element(row('renamed.md')).toHaveAttribute('aria-busy', 'true');
  await expect.element(row('other.md')).not.toHaveAttribute('aria-busy');
  await openRowMenu('renamed.md');
  await expect.element(menuItem('Rename')).toBeDisabled();
  await expect.element(menuItem('Duplicate')).toBeDisabled();
  await userEvent.keyboard('{Escape}');

  pending.release(renamedTo('source.md', 'renamed.md'));

  await expect.element(row('renamed.md')).not.toHaveAttribute('aria-busy');
  await openRowMenu('renamed.md');
  await expect.element(menuItem('Duplicate')).toBeEnabled();
});

test('a refused rename stops showing its row as busy', async () => {
  const pending = held();
  const server = await openSideBySideWindow({ move: pending.answer });

  await renameSourceFromItsTab('renamed.md');
  await expect.poll(() => server.moves).toHaveLength(1);
  await expect.element(row('renamed.md')).toHaveAttribute('aria-busy', 'true');

  pending.release(() => refused(NAME_TAKEN));

  await expect.element(page.getByText(NAME_TAKEN, { exact: true })).toBeVisible();
  await expect.element(row('source.md')).toBeVisible();
  await expect.element(row('source.md')).not.toHaveAttribute('aria-busy');
});

test('a rename that gets no answer stops showing its row as busy once it says it could not confirm', async () => {
  const pending = heldThenUnanswered();
  const server = await openSideBySideWindow({ move: pending.answer });

  await renameSourceFromItsTab('renamed.md');
  await expect.poll(() => server.moves).toHaveLength(1);
  await expect.element(row('renamed.md')).toHaveAttribute('aria-busy', 'true');

  pending.release();

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('renamed.md').or(row('source.md'))).not.toHaveAttribute('aria-busy');
});

test('renaming a page from its tab while it is being duplicated sends the rename once the duplicate is answered', async () => {
  const duplicating = held();
  const server = await openSideBySideWindow({
    duplicate: duplicating.answer,
    move: (request, listed) => renamedTo('source.md', 'renamed.md')(listed, request),
  });

  await openRowMenu('source.md');
  await menuItem('Duplicate').click();
  await expect.poll(() => server.duplicates).toHaveLength(1);
  await userEvent.keyboard('{Escape}');

  await renameSourceFromItsTab('renamed.md');
  await expect.element(row('source.md')).toHaveAttribute('aria-busy', 'true');
  expect(server.moves).toHaveLength(0);
  expect(row('source copy.md').elements()).toHaveLength(0);

  duplicating.release((listed) => {
    listed.push(fixtureFileItem('document', 'source copy.md'));
    return fileDuplicatedAnswer('document', 'source copy.md');
  });

  await expect.element(row('source copy.md')).toBeVisible();
  await expect.poll(() => server.moves).toHaveLength(1);
  await expect.element(row('renamed.md')).toBeVisible();
  await expect.element(row('source copy.md')).toBeVisible();
  await expect.element(row('renamed.md')).not.toHaveAttribute('aria-busy');
});

function focusIsInAnEditor(): boolean {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active?.closest('[contenteditable="true"]') != null;
}

async function renameOpenSourceInline(name: string): Promise<void> {
  await page.getByText('A note in this brain.', { exact: true }).click();
  await expect.poll(focusIsInAnEditor).toBe(true);
  await renameInline('source.md', name);
}

test('renaming the open page in the sidebar alone hands focus back to its editor', async () => {
  const open = held();
  const server = await openSideBySideWindow({ move: open.answer });
  await row('source.md').dblClick();
  await expect.element(page.getByText('A note in this brain.', { exact: true })).toBeVisible();
  await renameOpenSourceInline('renamed.md');
  await expect.poll(() => server.moves).toHaveLength(1);
  open.release(renamedTo('source.md', 'renamed.md'));
  await expect.element(page.getByRole('button', { name: /^renamed(\.md)?$/ })).toBeVisible();
  await expect.poll(focusIsInAnEditor).toBe(true);
});

test.each([
  ['the other rename is confirmed', renamedTo('other.md', 'moved-aside.md')],
  ['the other rename is refused', () => refused(NAME_TAKEN)],
] as const)(
  'renaming the open page while another page is being renamed still hands focus back to its editor when %s',
  async (_ending, otherAnswer) => {
    const other = held();
    const open = held();
    const server = await openSideBySideWindow({
      move: answerEachMove([other.answer, open.answer]),
    });
    await row('source.md').click();
    await expect.element(page.getByText('A note in this brain.', { exact: true })).toBeVisible();

    emitFileTreeMenuActionRename(
      { kind: 'doc', target: 'other.md', documentPath: 'other.md' },
      'moved-aside.md',
    );
    await expect.poll(() => server.moves).toHaveLength(1);
    await renameOpenSourceInline('renamed.md');
    await expect.poll(() => server.moves).toHaveLength(2);
    await expect.element(row('moved-aside.md')).toHaveAttribute('aria-busy', 'true');

    other.release(otherAnswer);
    await expect
      .element(row('other.md').or(row('moved-aside.md')))
      .not.toHaveAttribute('aria-busy');
    open.release(renamedTo('source.md', 'renamed.md'));

    await expect.element(page.getByRole('button', { name: /^renamed(\.md)?$/ })).toBeVisible();
    await expect.poll(focusIsInAnEditor).toBe(true);
  },
);

const STILL_CHANGING = 'This item is still being changed. You can confirm once that is done.';
const MOVED_MEANWHILE =
  'This item was renamed or moved in the meantime. Close this and try again from its new name.';

function deleteConfirmation() {
  const dialog = page.getByRole('alertdialog');
  return {
    dialog,
    confirm: dialog.getByRole('button', { name: /^(Move to Trash|Delete)$/ }),
  };
}

test('a delete asked for a page still being renamed says why it waits, can be cancelled, and can be confirmed once the rename is refused', async () => {
  const pending = held();
  const server = await openSideBySideWindow({ move: pending.answer });

  await renameInline('other.md', 'moved-aside.md');
  await expect.poll(() => server.moves).toHaveLength(1);

  emitFileTreeMenuActionDelete({ kind: 'doc', target: 'other.md', documentPath: 'other.md' });
  const { dialog, confirm } = deleteConfirmation();
  await expect.element(dialog.getByText(STILL_CHANGING, { exact: true })).toBeVisible();
  await expect.element(confirm).toBeDisabled();
  await expect.element(confirm).toHaveAccessibleDescription(STILL_CHANGING);
  await expect.element(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled();
  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();

  emitFileTreeMenuActionDelete({ kind: 'doc', target: 'other.md', documentPath: 'other.md' });
  await expect.element(confirm).toBeDisabled();
  pending.release(() => refused(NAME_TAKEN));
  await expect.element(confirm).toBeEnabled();
  await expect.element(dialog.getByText(STILL_CHANGING, { exact: true })).not.toBeInTheDocument();
});

test('a delete asked for a page still being renamed does not offer to delete the old name once the rename lands', async () => {
  const pending = held();
  const server = await openSideBySideWindow({ move: pending.answer });

  await renameInline('other.md', 'moved-aside.md');
  await expect.poll(() => server.moves).toHaveLength(1);
  emitFileTreeMenuActionDelete({ kind: 'doc', target: 'other.md', documentPath: 'other.md' });
  const { dialog, confirm } = deleteConfirmation();
  await expect.element(confirm).toBeDisabled();

  pending.release(renamedTo('other.md', 'moved-aside.md'));

  await expect.element(dialog.getByText(MOVED_MEANWHILE, { exact: true })).toBeVisible();
  await expect.element(confirm).toBeDisabled();
  await expect.element(confirm).toHaveAccessibleDescription(MOVED_MEANWHILE);
  await expect.element(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled();
});

test('a folder holding a page being renamed shows it is busy until the rename is answered', async () => {
  const pending = held();
  const server = await openSideBySideWindow({ move: pending.answer });

  emitFileTreeMenuActionRename(
    { kind: 'doc', target: 'notes/draft.md', documentPath: 'notes/draft.md' },
    'draft-2.md',
  );
  await expect.poll(() => server.moves).toHaveLength(1);

  await expect.element(row('notes')).toHaveAttribute('aria-busy', 'true');
  await expect.element(row('other.md')).not.toHaveAttribute('aria-busy');

  pending.release(renamedTo('notes/draft.md', 'notes/draft-2.md'));

  await expect.element(row('notes')).not.toHaveAttribute('aria-busy');
});
