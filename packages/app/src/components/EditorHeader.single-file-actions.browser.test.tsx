import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { App } from '@/App';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from '@/cloud-web/desktop-window/brain-server-stand-in.test-helper';
import { openDesktopWindow } from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { HANDBOOK_ID, handbook } from '@/cloud-web/settings-search.test-helper';
import { TooltipProvider as BaseTooltipProvider } from '@/components/ui/base-tooltip';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { invalidateChannelResources } from '@/lib/data/resource';
import { hashFromDocPath } from '@/lib/doc-hash';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { routePublicApiRequests } from '@/lib/public-api-client';
import { swapEditorSidebars } from '@/lib/sidebar-side-store';
import { brainServerReadAnswer } from '@/test-utils/brain-server-reads.test-helper';
import { documentItem, filePageAnswer } from '@/test-utils/file-items.test-helper';
import { stubApiRoutes } from '../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  box,
  breadcrumb,
  editorHeader,
  expectWholeTab,
  exportPage,
  markdownMode,
  openShareableCloudPage,
  openStudioSkill,
  pageName,
  panelToggle,
  source,
  splitShareablePane,
} from './editor-header-actions.test-helper';

vi.mock('@/lib/device-skills', async () => {
  const actual = await vi.importActual<typeof import('@/lib/device-skills')>('@/lib/device-skills');
  return { ...actual, machineSkillsHidden: () => false };
});

beforeEach(startPageSessionAfresh);

function afterLayout() {
  return new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

test('a desktop file opened on its own exports from its header and reclaims the toolbar inset', async () => {
  const markdown = 'This is the page opened on its own.';
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
  vi.stubGlobal('__OK_EDITOR_MODE__', 'source');
  onTestFinished(() => vi.unstubAllGlobals());
  serveBrainToThePage({ documents: ['note.md'], WebSocket: brainDocumentSocket(markdown) });
  await openDesktopWindow({
    windowKind: 'lone-file',
    loneFileSession: {
      origin: BRAIN_SERVER,
      documentName: 'note',
      fileName: 'note.md',
      path: '/fixture/note.md',
    },
    prepare: signedOutThisComputer,
    members: { clipboard: { writeText, copyImage: vi.fn() } },
  });

  await expect.element(breadcrumb).toHaveTextContent('note');
  await expect.element(source).toHaveTextContent(markdown);
  await expect.element(exportPage).toBeVisible();
  const scroller = page.getByTestId('editor-scroll-container');
  const { paddingTop, scrollPaddingTop } = getComputedStyle(scroller.element());
  expect({
    exportInHeader: editorHeader.element().contains(exportPage.element()),
    paddingTop,
    scrollPaddingTop,
  }).toEqual({ exportInHeader: true, paddingTop: '0px', scrollPaddingTop: '0px' });
  expect(editorHeader.getByRole('group', { name: 'note' }).element()).toContainElement(
    markdownMode.element(),
  );
  await exportPage.click();
  await page.getByRole('menuitem', { name: 'Copy as Markdown', exact: true }).click();
  expect(writeText.mock.calls).toEqual([[markdown]]);
});

test('a local browser file gives its name priority over folders and keeps actions reachable as it narrows', async () => {
  const title = 'Quarterly roadmap for product launches';
  const folder = 'Planning and cross-team coordination';
  const documentPath = `${folder}/${title}`;
  const markdown = 'Local browser content.';
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  onTestFinished(() => {
    writeText.mockRestore();
  });
  const originalUrl = location.href;
  history.replaceState(null, '', hashFromDocPath(storedDocumentPath(`${documentPath}.md`)));
  onTestFinished(() => {
    history.replaceState(null, '', originalUrl);
    switchBrainScope(getBrainScope());
    vi.unstubAllGlobals();
  });
  await page.viewport(1200, 844);
  const localBrainId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  vi.stubGlobal('WebSocket', brainDocumentSocket(markdown));
  routePublicApiRequests(window, async (_scope, input) => {
    const { pathname } = new URL(input, location.href);
    if (pathname.endsWith('/bootstrap')) return fetch(input);
    if (pathname.endsWith('/files'))
      return filePageAnswer([documentItem(`${documentPath}.md`, { title, size: 22 })]);
    return brainServerReadAnswer(input) ?? new Response(null, { status: 404 });
  });
  stubApiRoutes({
    '/v1/brains/local/bootstrap': () =>
      Response.json({
        collabUrl: 'ws://127.0.0.1:45123/collab',
        singleFile: true,
        runtimeProfile: 'store-backed',
        projectId: localBrainId,
        localIdentity: {
          id: 'person',
          displayName: 'Person',
          displayEmail: 'person@example.test',
          source: 'synthesized',
        },
      }),
  });
  renderWithI18n(
    <TooltipProvider>
      <BaseTooltipProvider>
        <App />
      </BaseTooltipProvider>
    </TooltipProvider>,
  );

  const folderName = breadcrumb.getByCss(`[title="${folder}"]`);
  await expect.element(pageName).toHaveTextContent(title);
  await expect.element(folderName).toBeVisible();
  await expect.element(editorHeader.getByRole('button', { name: 'Add properties' })).toBeVisible();
  const fullNameWidth = box(pageName).width;
  const fullFolderWidth = box(folderName).width;

  await page.viewport(520, 844);
  await expect.poll(() => box(folderName).width).toBeLessThan(fullFolderWidth);
  expect(box(pageName).width).toBeCloseTo(fullNameWidth);

  await page.viewport(400, 844);
  await expect.element(editorHeader.getByRole('button', { name: 'Copy page' })).toBeVisible();
  await expect.poll(() => box(pageName).width).toBeLessThan(fullNameWidth);
  expect(box(pageName).width).toBeGreaterThanOrEqual(128);
  expect(pageName.element()).toHaveAttribute('title', title);
  expect(box(pageName).right).toBeLessThanOrEqual(box(exportPage).left);
  expect(box(exportPage).right).toBeLessThanOrEqual(box(markdownMode).left);
  expect(box(markdownMode).right).toBeLessThanOrEqual(box(panelToggle).left);
  const groupBounds = box(editorHeader.getByRole('group', { name: title, exact: true }));
  const panelBounds = box(panelToggle);
  const dividersBetween = editorHeader
    .getByCss('[data-slot="separator"]')
    .elements()
    .filter((divider) => {
      const { left, right, width, height } = divider.getBoundingClientRect();
      return width > 0 && height > 0 && left >= groupBounds.right && right <= panelBounds.left;
    });
  expect(dividersBetween).toHaveLength(1);

  await page.viewport(272, 844);
  const moreActions = editorHeader.getByRole('button', { name: 'More actions', exact: true });
  await expect.element(moreActions).toBeVisible();
  expect(box(pageName).width).toBeGreaterThanOrEqual(128);
  await moreActions.click();
  await expect.element(page.getByRole('menuitem', { name: 'Add properties' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Copy page', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Copy as Markdown', exact: true }).click();
  expect(writeText.mock.calls).toEqual([[markdown]]);

  await page.viewport(400, 844);
  await expect.element(exportPage).toBeVisible();
  await markdownMode.click();
  await expect.element(source).toHaveTextContent(markdown);
});

test('a Cloud brain member reaches Share first and learns the audience at both tab-row widths', async () => {
  const { group, share } = await openShareableCloudPage();
  expect(group.getByRole('button').elements()[0]).toBe(share.element());
  expect(box(share).right).toBeLessThanOrEqual(
    box(group.getByRole('button', { name: 'Copy page' })).left,
  );
  const newTab = page.getByRole('button', { name: 'New tab', exact: true });
  newTab.element().focus();
  expect(newTab.element()).toHaveFocus();
  await userEvent.tab();
  await expect.element(share).toHaveFocus();
  await userEvent.tab();
  await expect.element(group.getByRole('button', { name: 'Copy page' })).toHaveFocus();
  const tabRow = group.element().closest('[data-editor-pane-tabs]');
  if (tabRow === null) throw new Error('The selected page has no tab row');
  const rowWidth = () => tabRow.getBoundingClientRect().width;
  const cutoff = 40 * Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const wideViewport = window.innerWidth - rowWidth() + cutoff;
  await page.viewport(wideViewport, 900);
  await expect.poll(rowWidth).toBe(cutoff);
  await expect.element(share).toHaveTextContent('Share');
  await share.hover();
  const tooltip = page.getByRole('tooltip');
  await expect.element(tooltip).toHaveTextContent('Everyone in Acme');

  await page.viewport(wideViewport - 1, 900);
  await expect.poll(rowWidth).toBe(cutoff - 1);
  await expect.poll(() => share.element().textContent).toBe('');
  await share.hover();
  await expect.element(tooltip).toHaveTextContent('Share · Everyone in Acme');
});

test('open tabs stay in place when a Cloud permission refresh removes Share', async () => {
  const chapters = Array.from({ length: 12 }, (_, index) => `chapter-${index + 1}`);
  const { fake } = await openShareableCloudPage({
    additionalPages: chapters,
    brain: { ...handbook('editor'), audience: 'restricted' },
  });
  for (const name of chapters) {
    await page.getByRole('treeitem', { name: `${name}.md`, exact: true }).dblClick();
  }
  const group = page.getByRole('group', { name: 'pane 1 chapter-12', exact: true });
  const share = group.getByRole('button', { name: /^Share(?:\.|$)/ });
  const download = group.getByRole('button', { name: 'Copy page', exact: true });
  await expect.element(share).toBeVisible();
  await expect.element(download).toBeVisible();
  const row = group.element().closest('[data-editor-pane-tabs]');
  const scroll = row?.querySelector<HTMLElement>('[data-editor-tab-scroll]');
  if (!row || !scroll) throw new Error('The selected page needs a scrolling tab row');
  const positions = () =>
    [...scroll.querySelectorAll('[data-editor-tab-sortable]')].map(
      (tab) => tab.getBoundingClientRect().left,
    );
  scroll.scrollLeft = scroll.scrollWidth;
  const before = positions();
  const rowWidth = row.getBoundingClientRect().width;
  expect(before).toHaveLength(13);
  expect(scroll.scrollLeft).toBeGreaterThan(0);

  fake.setBrainRole(HANDBOOK_ID, 'viewer');
  invalidateChannelResources(['project-authorization']);
  await expect.element(share).not.toBeInTheDocument();
  await expect.element(download).toBeVisible();
  await afterLayout();
  expect(row.getBoundingClientRect().width).toBe(rowWidth);
  expect(positions()).toEqual(before);
});

test('a tight pane hands keyboard focus to More actions and opens Share from its menu', async () => {
  const { group, share } = await openShareableCloudPage();
  const row = group.element().closest('[data-editor-pane-tabs]');
  if (!row) throw new Error('The page needs a tab row');
  const pane = row.parentElement;
  if (!pane) throw new Error('The row needs a pane');
  (share.element() as HTMLElement).focus();
  pane.style.maxInlineSize = '242px';
  await expect.poll(() => Math.round(row.getBoundingClientRect().width)).toBe(242);
  const more = group.getByRole('button', { name: 'More actions' });
  await expect.element(more).toHaveFocus();
  const active = row.querySelector('[aria-current="page"][data-editor-tab-sortable]');
  const scroller = row.querySelector('[data-editor-tab-scroll]');
  if (!active || !scroller) throw new Error('Missing active tab or scroller');
  const tabBox = active.getBoundingClientRect();
  const viewport = scroller.getBoundingClientRect();
  expect(viewport.width).toBeLessThan(tabBox.width);
  expect(
    Math.min(tabBox.right, viewport.right) - Math.max(tabBox.left, viewport.left),
  ).toBeGreaterThan(0);
  expect(share.query()).toBeNull();
  await userEvent.keyboard('{Enter}');
  const menu = page.getByRole('menu');
  const sharing = menu.getByRole('menuitem', { name: 'Share. Everyone in Acme' });
  await expect.element(sharing).toBeVisible();
  await expect
    .element(menu.getByRole('menuitemcheckbox', { name: 'Markdown editor' }))
    .not.toBeChecked();
  await sharing.click();
  const dialog = page.getByRole('dialog');
  await expect.element(dialog.getByRole('region', { name: 'Workspace access' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(more).toHaveFocus();
  await userEvent.keyboard(' ');
  await expect.element(sharing).toBeVisible();
  pane.style.removeProperty('max-inline-size');
  await expect.poll(() => row.getBoundingClientRect().width).toBeGreaterThan(640);
  await afterLayout();
  expect(sharing.element()).toBeVisible();
  expect(share.query()).toBeNull();
  await userEvent.keyboard('{Escape}');
  await expect.element(share).toBeVisible();
});

test('a split Markdown pane keeps one whole tab and only folds the actions that need more room', async () => {
  const { group, row, allocate } = await splitShareablePane();
  const more = group.getByRole('button', { name: 'More actions' });
  const download = group.getByRole('button', { name: 'Copy page' });
  const properties = group.getByRole('button', { name: 'Add properties' });
  const mode = group.getByRole('button', { name: 'Markdown editor' });
  const share = group.getByRole('button', { name: /^Share/ });
  await expect.element(download).toBeVisible();
  expect(more.query()).toBeNull();
  expect(matchMedia('(pointer: fine)').matches).toBe(true);
  expect(group.getByRole('button', { name: 'Find and replace', exact: true }).query()).toBeNull();
  for (const width of [767, 544, 416, 383, 320]) {
    await allocate(width);
    await expect.element(group).toSatisfy(() => {
      if (width === 320) {
        expect(more.element()).toBeVisible();
        expect(download.query()).toBeNull();
        expect(properties.query()).toBeNull();
      } else {
        expect(download.element()).toBeVisible();
        expect(properties.element()).toBeVisible();
        expect(more.query()).toBeNull();
      }
      expect(share.element()).toBeVisible();
      expect(mode.element()).toBeVisible();
      return true;
    });
    await expectWholeTab(row);
  }
  const add = row.querySelector<HTMLElement>('[data-testid="editor-new-tab-button"]');
  if (!add) throw new Error('Missing New tab');
  const buttonBox = add.getBoundingClientRect();
  const gapCenter = (buttonBox.right + group.element().getBoundingClientRect().left) / 2;
  await userEvent.pointer({
    keys: '[MouseRight]',
    coords: { x: gapCenter, y: buttonBox.y + buttonBox.height / 2 },
  });
  await page.getByRole('menuitem', { name: 'Swap file sidebar and document panel' }).click();
  onTestFinished(() => swapEditorSidebars());
  const files = row.querySelector('[data-file-list-toggle]');
  if (!files) throw new Error('The trailing pane has no Files toggle after swapping sidebars');
  await allocate(320);
  await expect.element(more).toBeVisible();
  await expectWholeTab(row);
  expect(group.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    files.getBoundingClientRect().left,
  );
});

test('Studio folds New file before Move and keeps the level and Share word when they fit', async () => {
  const { allocate, row } = await splitShareablePane();
  await openStudioSkill();
  const studio = page.getByRole('group', { name: 'pane 2 review' });
  const level = studio.getByRole('combobox', { name: 'Level' });
  const move = studio.getByRole('button', { name: 'Move to .agents' });
  const more = studio.getByRole('button', { name: 'More actions' });
  const newFile = studio.getByRole('button', { name: 'New file in this skill' });
  await expect.element(level).toBeVisible();
  await expect.element(newFile).toBeVisible();
  await allocate(640);
  await expect.element(studio.getByRole('button', { name: /^Share/ })).toHaveTextContent('Share');
  await expect.element(more).toBeVisible();
  await expect.element(level).toBeVisible();
  expect(move.element()).toBeVisible();
  await expectWholeTab(row);
  expect(newFile.query()).toBeNull();
  await more.click();
  await expect
    .element(page.getByRole('menuitem', { name: 'New file in this skill' }))
    .toBeVisible();
  await userEvent.keyboard('{Escape}');
  await allocate(544);
  await expect.element(more).toBeVisible();
  await expect.element(move).not.toBeInTheDocument();
  expect(level.element().textContent?.toLowerCase()).toContain('brain');
  await expectWholeTab(row);
  expect(studio.getByRole('button', { name: 'Add properties' }).element()).toBeVisible();
  await more.click();
  await expect.element(page.getByRole('menuitem', { name: 'Move to .agents' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await allocate(320);
  await expect.element(level).not.toBeInTheDocument();
  await more.click();
  await page.getByRole('menuitem', { name: /^Level.*Brain/i }).click();
  await expect
    .element(page.getByRole('menuitemradio', { name: 'Brain', exact: true }))
    .toBeChecked();
});

test('the actions move above the tabs below 48rem and follow the swapped sidebars', async () => {
  const { share } = await openShareableCloudPage();
  const newTab = page.getByRole('button', { name: 'New tab', exact: true });
  const files = page.getByRole('button', { name: /^(Show|Hide) Files \(/ });
  const narrowWindow = matchMedia('(width < 48rem)');
  await page.viewport(768, 844);
  await expect.poll(() => [window.innerWidth, narrowWindow.matches]).toEqual([768, false]);
  await expect.poll(() => box(share).top).toBeLessThan(box(newTab).bottom);
  expect(box(newTab).right).toBeLessThanOrEqual(box(share).left);

  await page.viewport(767, 844);
  await expect.poll(() => [window.innerWidth, narrowWindow.matches]).toEqual([767, true]);
  await expect.poll(() => box(share).bottom - box(newTab).top).toBeLessThanOrEqual(0);
  expect(box(files).right).toBeLessThanOrEqual(box(share).left);
  const tabRect = box(newTab);
  await userEvent.pointer({
    keys: '[MouseRight]',
    coords: { x: tabRect.right + 8, y: tabRect.top + tabRect.height / 2 },
  });
  await page.getByRole('menuitem', { name: 'Swap file sidebar and document panel' }).click();
  onTestFinished(() => swapEditorSidebars());
  await expect.poll(() => box(files).left).toBeGreaterThanOrEqual(box(markdownMode).right);
  expect(box(panelToggle).right).toBeLessThanOrEqual(box(share).left);
  expect(box(panelToggle).bottom).toBeLessThanOrEqual(box(newTab).top);
  expect(box(share).left - box(panelToggle).right).toBeLessThan(
    box(files).left - box(markdownMode).right,
  );
});

async function resizeWithActionHeld(row: HTMLElement) {
  const pane = row.parentElement;
  if (!pane) throw new Error('Missing second pane');
  pane.style.maxInlineSize = '320px';
  await expect.poll(() => Math.round(row.getBoundingClientRect().width)).toBe(320);
  await afterLayout();
}

test.for(['Share', 'Copy page', 'Level'] as const)(
  '%s keeps its pane and presentation through a press, focus change and open popup',
  async (action) => {
    const { group, row } = await splitShareablePane();
    if (action === 'Level') {
      await openStudioSkill();
      await expect
        .element(
          page
            .getByRole('group', { name: 'pane 2 review' })
            .getByRole('combobox', { name: 'Level' }),
        )
        .toBeVisible();
      const studioPanel = page.getByRole('button', { name: 'Skills Studio', exact: true });
      await studioPanel.click();
      await expect.element(studioPanel).toHaveAttribute('aria-expanded', 'false');
    }
    const actions = action === 'Level' ? page.getByRole('group', { name: 'pane 2 review' }) : group;
    const share = actions.getByRole('button', { name: /^Share/ });
    const trigger =
      action === 'Share'
        ? share
        : action === 'Level'
          ? actions.getByRole('combobox', { name: 'Level' })
          : actions.getByRole('button', { name: action });
    await page.viewport(1740, 900);
    await expect.element(trigger).toBeVisible();
    const first = page.getByRole('region', { name: 'pane 1', exact: true });
    const second = page.getByRole('region', { name: 'pane 2', exact: true });
    await page.getByRole('button', { name: 'neighbor.md', exact: true }).click();
    await expect.element(first).toHaveAttribute('aria-current', 'true');
    const newTab = page.getByRole('button', { name: 'New tab', exact: true }).first();
    const panel = document.getElementById('doc-panel');
    if (!panel) throw new Error('Missing document panel');
    expect(panel.getBoundingClientRect().width).toBeGreaterThan(0);
    await newTab.click();
    await expect.element(page.getByRole('button', { name: 'Activate new tab' })).toBeVisible();
    await expect.poll(() => panel.getBoundingClientRect().width).toBe(0);
    await expect.element(first).toHaveAttribute('aria-current', 'true');
    await expect.element(panelToggle).not.toBeInTheDocument();
    await expect.element(share).toHaveTextContent('Share');
    await expect.element(trigger).toBeVisible();
    const popup =
      action === 'Share'
        ? page.getByRole('dialog', { name: /Share launch-plan/ })
        : action === 'Level'
          ? page.getByRole('listbox')
          : page.getByRole('menu');
    const triggerNode = trigger.element();
    const groupNode = actions.element();
    const shareNode = share.element();
    const firstPane = first.element();
    const secondPane = second.element();
    const original = triggerNode.getBoundingClientRect();
    const anchor = triggerNode.closest('[data-action]');
    if (!anchor) throw new Error('Missing action');
    const anchorStart = anchor.getBoundingClientRect().left;
    const slot = groupNode.parentElement;
    if (!slot) throw new Error('Missing pane action slot');
    const width = slot.getBoundingClientRect().width;
    const inlineButtons = () =>
      [...groupNode.querySelectorAll('button')]
        .filter((el) => el.checkVisibility({ visibilityProperty: true }))
        .map((el) => el.getAttribute('aria-label') ?? el.textContent);
    const inline = inlineButtons();
    const hit = { x: original.x + original.width / 2, y: original.y + original.height / 2 };
    await userEvent.pointer({ keys: '[MouseLeft>]', coords: hit });
    try {
      if (action !== 'Share') await expect.element(popup).toBeVisible();
      expect(firstPane).toHaveAttribute('aria-current', 'true');
      const pressed = triggerNode.getBoundingClientRect();
      expect(hit.x).toBeGreaterThanOrEqual(pressed.left);
      expect(hit.x).toBeLessThan(pressed.right);
      expect(hit.y).toBeGreaterThanOrEqual(pressed.top);
      expect(hit.y).toBeLessThan(pressed.bottom);
      expect(anchor.getBoundingClientRect().left).toBe(anchorStart);
    } finally {
      await userEvent.pointer({ keys: '[/MouseLeft]' });
    }
    await expect.element(popup).toBeVisible();
    await expect.poll(() => secondPane.getAttribute('aria-current')).toBe('true');
    expect(anchor.getBoundingClientRect().left).toBe(anchorStart);
    await resizeWithActionHeld(row);
    expect(shareNode.textContent).toBe('Share');
    expect(inlineButtons()).toEqual(inline);
    expect(slot.getBoundingClientRect().width).toBe(width);
    expect(panel.getBoundingClientRect().width).toBe(0);
    if (action !== 'Share') {
      const anchoredBox =
        popup.element().closest('[data-slot="select-content"]') ?? popup.element();
      await expect
        .poll(() => anchoredBox.getBoundingClientRect().right)
        .toBeCloseTo(triggerNode.getBoundingClientRect().right, 0);
    }
    await userEvent.keyboard('{Escape}');
    await expect.element(popup).not.toBeInTheDocument();
    await expect.element(panelToggle).toBeVisible();
    await expect.poll(() => panel.getBoundingClientRect().width).toBeGreaterThan(0);
    await expect.element(actions.getByRole('button', { name: 'More actions' })).toBeVisible();
    expect(share.element().textContent).toBe('');
    const more = actions.getByRole('button', { name: 'More actions' }).element();
    const triggerShown =
      triggerNode.isConnected &&
      !triggerNode.closest('[inert]') &&
      triggerNode.checkVisibility({ visibilityProperty: true });
    await expect.poll(() => document.activeElement).toBe(triggerShown ? triggerNode : more);
  },
);

test('dragging off Share releases the held layout without opening the dialog or focusing its pane', async () => {
  const { group, row } = await splitShareablePane();
  const first = page.getByRole('region', { name: 'pane 1', exact: true });
  await page.getByRole('button', { name: 'neighbor.md', exact: true }).click();
  await expect.element(first).toHaveAttribute('aria-current', 'true');
  const share = group.getByRole('button', { name: /^Share/ });
  await expect.element(share).toHaveTextContent('Share');
  const original = box(share);
  await userEvent.pointer({
    keys: '[MouseLeft>]',
    coords: { x: original.x + original.width / 2, y: original.y + original.height / 2 },
  });
  try {
    await resizeWithActionHeld(row);
    expect(share.element().textContent).toBe('Share');
    const away = box(first);
    await userEvent.pointer({
      coords: { x: away.x + away.width / 2, y: away.y + away.height / 2 },
    });
  } finally {
    await userEvent.pointer({ keys: '[/MouseLeft]' });
  }
  await expect.element(group.getByRole('button', { name: 'More actions' })).toBeVisible();
  expect(share.element().textContent).toBe('');
  expect(first.element()).toHaveAttribute('aria-current', 'true');
  expect(page.getByRole('dialog').query()).toBeNull();
});
