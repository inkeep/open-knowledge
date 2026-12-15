import { expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { docTabId, editorTabSessionItem, writeEditorTabSession } from '@/editor/editor-tabs';
import { localBrainScope } from '@/editor/stored-names.test-helper';
import { hashFromStudioDocName } from '@/lib/doc-hash';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import {
  documentItem,
  filesListedAt,
  isFileListRequest,
} from '@/test-utils/file-items.test-helper';
import { type BrainWindowOptions, openBrainWindow } from './brain-window.test-helper';

async function openBrainWindowWithTabs(
  options: Pick<BrainWindowOptions, 'viewport' | 'documents' | 'answerRequest'>,
  openDocuments: readonly string[],
  activeDocument: string,
  textDocuments: readonly string[] = [],
) {
  const brainId = crypto.randomUUID();
  const session = editorTabSessionItem(localBrainScope(brainId));
  onTestFinished(() => {
    session?.remove();
  });
  await openBrainWindow({
    ...options,
    brainId,
    beforeStart() {
      const paneId = 'pane-1';
      writeEditorTabSession(session, {
        updatedAt: null,
        focusedPaneId: paneId,
        panes: [
          {
            id: paneId,
            openTabs: openDocuments.map(docTabId),
            pinnedTabIds: [],
            textTabIds: textDocuments.map(docTabId),
            activeTabId: docTabId(activeDocument),
            size: 100,
          },
        ],
      });
    },
  });
  const tab = page.getByRole('button', { name: `${activeDocument}.md`, exact: true });
  const element = await tab.findElement();
  expect(element.closest('[data-editor-tab-sortable]')?.getAttribute('aria-current')).toBe('page');
  return tab;
}

async function splitOffNeighbor(current: Locator) {
  await page.getByRole('treeitem', { name: 'neighbor.md', exact: true }).dblClick();
  await page.getByRole('button', { name: 'neighbor.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  await current.click();
  await expect
    .element(page.getByRole('region', { name: 'pane 1', exact: true }))
    .toHaveAttribute('aria-current', 'true');
}

test('all thirteen tabs stay in place when Properties hides', async () => {
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const documents = Array.from({ length: 13 }, (_, i) => `chapter-${i + 1}`);
  await openBrainWindow({
    viewport: { width: 1900, height: 900 },
    documents: [...documents, 'neighbor'],
  });
  for (const name of documents) {
    await page.getByRole('treeitem', { name: `${name}.md`, exact: true }).dblClick();
  }
  await splitOffNeighbor(page.getByRole('button', { name: 'chapter-13.md', exact: true }));
  const panel = page.getByRole('button', { name: /^(Show|Hide) panel \(/ });
  if (panel.element().getAttribute('aria-expanded') === 'true') await panel.click();
  const group = page.getByRole('group', { name: 'pane 1 chapter-13' });
  const properties = group.getByRole('button', { name: 'Add properties' });
  await expect.element(properties).toBeVisible();
  const row = group.element().closest('[data-editor-pane-tabs]');
  const scroll = row?.querySelector<HTMLElement>('[data-editor-tab-scroll]');
  if (!scroll) throw new Error('Expected a scrolling tab strip');
  scroll.scrollLeft = scroll.scrollWidth;
  const positions = () =>
    [...scroll.querySelectorAll('[data-editor-tab-sortable]')].map(
      (el) => el.getBoundingClientRect().x,
    );
  const before = positions();
  expect(before).toHaveLength(13);
  expect(scroll.scrollLeft).toBeGreaterThan(0);
  const download = group.getByRole('button', { name: 'Copy page' });
  const mode = group.getByRole('button', { name: 'Markdown editor' });
  const start = download.element().getBoundingClientRect().left;
  const end = mode.element().getBoundingClientRect().right;
  const modifier = primaryModifierKey();
  await userEvent.keyboard(`{${modifier}>}{Alt>}m{/Alt}{/${modifier}}`);
  await expect.element(mode).toHaveAttribute('aria-pressed', 'true');
  await expect.element(properties).not.toBeInTheDocument();
  expect(positions()).toEqual(before);
  expect(download.element().getBoundingClientRect().left).toBeGreaterThan(start);
  expect(mode.element().getBoundingClientRect().right).toBe(end);
});

async function openCrowdedFilePane() {
  const chapters = Array.from({ length: 10 }, (_, i) => `part-${i + 1}`);
  const textDocuments = ['plain.txt', 'settings.json'];
  const documents = [...chapters, ...textDocuments, 'notes'];
  const items = [...documents, 'neighbor'].map((docName) => ({
    kind: 'document',
    docName,
    docExt: docName.includes('.') ? '' : '.md',
    size: 1,
    modified: null,
  }));
  const restored = await openBrainWindowWithTabs(
    {
      viewport: { width: 1900, height: 900 },
      documents: [...documents, 'neighbor'],
      answerRequest: (url) =>
        isFileListRequest(url)
          ? Response.json(
              filesListedAt(
                items.map((item) => documentItem(item.docName + item.docExt, { size: 1 })),
                url,
              ),
            )
          : undefined,
    },
    documents,
    'notes',
    textDocuments,
  );
  await splitOffNeighbor(restored);
  const panel = page.getByRole('button', { name: /^(Show|Hide) panel \(/ });
  if (panel.element().getAttribute('aria-expanded') === 'true') await panel.click();
  const json = page.getByRole('button', { name: 'settings.json', exact: true });
  const plain = page.getByRole('button', { name: 'plain.txt', exact: true });
  const notes = page.getByRole('button', { name: 'notes.md', exact: true });
  const notesGroup = page.getByRole('group', { name: 'pane 1 notes' });
  const download = notesGroup.getByRole('button', { name: 'Copy page' });
  await expect.element(download).toBeVisible();
  const row = download.element().closest<HTMLElement>('[data-editor-pane-tabs]');
  const scroll = row?.querySelector<HTMLElement>('[data-editor-tab-scroll]');
  if (!row || !scroll) throw new Error('Expected a scrolling tab strip');
  scroll.scrollLeft = scroll.scrollWidth;
  expect(scroll.scrollLeft).toBeGreaterThan(0);
  return { download, json, notes, notesGroup, plain, row, scroll };
}

test('a clicked JSON tab stays under the pointer until it leaves, and a keyboard switch settles at once', async () => {
  const { download, json, notes, notesGroup, plain, scroll } = await openCrowdedFilePane();
  const format = page.getByRole('button', { name: 'Format JSON' });
  await json.hover();
  const before = json.element().getBoundingClientRect().left;
  const wide = scroll.clientWidth;
  await json.click();
  await expect.element(format).toBeVisible();
  expect(json.element().getBoundingClientRect().left).toBe(before);
  expect(scroll.clientWidth).toBe(wide);
  await page.getByRole('treeitem', { name: 'settings.json', exact: true }).hover();
  await expect.poll(() => scroll.clientWidth).toBeGreaterThan(wide);
  const narrow = scroll.clientWidth;
  await notes.click();
  await expect.element(notesGroup.getByRole('button', { name: 'More actions' })).toBeVisible();
  await userEvent.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}');
  await expect.element(format).toBeVisible();
  await userEvent.keyboard('{Control>}{Tab}{/Control}');
  await expect.element(download).toBeVisible();
  expect(scroll.clientWidth).toBe(wide);
  await userEvent.keyboard('{Control>}{Shift>}{Tab}{/Shift}{/Control}');
  await expect.element(format).toBeVisible();
  expect(scroll.clientWidth).toBe(narrow);
  await plain.click();
  await expect
    .element(page.getByRole('textbox', { name: /plain.txt.*text editor/i }))
    .toBeVisible();
  expect(format.query()).toBeNull();
  expect(scroll.clientWidth).toBe(narrow);
  await page.getByRole('treeitem', { name: 'plain.txt', exact: true }).hover();
  expect(scroll.clientWidth).toBe(narrow);
  const actionSlot = plain
    .element()
    .closest('[data-editor-pane-tabs]')
    ?.querySelector('[data-pane-action-mount]');
  if (!actionSlot) throw new Error('Missing action allocation');
  const reserved = actionSlot.getBoundingClientRect().width;
  expect(reserved).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'New tab', exact: true }).first().click();
  await expect.element(page.getByRole('button', { name: 'Activate new tab' })).toBeVisible();
  expect(actionSlot.getBoundingClientRect().width).toBe(reserved);
  expect(actionSlot.querySelector('button')).toBeNull();
});

test('the trailing Markdown tab stays under the pointer after resizing a plain text page', async () => {
  const { download, notes, notesGroup, plain, row, scroll } = await openCrowdedFilePane();
  const pane = row.parentElement;
  if (!pane) throw new Error('Expected the split pane');
  const plainEditor = page.getByRole('textbox', { name: /plain.txt.*text editor/i });
  const afterLayout = () =>
    new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
  const resize = async (width: number) => {
    pane.style.maxInlineSize = `${width}px`;
    await expect.poll(() => row.getBoundingClientRect().width).toBe(width);
    await afterLayout();
  };

  await plain.click();
  await expect.element(plainEditor).toBeVisible();
  await plainEditor.hover();
  expect(row.getBoundingClientRect().width).toBeGreaterThan(510);
  await resize(510);
  scroll.scrollLeft = scroll.scrollWidth;
  await notes.hover();
  const rect = notes.element().getBoundingClientRect();
  const point = { x: rect.right - 30, y: rect.top + rect.height / 2 };
  const hitsNotes = () => notes.element().contains(document.elementFromPoint(point.x, point.y));
  expect(hitsNotes()).toBe(true);
  await userEvent.pointer({ keys: '[MouseLeft]', coords: point });
  await expect.element(notesGroup.getByTestId('page-export')).toBeInTheDocument();
  await afterLayout();
  expect(hitsNotes()).toBe(true);

  await page.getByRole('treeitem', { name: 'notes.md', exact: true }).hover();
  await expect.element(download).toBeVisible();
  await plain.click();
  await expect.element(plainEditor).toBeVisible();
  await plainEditor.hover();
  const lastTab = notes.element().closest('[data-editor-tab-sortable]');
  if (!lastTab) throw new Error('Expected the trailing tab');
  for (const width of [270, 210]) {
    await resize(width);
    scroll.scrollLeft = scroll.scrollWidth;
    const last = lastTab.getBoundingClientRect();
    const viewport = scroll.getBoundingClientRect();
    expect(last.left).toBeGreaterThanOrEqual(viewport.left);
    expect(last.right).toBeLessThanOrEqual(viewport.right + 1);
  }
});

const brainSkill = (fields: Record<string, unknown>) => ({
  name: 'review',
  description: null,
  hosts: ['agents'],
  symlinkedHosts: [],
  forks: [],
  filePaths: [],
  size: null,
  unservableReason: null,
  managed: false,
  origin: null,
  modified: false,
  revertable: false,
  plugin: null,
  ...fields,
});
const skillList = (skill: ReturnType<typeof brainSkill>) =>
  Response.json({ items: [skill], nextCursor: null, etag: null, hostAliases: {} });
const importedFrom = (source: string) => ({
  source,
  publisher: null,
  skill: null,
  marketplaceUrl: null,
  importedAt: '2026-11-01T00:00:00Z',
});

test('a growing Studio move makes room, and its shorter result keeps the tabs still', async () => {
  const skillDoc = '.claude/skills/review/SKILL';
  const chapters = Array.from({ length: 12 }, (_, i) => `page-${i + 1}`);
  let pending = Promise.withResolvers<Response>();
  onTestFinished(() => pending.resolve(Response.error()));
  const skill = brainSkill({ path: `${skillDoc}.md`, hosts: ['claude'] });
  const restored = await openBrainWindowWithTabs(
    {
      viewport: { width: 1900, height: 900 },
      documents: [...chapters, skillDoc, 'neighbor'],
      answerRequest(url) {
        if (url.pathname.endsWith('/skills/review/move-to-agents')) return pending.promise;
        if (url.pathname.endsWith('/skills')) return skillList(skill);
      },
    },
    chapters,
    'page-12',
  );
  await splitOffNeighbor(restored);
  window.location.hash = hashFromStudioDocName(skillDoc);
  const move = page.getByRole('button', { name: 'Move to .agents', exact: true });
  await expect.element(move).toBeVisible();
  const row = move.element().closest<HTMLElement>('[data-editor-pane-tabs]');
  const scroll = row?.querySelector<HTMLElement>('[data-editor-tab-scroll]');
  const group = page.getByRole('group', { name: 'pane 1 review' });
  const mount = group.element().parentElement;
  if (!scroll || !row || !mount) throw new Error('Missing skill actions or tab row');
  scroll.scrollLeft = scroll.scrollWidth;
  const positions = () =>
    [...scroll.querySelectorAll('[data-editor-tab-sortable]')].map(
      (el) => el.getBoundingClientRect().x,
    );
  expect(positions()).toHaveLength(13);
  expect(scroll.scrollLeft).toBeGreaterThan(0);
  const idleWidth = mount.getBoundingClientRect().width;
  await move.click();
  await expect.element(page.getByRole('button', { name: 'Moving to .agents' })).toBeVisible();
  await expect.poll(() => mount.getBoundingClientRect().width).toBeGreaterThan(idleWidth);
  const moving = mount.getBoundingClientRect().width;
  const before = positions();
  const refuse = () =>
    Response.json(
      { type: 'urn:openknowledge:error:concurrent-operation', title: 'changed' },
      { status: 409 },
    );
  pending.resolve(refuse());
  await expect.element(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  expect(mount.getBoundingClientRect().width).toBe(moving);
  expect(positions()).toEqual(before);
  const tab = page.getByRole('button', { name: 'page-12.md', exact: true });
  await tab.hover();
  const original = tab.element().getBoundingClientRect().left;
  await tab.click();
  await expect
    .element(
      page
        .getByRole('group', { name: 'pane 1 page-12' })
        .getByRole('button', { name: 'Copy page' }),
    )
    .toBeVisible();
  expect(tab.element().getBoundingClientRect().left).toBe(original);
  expect(mount.getBoundingClientRect().width).toBe(moving);
  await page.getByRole('treeitem', { name: 'page-12.md', exact: true }).hover();
  await expect.poll(() => mount.getBoundingClientRect().width).toBeLessThan(moving);
  const skillTab = page.getByRole('button', { name: 'review', exact: true });
  await skillTab.hover();
  const beforeClick = skillTab.element().getBoundingClientRect();
  const point = {
    x: beforeClick.x + beforeClick.width / 2,
    y: beforeClick.y + beforeClick.height / 2,
  };
  const hitsTab = () => skillTab.element().contains(document.elementFromPoint(point.x, point.y));
  expect(hitsTab()).toBe(true);
  await userEvent.pointer({ keys: '[MouseLeft]', coords: point });
  const retry = group.getByRole('button', { name: 'Try again' });
  const more = group.getByRole('button', { name: 'More actions' });
  await expect.element(group.getByText('Try again', { exact: true })).toBeInTheDocument();
  expect(hitsTab()).toBe(true);
  expect(skillTab.element().getBoundingClientRect().left).toBe(beforeClick.left);
  await more.click();
  const retryItem = page.getByRole('menuitem', { name: 'Try again' });
  await expect.element(retryItem).toBeVisible();
  pending = Promise.withResolvers<Response>();
  await retryItem.click();
  await expect.element(group.getByRole('button', { name: 'Moving to .agents' })).toBeVisible();
  pending.resolve(refuse());
  await expect.element(retry).toBeVisible();
  await expect.element(more).not.toBeInTheDocument();
  const pane = row.parentElement;
  const active = scroll.querySelector('[aria-current="page"]');
  if (!pane || !active) throw new Error('Missing selected skill tab');
  const tabFloor = parseFloat(getComputedStyle(active).minInlineSize);
  const allocate = async (width: number) => {
    pane.style.maxInlineSize = `${width}px`;
    await expect.poll(() => Math.round(row.getBoundingClientRect().width)).toBe(width);
    await expect
      .poll(
        () => mount.getBoundingClientRect().width - group.element().getBoundingClientRect().width,
      )
      .toBeCloseTo(0, 1);
  };
  await allocate(510);
  const needed = Math.ceil(510 - scroll.clientWidth + tabFloor);
  await allocate(needed);
  if (scroll.clientWidth > tabFloor + 1)
    await allocate(Math.ceil(needed - scroll.clientWidth + tabFloor));
  expect(more.query()).toBeNull();
  expect(scroll.clientWidth).toBeGreaterThanOrEqual(tabFloor);
  expect(scroll.clientWidth).toBeLessThanOrEqual(tabFloor + 1);
  pending = Promise.withResolvers<Response>();
  await retry.click();
  await expect.element(more).toBeVisible();
  expect(scroll.clientWidth).toBeGreaterThanOrEqual(tabFloor);
  pending.resolve(refuse());
  await expect.element(retry).toBeVisible();
  await expect.element(more).not.toBeInTheDocument();
});

test('checking for and applying a skill update keeps the tabs in place', async () => {
  const skillDoc = '.agents/skills/review/SKILL';
  const source = 'example/field-kit';
  const chapters = Array.from({ length: 12 }, (_, i) => `chapter-${i + 1}`);
  const check = Promise.withResolvers<void>();
  onTestFinished(() => check.resolve());
  let available = true;
  let checking = false;
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: [...chapters, skillDoc],
    answerRequest: (url) => {
      if (url.pathname.endsWith('/skills/review/upstream')) {
        checking = true;
        return check.promise.then(() =>
          Response.json({
            updateAvailable: available,
            source,
            localBody: null,
            upstreamBody: null,
          }),
        );
      }
      if (url.pathname.endsWith('/skills/review/reimport')) {
        const applied = Response.json({ updated: available, source, warnings: [] });
        available = false;
        return applied;
      }
      if (url.pathname.endsWith('/skills'))
        return skillList(brainSkill({ path: `${skillDoc}.md`, origin: importedFrom(source) }));
    },
  });
  for (const name of chapters) {
    await page.getByRole('treeitem', { name: `${name}.md`, exact: true }).dblClick();
  }
  window.location.hash = hashFromStudioDocName(skillDoc);
  const group = page.getByRole('group', { name: 'pane 1 review' });
  await expect.element(group.getByRole('button', { name: 'New file in this skill' })).toBeVisible();
  await expect.poll(() => checking).toBe(true);
  const row = group.element().closest('[data-editor-pane-tabs]');
  const scroll = row?.querySelector<HTMLElement>('[data-editor-tab-scroll]');
  if (!scroll) throw new Error('Missing skill tab strip');
  scroll.scrollLeft = scroll.scrollWidth;
  const positions = () =>
    [...scroll.querySelectorAll('[data-editor-tab-sortable]')].map(
      (tab) => tab.getBoundingClientRect().x,
    );
  const before = positions();
  expect(before).toHaveLength(13);
  expect(scroll.scrollLeft).toBeGreaterThan(0);
  const width = scroll.clientWidth;
  const update = group.getByRole('button', { name: 'Update', exact: true });
  expect(update.query()).toBeNull();
  check.resolve();
  await expect.element(update).toBeEnabled();
  expect(scroll.clientWidth).toBe(width);
  expect(positions()).toEqual(before);
  await update.click();
  await expect
    .element(page.getByRole('dialog', { name: 'Updated review from example/field-kit' }))
    .toBeVisible();
  await expect.element(group.getByRole('button', { name: /^Updat/ })).not.toBeInTheDocument();
  expect(scroll.clientWidth).toBe(width);
  expect(positions()).toEqual(before);
});

test('an up-to-date imported skill gives its Update room back once the pane resizes', async () => {
  const skillDoc = '.agents/skills/review/SKILL';
  const source = 'example/field-kit';
  let answered = false;
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['notes', skillDoc],
    answerRequest: (url) => {
      if (url.pathname.endsWith('/skills/review/upstream')) {
        answered = true;
        return Response.json({
          updateAvailable: false,
          source,
          localBody: null,
          upstreamBody: null,
        });
      }
      if (url.pathname.endsWith('/skills'))
        return skillList(brainSkill({ path: `${skillDoc}.md`, origin: importedFrom(source) }));
    },
  });
  window.location.hash = hashFromStudioDocName(skillDoc);
  const group = page.getByRole('group', { name: 'pane 1 review' });
  await expect.element(group.getByRole('button', { name: 'New file in this skill' })).toBeVisible();
  await expect.poll(() => answered).toBe(true);
  const row = group.element().closest<HTMLElement>('[data-editor-pane-tabs]');
  const pane = row?.parentElement;
  const mount = group.element().parentElement;
  if (!row || !pane || !mount) throw new Error('Missing skill actions or tab row');
  pane.style.maxInlineSize = '700px';
  await expect.poll(() => Math.round(row.getBoundingClientRect().width)).toBe(700);
  let width = 700;
  await expect
    .poll(() => {
      const spare =
        mount.getBoundingClientRect().width - group.element().getBoundingClientRect().width;
      width = width === 700 ? 701 : 700;
      pane.style.maxInlineSize = `${width}px`;
      return spare;
    })
    .toBeCloseTo(0, 1);
  expect(group.getByRole('button', { name: 'Update', exact: true }).query()).toBeNull();
});
