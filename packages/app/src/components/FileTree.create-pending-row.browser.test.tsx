import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { FILE_TREE_TAG_NAME } from '@pierre/trees';
import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { sentFileChange } from '@/lib/keyed-file-change.test-helper';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import {
  clickAndFlush,
  framesPassed,
  useControlledTime,
} from '../../tests/foundation/controlled-time.test-helper';
import {
  fileDeletedAnswer,
  fixtureFileItem,
  fixtureLookupAnswer,
  fixtureTrashEntry,
  parseFileActionRequest,
  serveFolderListings,
} from './file-tree-namespace.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const MODIFIED = '2026-11-01T00:00:00.000Z';
const NAME_TAKEN = 'Something with that name already exists.';
const NO_ANSWER = 'Network error — please try again';
const SENDS_OF_A_LOST_CHANGE = 4;

type ListedItem =
  | { readonly kind: 'document'; readonly documentPath: string }
  | { readonly kind: 'folder'; readonly path: string };

type CreateAnswer = (body: { path: string }, listed: ListedItem[]) => Response | Promise<Response>;

interface CreateServer {
  readonly creates: string[];
  readonly folderCreates: string[];
  readonly renames: unknown[];
  readonly deletes: unknown[];
  readonly listings: () => number;
  readonly listed: ListedItem[];
  readonly holdListings: () => () => void;
}

function listingItem(item: ListedItem) {
  return item.kind === 'document'
    ? {
        kind: 'document',
        documentPath: item.documentPath,
        docExt: '.md',
        title: item.documentPath,
        size: 1,
        modified: MODIFIED,
      }
    : { kind: 'folder', path: item.path, size: 0, modified: MODIFIED };
}

function refusal(title: string): Response {
  const envelope = publicApiErrorEnvelope('CONFLICT', title, undefined, {
    type: 'urn:openknowledge:error:already-exists',
    committed: false,
  });
  return new Response(envelope.body, envelope);
}

async function openCreateWindow(
  answerCreate: CreateAnswer,
  {
    answerFolderCreate = answerCreate,
    alsoListed = [],
    trashRetentionDays,
    viewport,
  }: {
    readonly answerFolderCreate?: CreateAnswer;
    readonly alsoListed?: readonly ListedItem[];
    readonly trashRetentionDays?: number;
    readonly viewport?: { readonly width: number; readonly height: number };
  } = {},
): Promise<CreateServer> {
  const listed: ListedItem[] = [
    { kind: 'document', documentPath: 'source.md' },
    { kind: 'folder', path: 'notes' },
    ...alsoListed,
  ];
  let listings = 0;
  let listingHold: Promise<void> | null = null;
  const server: CreateServer = {
    creates: [],
    folderCreates: [],
    renames: [],
    deletes: [],
    listings: () => listings,
    listed,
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
    documents: ['source.md'],
    trashRetentionDays,
    viewport,
    answerRequest: (url, init) => {
      const method = init?.method ?? 'GET';
      const listedFiles = files.answer(url.href, init);
      if (listedFiles !== undefined) return listedFiles;
      if (url.pathname.endsWith('/documents') && method === 'POST') {
        const body: { path: string } = sentFileChange(init.body);
        server.creates.push(body.path);
        return answerCreate(body, listed);
      }
      if (url.pathname.endsWith('/folders') && method === 'POST') {
        const body: { path: string } = sentFileChange(init.body);
        server.folderCreates.push(body.path);
        return answerFolderCreate(body, listed);
      }
      const lookup = fixtureLookupAnswer(url.href, init, (kind, path) =>
        listed.some((item) =>
          item.kind === 'folder'
            ? kind === 'folder' && item.path === path
            : kind === 'document' && item.documentPath === path,
        ),
      );
      if (lookup !== undefined) return lookup;
      const fileAction = parseFileActionRequest(url.href, init);
      if (fileAction?.action === 'move') {
        server.renames.push(fileAction.body);
        return refusal('a sidebar create must not rename');
      }
      if (fileAction?.action === 'delete' && fileAction.kind !== 'symlink') {
        const path = fileAction.path ?? fileAction.id;
        server.deletes.push({ kind: fileAction.kind, path });
        return fileDeletedAnswer(
          fileAction,
          fixtureTrashEntry(fileAction.kind, path, `trash:${path}`),
        );
      }
      return undefined;
    },
  });
  return server;
}

function folderCreated(path: string): Response {
  return Response.json(fixtureFileItem('folder', path), { status: 201 });
}

const created: CreateAnswer = ({ path }, listed) => {
  listed.push({ kind: 'document', documentPath: path });
  return Response.json({ documentPath: path, path });
};

function held(): { answer: CreateAnswer; release: (response: Response) => void } {
  const answered = Promise.withResolvers<Response>();
  onTestFinished(() => answered.resolve(refusal('test over')));
  return { answer: () => answered.promise, release: answered.resolve };
}

function treeRoot(): ShadowRoot | null {
  return document.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot ?? null;
}

function inTree(selector: string): Promise<HTMLElement> {
  return vi.waitUntil(() => treeRoot()?.querySelector<HTMLElement>(selector), {
    timeout: 10_000,
  });
}

function treeScroller(): Promise<HTMLElement> {
  return inTree('[data-file-tree-virtualized-scroll]');
}

async function clickStickyFolderHeader(folder: string): Promise<void> {
  const root = await inTree('[data-file-tree-virtualized-root]');
  await expect.poll(() => root.hasAttribute('data-is-scrolling')).toBe(false);
  await page
    .elementLocator(await treeScroller())
    .locator(`[data-file-tree-sticky-row="true"][data-file-tree-sticky-path="${folder}"]`)
    .click();
}

function nextRenderingUpdate(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

function row(name: string) {
  return page.getByRole('treeitem', { name, exact: true });
}

function nameField(name: string) {
  return page.getByRole('textbox', { name: `Rename ${name}`, exact: true });
}

async function newItemIn(folder: string, item: 'New file' | 'New folder'): Promise<void> {
  await row(folder).click({ button: 'right' });
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}

async function openFolder(folder: string): Promise<void> {
  await row(folder).click();
  await expect.element(row(folder)).toHaveAttribute('aria-expanded', 'true');
}

test('New file shows the row and its name field before any request, then sends one create with the typed name', async () => {
  const pending = held();
  const server = await openCreateWindow(pending.answer);

  await newItemIn('notes', 'New file');

  await expect.element(nameField('Untitled.md')).toBeVisible();
  expect(server.creates).toEqual([]);

  await nameField('Untitled.md').fill('Ideas');
  await userEvent.keyboard('{Enter}');

  await expect.element(row('Ideas.md')).toBeVisible();
  await expect.poll(() => server.creates).toEqual(['notes/Ideas.md']);
  server.listed.push({ kind: 'document', documentPath: 'notes/Ideas.md' });
  pending.release(Response.json({ documentPath: 'notes/Ideas.md', path: 'notes/Ideas.md' }));

  await expect.poll(() => decodeURIComponent(location.href)).toContain('notes/Ideas');
  await expect.element(row('Ideas.md')).toBeVisible();
  expect(server.creates).toEqual(['notes/Ideas.md']);
  expect(server.renames).toEqual([]);
});

test('Escape on a new file name sends nothing and leaves no row', async () => {
  const server = await openCreateWindow(() => refusal('nothing should be sent'));

  await newItemIn('notes', 'New file');
  await expect.element(nameField('Untitled.md')).toBeVisible();
  await userEvent.keyboard('{Escape}');

  await expect.element(row('Untitled.md')).not.toBeInTheDocument();
  expect(server.creates).toEqual([]);
  expect(server.renames).toEqual([]);
});

test('leaving a new file name unchanged and clicking away sends nothing and leaves no row', async () => {
  const server = await openCreateWindow(() => refusal('nothing should be sent'));

  await newItemIn('notes', 'New file');
  await expect.element(nameField('Untitled.md')).toBeVisible();
  await row('source.md').click();

  await expect.element(row('Untitled.md')).not.toBeInTheDocument();
  expect(server.creates).toEqual([]);
});

test('a name the server refuses reopens the name field with the typed name and says why; cancelling removes the row', async () => {
  const server = await openCreateWindow(() => refusal(NAME_TAKEN));

  await newItemIn('notes', 'New file');
  await nameField('Untitled.md').fill('Ideas');
  await userEvent.keyboard('{Enter}');

  await expect.element(page.getByText(NAME_TAKEN, { exact: true })).toBeVisible();
  await expect.element(nameField('Ideas.md')).toHaveValue('Ideas.md');
  expect(server.creates).toEqual(['notes/Ideas.md']);

  await userEvent.keyboard('{Escape}');
  await expect.element(row('Ideas.md')).not.toBeInTheDocument();
  expect(server.creates).toEqual(['notes/Ideas.md']);
});

test('when the create gets no answer the row stays, the sidebar reads the files again, and that read decides', async () => {
  const server = await openCreateWindow(() => {
    throw new TypeError('Failed to fetch');
  });

  await newItemIn('notes', 'New file');
  await nameField('Untitled.md').fill('Ideas');
  const listingsBefore = server.listings();
  const releaseListings = server.holdListings();
  await userEvent.keyboard('{Enter}');

  await expect.element(page.getByText(NO_ANSWER, { exact: true })).toBeVisible();
  await expect.poll(() => server.listings()).toBeGreaterThan(listingsBefore);
  await expect.element(row('Ideas.md')).toBeVisible();
  releaseListings();
  await expect.element(row('Ideas.md')).not.toBeInTheDocument();
  expect(server.creates).toEqual(Array(SENDS_OF_A_LOST_CHANGE).fill('notes/Ideas.md'));
  expect(server.deletes).toEqual([]);
});

test('when the create gets no answer but the file did land, the row stays once the files are read again', async () => {
  const server = await openCreateWindow(({ path }, listed) => {
    listed.push({ kind: 'document', documentPath: path });
    throw new TypeError('Failed to fetch');
  });

  await newItemIn('notes', 'New file');
  await nameField('Untitled.md').fill('Ideas');
  const listingsBefore = server.listings();
  await userEvent.keyboard('{Enter}');

  await expect.element(page.getByText(NO_ANSWER, { exact: true })).toBeVisible();
  await expect.poll(() => server.listings()).toBeGreaterThan(listingsBefore);
  await expect.element(row('Ideas.md')).toBeVisible();
});

test('a server that names the new file differently moves the row to its name', async () => {
  const server = await openCreateWindow(({ path }) => {
    const namedPath = path.replace(/\.md$/, ' 2.md');
    return Response.json({ documentPath: namedPath, path: namedPath });
  });

  await newItemIn('notes', 'New file');
  await nameField('Untitled.md').fill('Ideas');
  await userEvent.keyboard('{Enter}');

  await expect.element(row('Ideas 2.md')).toBeVisible();
  await expect.element(row('Ideas.md')).not.toBeInTheDocument();
  expect(server.creates).toEqual(['notes/Ideas.md']);
});

test('clicking the new folder name leaves it editable without opening a folder tab', async () => {
  const server = await openCreateWindow(created, {
    answerFolderCreate: ({ path }, listed) => {
      listed.push({ kind: 'folder', path });
      return folderCreated(path);
    },
  });
  await row('source.md').dblClick();
  await expect.element(page.getByRole('button', { name: /^source(?:\.md)?$/ })).toBeVisible();

  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  const field = nameField('New Folder');
  await expect.element(field).toHaveValue('New Folder');
  await field.click();

  const folderTab = page.getByRole('button', { name: 'New Folder/', exact: true });
  expect(folderTab.elements()).toHaveLength(0);
  expect(server.folderCreates).toEqual([]);
  await expect.element(field).toHaveValue('New Folder');
  await userEvent.keyboard('{Enter}');

  await expect.element(folderTab).toBeVisible();
  expect(server.folderCreates).toEqual(['New Folder']);
});

test('New folder shows the row and its name field before any request, then sends one create with the typed name', async () => {
  const pending = held();
  const server = await openCreateWindow(() => refusal('a folder create must not create a page'), {
    answerFolderCreate: pending.answer,
  });

  await newItemIn('notes', 'New folder');

  await expect.element(nameField('New Folder')).toBeVisible();
  expect(server.folderCreates).toEqual([]);

  await nameField('New Folder').fill('Plans');
  await userEvent.keyboard('{Enter}');

  await expect.element(row('Plans')).toBeVisible();
  await expect.poll(() => server.folderCreates).toEqual(['notes/Plans']);
  server.listed.push({ kind: 'folder', path: 'notes/Plans' });
  pending.release(folderCreated('notes/Plans'));

  await expect.element(row('Plans')).toBeVisible();
  expect(server.folderCreates).toEqual(['notes/Plans']);
  expect(server.creates).toEqual([]);
  expect(server.renames).toEqual([]);
});

test('a new folder the server made before its answer failed closes its name field and says it may already be created', async () => {
  const server = await openCreateWindow(() => refusal('a folder create must not create a page'), {
    answerFolderCreate: ({ path }, listed) => {
      listed.push({ kind: 'folder', path });
      const envelope = publicApiErrorEnvelope('SERVICE_UNAVAILABLE', 'Storage failed', undefined, {
        reason: 'storage_error',
        committed: true,
      });
      return new Response(envelope.body, envelope);
    },
  });

  await newItemIn('notes', 'New folder');
  await nameField('New Folder').fill('Plans');
  await userEvent.keyboard('{Enter}');

  await expect
    .element(
      page.getByText('Your folder may already be created. Check Files before trying again.', {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect.element(nameField('Plans')).not.toBeInTheDocument();
  await expect.element(row('Plans')).toBeVisible();
  expect(page.getByText('Storage failed', { exact: true }).elements()).toEqual([]);
  expect(server.folderCreates).toEqual(['notes/Plans']);
});

test('a new file named and created with Enter on its default name sends one create for that name', async () => {
  const server = await openCreateWindow(created);

  await newItemIn('notes', 'New file');
  await expect.element(nameField('Untitled.md')).toBeVisible();
  await userEvent.keyboard('{Enter}');

  await expect.poll(() => server.creates).toEqual(['notes/Untitled.md']);
  await expect.element(row('Untitled.md')).toBeVisible();
});

test.for(['mouse', 'pen'] as const)(
  'a %s press in the name field keeps its explanation open',
  async (pointerType) => {
    await openCreateWindow(created);
    await newItemIn('notes', 'New file');
    const field = nameField('Untitled.md');
    await field.fill('Untitled.');
    const { left, top, width, height } = field.element().getBoundingClientRect();
    const at = browserPoint(left + width / 2, top + height / 2);
    const pointer = (type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', point = at) =>
      cdp().send('Input.dispatchMouseEvent', {
        type,
        pointerType,
        ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }),
        ...point,
      });
    const click = new Promise((resolve) => {
      field.element().addEventListener('click', resolve, { once: true });
    });
    const popup = page.getByRole('tooltip');
    await pointer('mouseMoved');
    await expect.element(popup).toHaveAttribute('data-open');
    await pointer('mousePressed');
    await pointer('mouseReleased');
    expect(await click).toHaveProperty('pointerType', pointerType);
    await nextRenderingUpdate();
    expect(popup.element().hasAttribute('data-open')).toBe(true);
    if (pointerType === 'pen') {
      field.element().dispatchEvent(new PointerEvent('pointerleave', { pointerType }));
      await nextRenderingUpdate();
      expect(popup.element().hasAttribute('data-open')).toBe(true);
    }
    const other = row('notes').element().getBoundingClientRect();
    await pointer('mouseMoved', browserPoint(other.left + 20, other.top + other.height / 2));
    await expect.element(popup).not.toBeInTheDocument();
  },
);

test('inline filename feedback stays with the field without shifting the file list', async () => {
  const server = await openCreateWindow(created);
  await newItemIn('notes', 'New file');
  const field = nameField('Untitled.md');
  await expect.element(field).toBeVisible();
  const top = field.element().getBoundingClientRect().top;
  await row('source.md').hover();
  await field.fill('Untitled.');
  await expect.element(field).toHaveAttribute('aria-invalid', 'true');
  expect(field.element().closest('[title]')?.getAttribute('title')).toBeFalsy();
  await expect
    .element(page.getByText(/Remove surrounding spaces or the final dot/))
    .toBeInTheDocument();
  expect(field.element().getBoundingClientRect().top).toBe(top);
  expect(page.getByRole('tooltip').query()).toBeNull();

  await field.hover();
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Can’t end with a dot or space.');
  const popup = page.getByRole('tooltip');
  await expect.element(popup).toHaveAttribute('data-open');
  await Promise.all(
    popup
      .element()
      .getAnimations()
      .map((animation) => animation.finished),
  );
  const inputBox = field.element().getBoundingClientRect();
  const popupBox = popup.element().getBoundingClientRect();
  const gap = browserPoint(inputBox.right - 8, (inputBox.bottom + popupBox.top) / 2);
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...gap });
  await nextRenderingUpdate();
  expect(popup.element().hasAttribute('data-open')).toBe(true);
  await popup.hover();
  await nextRenderingUpdate();
  expect(popup.element().hasAttribute('data-open')).toBe(true);
  expect(field.element().getBoundingClientRect().top).toBe(top);
  await row('notes').hover();
  await expect.element(popup).not.toBeInTheDocument();
  await field.fill('Plan');
  await inTree('[data-rename-feedback="info"]');
  expect(popup.query()).toBeNull();
  await userEvent.keyboard(' ');
  await expect.element(field).toHaveAccessibleDescription(/Save as .*Plan.md/);
  await expect.element(page.getByRole('tooltip')).toHaveTextContent('Save as “notes/Plan.md”');
  await userEvent.keyboard('{Escape}');
  await expect.element(popup).not.toBeInTheDocument();
  expect(treeRoot()?.activeElement).toBe(field.element());
  await expect.element(field).toHaveValue('Plan ');
  await field.fill('Plan.md');
  expect(field.element().getBoundingClientRect().top).toBe(top);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => server.creates).toEqual(['notes/Plan.md']);
});

test('a hidden folder warning allows the typed name to be submitted', async () => {
  const server = await openCreateWindow(created, {
    answerFolderCreate: ({ path }, listed) => {
      listed.push({ kind: 'folder', path });
      return folderCreated(path);
    },
  });
  await newItemIn('notes', 'New folder');
  const field = nameField('New Folder');
  await expect.element(field).toBeVisible();
  const top = field.element().getBoundingClientRect().top;
  await row('notes').hover();
  await userEvent.keyboard('.drafts');
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Will be hidden from this list.');
  expect(field.element().getBoundingClientRect().top).toBe(top);
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  expect(treeRoot()?.activeElement).toBe(field.element());
  await expect.element(field).toHaveValue('.drafts');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => server.folderCreates).toEqual(['notes/.drafts']);
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
});

test('a reserved name keeps the field open until a valid name is submitted', async () => {
  const server = await openCreateWindow(created);
  await newItemIn('notes', 'New file');
  const field = nameField('Untitled.md');
  await field.fill('CON.md');
  await userEvent.keyboard('{Enter}');
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Windows reserves “CON.md”. Choose another name.');
  await expect.element(field).toHaveValue('CON.md');
  await expect.element(field).toHaveAttribute('aria-invalid', 'true');
  expect(server.creates).toEqual([]);

  await field.fill(' .private ');
  await expect.element(field).toHaveAccessibleDescription(/hidden by default.*Show hidden files/);
  await field.hover();
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Will be hidden from this list.');
  await expect.element(field).not.toHaveAttribute('aria-invalid', 'true');
  await field.fill('plan.md');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => server.creates).toEqual(['notes/plan.md']);
});

test('canceling rename clears its hint and keeps a legacy path in the row title', async () => {
  await openCreateWindow(created, {
    alsoListed: [{ kind: 'document', documentPath: 'notes/what?.md' }],
  });
  await openFolder('notes');
  const legacy = row('what?.md');
  await expect.element(legacy).toHaveAttribute('title', 'notes/what?.md');
  await legacy.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const field = nameField('what?.md');
  await field.fill('CON.md');
  await expect.element(field).toHaveAccessibleDescription(/Windows reserves/);
  await field.hover();
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Windows reserves “CON.md”. Choose another name.');
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  expect(treeRoot()?.activeElement).toBe(field.element());
  await expect.element(field).toHaveValue('CON.md');
  await userEvent.keyboard('{Escape}');
  await expect.element(nameField('what?.md')).not.toBeInTheDocument();
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  await expect.element(page.getByText(/Windows reserves/)).not.toBeInTheDocument();
  await expect.element(legacy).toHaveAttribute('title', 'notes/what?.md');
});

test('a name already used in the folder keeps the name field open, says so and sends nothing', async () => {
  const server = await openCreateWindow(created, {
    alsoListed: [{ kind: 'document', documentPath: 'notes/plan.md' }],
  });

  await newItemIn('notes', 'New file');
  await expect.element(row('plan.md')).toBeVisible();
  await nameField('Untitled.md').fill('plan.md');
  await userEvent.keyboard('{Enter}');

  await expect.element(page.getByText(/already exists/)).toBeVisible();
  await expect.element(nameField('Untitled.md')).toBeVisible();
  expect(server.creates).toEqual([]);
});

const TALL_NOTES_DOCUMENTS: readonly ListedItem[] = Array.from({ length: 40 }, (_, index) => ({
  kind: 'document' as const,
  documentPath: `notes/a-${String(index).padStart(2, '0')}.md`,
}));

const TALL_NOTES_WINDOW = {
  viewport: { width: 1600, height: 480 },
  alsoListed: TALL_NOTES_DOCUMENTS,
};

function nameFieldShown(name: string, scroller: HTMLElement): boolean {
  const field = treeRoot()?.querySelector<HTMLElement>(
    `[data-item-rename-input][aria-label="Rename ${name}"]`,
  );
  if (field == null || field.closest('[inert], [data-item-parked]') !== null) return false;
  const box = field.getBoundingClientRect();
  const pane = scroller.getBoundingClientRect();
  return box.top >= pane.top && box.bottom <= pane.bottom;
}

async function settledScrollTop(scroller: HTMLElement): Promise<number> {
  const root = await inTree('[data-file-tree-virtualized-root]');
  await expect.poll(() => root.hasAttribute('data-is-scrolling')).toBe(false);
  await nextRenderingUpdate();
  await nextRenderingUpdate();
  return scroller.scrollTop;
}

test('a wheel over the Files tree while a new file is being named scrolls the tree, keeps the name, and the next key brings the name field back into view', async () => {
  const server = await openCreateWindow(created, TALL_NOTES_WINDOW);

  await newItemIn('notes', 'New file');
  await expect.element(nameField('Untitled.md')).toBeInViewport();
  const scroller = await treeScroller();
  const before = await settledScrollTop(scroller);
  expect(before).toBeGreaterThan(0);

  await userEvent.wheel(scroller, { delta: { y: -2000 } });
  const scrolledAway = await settledScrollTop(scroller);
  expect(scrolledAway).toBeLessThan(before);
  expect(nameFieldShown('Untitled.md', scroller)).toBe(false);
  expect(server.creates).toEqual([]);

  await userEvent.keyboard('Ideas');
  await expect.poll(() => nameFieldShown('Untitled.md', scroller)).toBe(true);
  await expect.element(nameField('Untitled.md')).toHaveValue('Ideas.md');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => server.creates).toEqual(['notes/Ideas.md']);
});

test('a wheel over the Files tree while a file is being renamed scrolls its row under the sticky folder, and the next key brings the name field back with the typed text', async () => {
  const server = await openCreateWindow(created, TALL_NOTES_WINDOW);

  await openFolder('notes');
  await row('a-05.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await expect.element(nameField('a-05.md')).toBeInViewport();
  const scroller = await treeScroller();

  await userEvent.wheel(scroller, { delta: { y: 2000 } });
  const scrolledAway = await settledScrollTop(scroller);
  expect(scrolledAway).toBeGreaterThan(0);
  expect(nameFieldShown('a-05.md', scroller)).toBe(false);

  await userEvent.keyboard('b');
  await expect.poll(() => nameFieldShown('a-05.md', scroller)).toBe(true);
  await expect.element(nameField('a-05.md')).toHaveValue('b.md');
  await userEvent.keyboard('{Escape}');
  await expect.element(nameField('a-05.md')).not.toBeInTheDocument();
  expect(server.renames).toEqual([]);
});

const TALL_ROOT_DOCUMENTS: readonly ListedItem[] = Array.from({ length: 40 }, (_, index) => ({
  kind: 'document' as const,
  documentPath: `z-${String(index).padStart(2, '0')}.md`,
}));

test('Rename from the app menu on the open document, while the Files tree is scrolled away from its focused row and focus is outside the tree, shows the name field before any key', async () => {
  const server = await openCreateWindow(created, {
    viewport: TALL_NOTES_WINDOW.viewport,
    alsoListed: TALL_ROOT_DOCUMENTS,
  });

  await row('source.md').dblClick();
  const sourceTab = page.getByRole('button', { name: /^source(?:\.md)?$/ });
  await expect.element(sourceTab).toBeVisible();
  await sourceTab.click();
  await expect.poll(() => treeRoot()?.activeElement ?? null).toBeNull();
  const scroller = await treeScroller();
  await userEvent.wheel(scroller, { delta: { y: 2000 } });
  expect(await settledScrollTop(scroller)).toBeGreaterThan(0);
  expect(
    treeRoot()?.querySelector(
      '[data-type="item"][data-item-path="source.md"]:not([data-item-parked])',
    ),
  ).toBeNull();

  emitLocalMenuAction('rename');

  await expect.poll(() => nameFieldShown('source.md', scroller)).toBe(true);
  await expect.element(nameField('source.md')).toHaveValue('source.md');
  await userEvent.keyboard('{Escape}');
  await expect.element(nameField('source.md')).not.toBeInTheDocument();
  expect(server.renames).toEqual([]);
});

test('Enter on a new file name already used, while its field is scrolled out of view, says so and brings the reopened field back into view', async () => {
  const server = await openCreateWindow(created, {
    ...TALL_NOTES_WINDOW,
    alsoListed: [{ kind: 'document', documentPath: 'notes/plan.md' }, ...TALL_NOTES_DOCUMENTS],
  });

  await newItemIn('notes', 'New file');
  await nameField('Untitled.md').fill('plan.md');
  const scroller = await treeScroller();
  const before = await settledScrollTop(scroller);
  await userEvent.wheel(scroller, { delta: { y: -2000 } });
  expect(await settledScrollTop(scroller)).toBeLessThan(before);
  expect(nameFieldShown('Untitled.md', scroller)).toBe(false);

  await userEvent.keyboard('{Enter}');

  await expect.element(page.getByText(/already exists/).first()).toBeVisible();
  await expect.poll(() => nameFieldShown('Untitled.md', scroller)).toBe(true);
  expect(server.creates).toEqual([]);
});

test('clicking the sticky folder header while a new file below it keeps its suggested name leaves the focused name field where it is and opens nothing', async () => {
  const server = await openCreateWindow(created, TALL_NOTES_WINDOW);

  await newItemIn('notes', 'New file');
  await expect.element(nameField('Untitled.md')).toBeInViewport();
  const scroller = await treeScroller();
  const before = scroller.scrollTop;
  const routeBefore = window.location.hash;
  await clickStickyFolderHeader('notes/');
  await nextRenderingUpdate();
  await nextRenderingUpdate();

  await expect.element(nameField('Untitled.md')).toBeInViewport();
  expect(scroller.scrollTop).toBe(before);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.location.hash).toBe(routeBefore);
  await expect
    .poll(() => treeRoot()?.activeElement?.matches('[data-item-rename-input]') ?? false)
    .toBe(true);
  expect(server.creates).toEqual([]);
});

test.for([
  { scenario: 'in a tall folder', documents: TALL_NOTES_DOCUMENTS, moveCaret: false },
  {
    scenario: 'with the row just below the viewport',
    documents: TALL_NOTES_DOCUMENTS.slice(0, 16),
    moveCaret: false,
  },
  { scenario: 'after moving the caret', documents: TALL_NOTES_DOCUMENTS, moveCaret: true },
])(
  'a click on the sticky folder header during the new file reveal keeps the name field open $scenario',
  async ({ documents, moveCaret }, { signal }) => {
    const server = await openCreateWindow(created, { ...TALL_NOTES_WINDOW, alsoListed: documents });
    await row('notes').click({ button: 'right' });
    const newFile = page.getByRole('menuitem', { name: 'New file', exact: true });
    await expect.element(newFile).toBeVisible();
    const menuItem = newFile.element();
    if (!(menuItem instanceof HTMLElement))
      throw new Error('New file menu item is not interactive');

    const scroller = await treeScroller();
    const root = await inTree('[data-file-tree-virtualized-root]');
    let revealed = false;
    scroller.addEventListener(
      'scroll',
      () => {
        revealed = true;
      },
      { once: true, signal },
    );
    useControlledTime();
    try {
      await clickAndFlush(menuItem);
      await framesPassed(signal);
      expect(revealed, 'New file should scroll the name field into view').toBe(true);

      const header = page
        .elementLocator(scroller)
        .locator('[data-file-tree-sticky-row="true"][data-file-tree-sticky-path="notes/"]')
        .element();
      const field = nameField('Untitled.md').element();
      expect(header.checkVisibility({ visibilityProperty: true })).toBe(true);
      expect(nameFieldShown('Untitled.md', scroller)).toBe(true);
      expect(root.hasAttribute('data-is-scrolling')).toBe(true);
      if (moveCaret) {
        await userEvent.keyboard('{ArrowRight}');
      }
      const routeBefore = window.location.hash;
      const frame = window.frameElement;
      if (frame === null) throw new Error('Missing browser test iframe');
      const frameBox = frame.getBoundingClientRect();
      const scale = frameBox.width / window.innerWidth;
      const box = header.getBoundingClientRect();
      const x = frameBox.left + scale * (box.left + box.width / 2);
      const y = frameBox.top + scale * (box.top + box.height / 2);

      const clicks: Array<{ trusted: boolean; scrolling: boolean; reachedHeader: boolean }> = [];
      scroller.addEventListener(
        'click',
        (event) => {
          clicks.push({
            trusted: event.isTrusted,
            scrolling: root.hasAttribute('data-is-scrolling'),
            reachedHeader: event.composedPath().includes(header),
          });
        },
        { capture: true, once: true, signal },
      );
      for (const type of ['mousePressed', 'mouseReleased'] as const) {
        await cdp().send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      }
      expect.soft(clicks).toEqual([{ trusted: true, scrolling: true, reachedHeader: true }]);

      vi.runOnlyPendingTimers();
      await framesPassed(signal);
      expect.soft(treeRoot()?.activeElement).toBe(field);
      expect.soft(nameFieldShown('Untitled.md', scroller)).toBe(true);
      expect(window.location.hash).toBe(routeBefore);
      expect(server.creates).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  },
);

test('clicking the folder while a new file in it has a name already used keeps the folder open and the name field reachable', async () => {
  const server = await openCreateWindow(created, {
    alsoListed: [{ kind: 'document', documentPath: 'notes/plan.md' }],
  });

  await newItemIn('notes', 'New file');
  await nameField('Untitled.md').fill('plan.md');
  await row('notes').click();

  await expect.element(page.getByText(/already exists/).first()).toBeVisible();
  await expect.element(nameField('Untitled.md')).toBeVisible();
  await expect.element(row('notes')).toHaveAttribute('aria-expanded', 'true');
  expect(server.creates).toEqual([]);
});

test('clicking the sticky folder header while a new file below it has a name already used keeps the folder open and the name field reachable', async () => {
  const server = await openCreateWindow(created, {
    ...TALL_NOTES_WINDOW,
    alsoListed: [{ kind: 'document', documentPath: 'notes/plan.md' }, ...TALL_NOTES_DOCUMENTS],
  });

  await newItemIn('notes', 'New file');
  await nameField('Untitled.md').fill('plan.md');
  await clickStickyFolderHeader('notes/');

  await expect.element(page.getByText(/already exists/).first()).toBeVisible();
  await expect.element(nameField('Untitled.md')).toBeVisible();
  await expect.element(row('plan.md')).toBeVisible();
  expect(server.creates).toEqual([]);
});

const SKIPPED_ONE = '1 item is still being created and was not deleted.';

async function holdUnconfirmedCreate(name: string): Promise<CreateServer> {
  const server = await openCreateWindow(() => {
    throw new TypeError('Failed to fetch');
  });
  await newItemIn('notes', 'New file');
  await nameField('Untitled.md').fill(name);
  const listingsBefore = server.listings();
  server.holdListings();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => server.listings()).toBeGreaterThan(listingsBefore);
  await expect.element(row(`${name}.md`)).toBeVisible();
  return server;
}

test('a row whose create got no answer offers no actions while the files are read again', async () => {
  const server = await holdUnconfirmedCreate('Ideas');

  await row('Ideas.md').click({ button: 'right' });
  await expect
    .element(page.getByRole('menuitem', { name: 'Move to Trash', exact: true }))
    .toHaveAttribute('aria-disabled', 'true');
  await userEvent.keyboard('{Escape}');
  await row('Ideas.md').click();
  await expect.element(row('Ideas.md')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Delete}');

  await expect.element(page.getByText(SKIPPED_ONE, { exact: true })).toBeVisible();
  expect(page.getByRole('alertdialog').elements()).toHaveLength(0);
  expect(server.deletes).toEqual([]);
  await expect.element(row('Ideas.md')).toBeVisible();
});

test('F2 on a row whose create got no answer starts no rename, while F2 on a listed row does', async () => {
  const server = await holdUnconfirmedCreate('Ideas');

  await row('Ideas.md').click();
  await expect.element(row('Ideas.md')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{F2}');
  await userEvent.keyboard('Renamed{Enter}{Escape}');
  await row('notes').click();
  await userEvent.keyboard('{F2}');

  await expect.element(nameField('notes')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  expect(server.renames).toEqual([]);
});

test('deleting a selection that includes a row whose create got no answer deletes the rest and says what it left', async () => {
  const server = await holdUnconfirmedCreate('Ideas');

  await row('source.md').click();
  await row('Ideas.md').click({ modifiers: ['ControlOrMeta'] });
  await expect.element(row('source.md')).toHaveAttribute('aria-selected', 'true');
  await expect.element(row('Ideas.md')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Delete}');

  await expect.element(page.getByText(SKIPPED_ONE, { exact: true })).toBeVisible();
  const dialog = page.getByRole('alertdialog', { name: 'Move source.md to the Trash' });
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();

  await expect.poll(() => server.deletes).toEqual([{ kind: 'document', path: 'source.md' }]);
  await expect.element(row('Ideas.md')).toBeVisible();
});

async function emptySidebar(server: CreateServer): Promise<void> {
  await row('source.md').click();
  await row('notes').click({ modifiers: ['ControlOrMeta'] });
  await userEvent.keyboard('{Delete}');
  server.listed.splice(0);
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();
  await expect
    .element(page.getByRole('button', { name: 'Create your first file', exact: true }))
    .toBeVisible();
}

test('a name the server refuses for the first file of an empty sidebar reopens the name field with the typed name', async () => {
  const server = await openCreateWindow(() => refusal(NAME_TAKEN));
  await emptySidebar(server);

  await page.getByRole('button', { name: 'Create your first file', exact: true }).click();
  await nameField('Untitled.md').fill('Ideas');
  await userEvent.keyboard('{Enter}');

  await expect.element(page.getByText(NAME_TAKEN, { exact: true })).toBeVisible();
  await expect.element(nameField('Ideas.md')).toHaveValue('Ideas.md');
  expect(server.creates).toEqual(['Ideas.md']);
});

test('when the first file of an empty sidebar gets no answer the row stays while the files are read again', async () => {
  const server = await openCreateWindow(() => {
    throw new TypeError('Failed to fetch');
  });
  await emptySidebar(server);

  await page.getByRole('button', { name: 'Create your first file', exact: true }).click();
  await nameField('Untitled.md').fill('Ideas');
  const listingsBefore = server.listings();
  const releaseListings = server.holdListings();
  await userEvent.keyboard('{Enter}');

  await expect.element(page.getByText(NO_ANSWER, { exact: true })).toBeVisible();
  await expect.poll(() => server.listings()).toBeGreaterThan(listingsBefore);
  await expect.element(row('Ideas.md')).toBeVisible();
  releaseListings();
  await expect.element(row('Ideas.md')).not.toBeInTheDocument();
  expect(server.creates).toEqual(Array(SENDS_OF_A_LOST_CHANGE).fill('Ideas.md'));
});

test('a create that got no answer does not hold up undoing an earlier create', async () => {
  let answered = 0;
  const server = await openCreateWindow(
    (body, listed) => {
      answered += 1;
      if (answered > 1) throw new TypeError('Failed to fetch');
      return created(body, listed);
    },
    { trashRetentionDays: 30 },
  );

  await row('notes').click({ button: 'right' });
  await expect
    .element(page.getByRole('menuitem', { name: 'Move to Trash', exact: true }))
    .toBeVisible();
  await page.getByRole('menuitem', { name: 'New file', exact: true }).click();
  await nameField('Untitled.md').fill('Alpha');
  await userEvent.keyboard('{Enter}');
  await expect.element(row('Alpha.md')).toBeVisible();
  await expect.poll(() => decodeURIComponent(location.href)).toContain('notes/Alpha');

  await newItemIn('notes', 'New file');
  await nameField('Untitled.md').fill('Beta');
  const listingsBefore = server.listings();
  server.holdListings();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => server.listings()).toBeGreaterThan(listingsBefore);
  await row('notes').click();
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');

  await expect.poll(() => server.deletes).toEqual([{ kind: 'document', path: 'notes/Alpha.md' }]);
  expect(server.creates).toEqual([
    'notes/Alpha.md',
    ...Array(SENDS_OF_A_LOST_CHANGE).fill('notes/Beta.md'),
  ]);
});
