import { documentCapabilities } from '@inkeep/openknowledge-core/public-api';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, type Locator, page, userEvent } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { accessibilityNodes } from '@/test-utils/chromium-accessibility.test-helper';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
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

async function tap(target: Locator) {
  const { x, y, width, height } = box(target);
  const frame = window.frameElement?.getBoundingClientRect();
  await cdp().send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: x + width / 2 + (frame?.left ?? 0), y: y + height / 2 + (frame?.top ?? 0) }],
  });
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

async function openTouchCloudSharedFile(
  documentPath: string,
  docExt: '.md' | '',
  filePath: string,
  content: string,
) {
  const path = `/acme/handbook/~/${encodeURI(filePath)}`;
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  vi.stubGlobal('WebSocket', brainDocumentSocket(content));
  onTestFinished(cleanupCloudWeb);
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  await page.viewport(390, 844);
  renderCloudWebAt(path, {}, undefined, (fake) => {
    fake.replaceEveryAnswer('brains.documents.lookup', {
      kind: 'document',
      id: '22222222-2222-4333-8444-555555555555',
      brainId: '6f0c2a7e-2d5b-4f0e-9a51-2a1b3c4d5e6f',
      path: filePath,
      createdAt: '2026-11-03T14:29:52.642Z',
      updatedAt: '2026-11-03T14:29:52.642Z',
      title: documentPath,
      documentType: docExt === '' ? 'text' : 'markdown',
      size: content.length,
      version: '1.1',
      executable: false,
      ...documentCapabilities({ kind: 'file_share', workspaceReadOnly: false }),
    });
  });
  await expect.element(pageName).toBeVisible();
}

test('a Cloud shared file keeps its name and page actions reachable by touch at 390px', async () => {
  const title = 'Quarterly roadmap for product launches';
  const markdown = 'Content from the shared file.';
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  onTestFinished(() => {
    writeText.mockRestore();
  });
  await openTouchCloudSharedFile(`team-plans/${title}`, '.md', `team-plans/${title}.md`, markdown);
  await expect.element(exportPage).toBeVisible();
  await expect.element(markdownMode).not.toHaveAttribute('aria-disabled', 'true');
  expect(editorHeader.getByRole('group', { name: title }).element()).toContainElement(
    exportPage.element(),
  );
  expect(breadcrumb.element()).toHaveTextContent(title);
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  expect(box(pageName).width).toBeGreaterThanOrEqual(128);
  expect(box(pageName).right).toBeLessThanOrEqual(box(exportPage).left);
  const find = editorHeader.getByRole('button', { name: 'Find and replace', exact: true });
  await expect.element(find).toBeEnabled();
  expect(box(exportPage).right).toBeLessThanOrEqual(box(find).left);
  expect(box(find).right).toBeLessThanOrEqual(box(markdownMode).left);
  expect(box(markdownMode).right).toBeLessThanOrEqual(box(panelToggle).left);
  expect(box(panelToggle).right).toBeLessThanOrEqual(box(editorHeader).right);
  await tap(find);
  const bar = page.getByTestId('find-replace-bar');
  await expect.element(bar.getByRole('textbox', { name: 'Find', exact: true })).toHaveFocus();
  await tap(bar.getByRole('button', { name: 'Close find' }));
  await tap(exportPage);
  const copy = page.getByRole('menuitem', { name: 'Copy as Markdown', exact: true });
  await expect.element(copy).toBeVisible();
  await tap(copy);
  expect(writeText.mock.calls).toEqual([[markdown]]);
  await tap(markdownMode);
  await expect.element(source).toHaveTextContent(markdown);
  expect(getComputedStyle(page.getByTestId('editor-scroll-container').element()).paddingTop).toBe(
    '0px',
  );
});

test('a touch viewer can find text in a shared plain-text file', async () => {
  const content = 'Words from the shared text file.';
  await openTouchCloudSharedFile('shared.txt', '', 'shared.txt', content);
  const textEditor = page.getByRole('textbox', { name: 'shared.txt — text editor' });
  await expect.element(textEditor).toHaveTextContent(content);
  const find = editorHeader.getByRole('button', { name: 'Find and replace', exact: true });
  await expect.element(find).toBeEnabled();
  expect(markdownMode.query()).toBeNull();
  await tap(find);
  const field = page.getByRole('textbox', { name: 'Find', exact: true });
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard('shared');
  await userEvent.keyboard('{Enter}');
  await expect
    .element(page.getByText(/current match.*Words from the shared text file/i))
    .toBeInTheDocument();
  expect(page.getByRole('textbox', { name: 'Replace', exact: true }).query()).toBeNull();
});

test('a Cloud brain member can reach Share, both sidebars and the folded actions on one row with no tab strip at 390px', async () => {
  async function tapPhoneControl(target: Locator) {
    const { x, y, width, height } = box(target);
    const point = browserPoint(x + width / 2, y + height / 2);
    const input = cdp();
    await Promise.all([
      input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] }),
      input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }),
    ]);
  }

  const { group, share } = await openShareableCloudPage();
  await page.getByText('A page to share.', { exact: true }).hover();
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  await page.viewport(390, 844);
  await expect.element(share).toBeVisible();
  expect(matchMedia('(pointer: coarse) and (hover: none)').matches).toBe(true);
  await expect.poll(() => share.element().textContent).toBe('');

  const newPage = page.getByTestId('editor-new-tab-button');
  const more = group.getByRole('button', { name: 'More actions' });
  const files = page.getByRole('button', { name: /^Show Files \(/ });
  const controls = [files, newPage, share, panelToggle, more];
  const middle = (control: (typeof controls)[number]) => {
    const rect = box(control);
    return rect.top + rect.height / 2;
  };
  for (const [index, control] of controls.entries()) {
    expect(Math.abs(middle(control) - middle(files))).toBeLessThanOrEqual(4);
    if (index > 0) {
      expect(box(control).left).toBeGreaterThanOrEqual(box(controls[index - 1]).right);
    }
  }
  expect(box(more).right).toBeLessThanOrEqual(390);
  share.element().focus();
  await userEvent.tab();
  await expect.element(panelToggle).toHaveFocus();
  await userEvent.tab();
  await expect.element(more).toHaveFocus();
  expect(document.querySelector('[data-editor-tab-scroll]')?.getClientRects().length).toBe(0);
  for (const folded of [exportPage, markdownMode]) expect(folded.query()).toBeNull();

  const accessibleNames = async () =>
    (await accessibilityNodes())
      .filter((node) => !node.ignored && typeof node.name?.value === 'string')
      .map((node) => [node.role?.value, node.name?.value]);
  const before = (await accessibleNames()).filter(([, name]) => String(name).includes('Acme'));
  expect(before).toContainEqual(['button', 'Share. Everyone in Acme']);
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();

  await tapPhoneControl(share);
  const dialog = page.getByRole('dialog');
  const audience = dialog.getByRole('region', { name: 'Workspace access' });
  await expect.element(audience.getByText('Everyone in Acme', { exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();
  await tapPhoneControl(more);
  const menu = page.getByRole('menu');
  for (const name of ['Copy page', 'Add properties']) {
    await expect.element(menu.getByRole('menuitem', { name, exact: true })).toBeVisible();
  }
  await expect
    .element(menu.getByRole('menuitemcheckbox', { name: 'Markdown editor', exact: true }))
    .toBeVisible();
  await tapPhoneControl(menu.getByRole('menuitem', { name: 'Find and replace', exact: true }));
  const findBar = page.getByTestId('find-replace-bar');
  await expect.element(findBar.getByRole('textbox', { name: 'Find', exact: true })).toHaveFocus();
  await expect.element(menu).not.toBeInTheDocument();
  await tapPhoneControl(findBar.getByRole('button', { name: 'Close find' }));
  await expect.element(findBar).not.toBeInTheDocument();
  await tapPhoneControl(more);
  const markdownItem = page.getByRole('menuitemcheckbox', { name: 'Markdown editor', exact: true });
  await expect.element(markdownItem).toBeVisible();
  await tapPhoneControl(markdownItem);
  await expect.element(source).toHaveTextContent('A page to share.');

  await tapPhoneControl(files);
  const filesCover = page.getByRole('region', { name: 'Files', exact: true });
  await expect.element(filesCover.getByRole('treeitem', { name: 'launch-plan.md' })).toBeVisible();
  await tapPhoneControl(filesCover.getByRole('button', { name: 'Back to editor' }));
  await expect.element(filesCover).not.toBeInTheDocument();

  await tapPhoneControl(panelToggle);
  const panel = page.getByRole('region', { name: 'Document panel', exact: true });
  await expect.element(panel.getByRole('tab', { name: 'Outline', exact: true })).toBeVisible();
  const backToEditor = panel.getByRole('button', { name: 'Back to editor' });
  await tapPhoneControl(backToEditor);
  await expect.element(backToEditor).not.toBeInTheDocument();
  await expect.element(source).toBeVisible();
});

test('touch Find opens the selected split page inline and from More actions while keeping a whole tab', async () => {
  const { group, row, allocate } = await splitShareablePane();
  const find = group.getByRole('button', { name: 'Find and replace', exact: true });
  const more = group.getByRole('button', { name: 'More actions' });
  const download = group.getByRole('button', { name: 'Copy page' });
  const properties = group.getByRole('button', { name: 'Add properties' });
  const mode = group.getByRole('button', { name: 'Markdown editor' });
  const share = group.getByRole('button', { name: /^Share/ });
  const menu = page.getByRole('menu');
  const findItem = menu.getByRole('menuitem', { name: 'Find and replace', exact: true });
  const findBar = page
    .getByRole('region', { name: 'pane 2', exact: true })
    .getByTestId('find-replace-bar');
  const findField = findBar.getByRole('textbox', { name: 'Find', exact: true });
  const neighbor = page.getByText('A different page.', { exact: true });
  const neighborTab = page.getByRole('button', { name: 'neighbor.md', exact: true });
  const neighborPane = page.getByRole('region', { name: 'pane 1', exact: true });
  await expect.element(neighbor).toBeVisible();
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  await expect.element(find).toBeEnabled();
  expect(matchMedia('(pointer: coarse)').matches).toBe(true);
  expect(window.innerWidth).toBeGreaterThanOrEqual(768);

  const newTab = row.querySelector('[data-testid="editor-new-tab-button"]');
  const strip = row.querySelector('[data-editor-tab-scroll]');
  if (!newTab || !strip) throw new Error('The tab row needs its scroller and New tab button');
  for (const width of [440, 402, 366, 310]) {
    await allocate(width);
    if (width === 440) {
      await expect.element(properties).toBeVisible();
      expect(download.element()).toBeVisible();
      expect(more.query()).toBeNull();
    } else {
      await expect.element(more).toBeVisible();
      await expect.element(download).not.toBeInTheDocument();
      expect(properties.query()).toBeNull();
    }
    if (width <= 366) await expect.element(find).not.toBeInTheDocument();
    else {
      await expect.element(find).toBeEnabled();
      expect(box(find).right).toBeLessThanOrEqual(box(mode).left);
      const precedingAction = width === 440 ? properties : more;
      expect(box(find).left - box(precedingAction).right).toBeCloseTo(
        box(mode).left - box(find).right,
      );
    }
    await expectWholeTab(row);
    if (width === 310) {
      await expect.element(share).not.toBeInTheDocument();
      expect(mode.query()).toBeNull();
    } else {
      expect(share.element()).toBeVisible();
      expect(mode.element()).toBeVisible();
    }

    if (width === 440 || width === 366) {
      await neighborTab.click();
      await expect.element(neighborPane).toHaveAttribute('aria-current', 'true');
    }
    if (width === 440) await tap(find);
    if (width !== 440) {
      await tap(more);
      await expect.element(menu.getByRole('menuitem', { name: 'Copy page' })).toBeVisible();
      expect(menu.getByRole('menuitem', { name: 'Add properties' }).element()).toBeVisible();
      if (width === 402) {
        expect(findItem.query()).toBeNull();
        expect(find.elements()).toHaveLength(1);
      } else {
        expect(findItem.elements()).toHaveLength(1);
      }
      if (width === 310) {
        expect(menu.getByRole('menuitem', { name: /^Share/ }).element()).toBeVisible();
        expect(
          menu.getByRole('menuitemcheckbox', { name: 'Markdown editor' }).element(),
        ).toBeVisible();
      }
      if (width === 366) await tap(findItem);
      else await userEvent.keyboard('{Escape}');
      await expect.element(menu).not.toBeInTheDocument();
      await expect.element(more).toHaveAttribute('aria-expanded', 'false');
    }
    if (width === 440 || width === 366) {
      await expect.element(findField).toHaveFocus();
      await userEvent.keyboard('share');
      await expect.element(findBar.getByRole('status')).toHaveTextContent('1 / 1');
      await tap(findBar.getByRole('button', { name: 'Close find' }));
      await expect.element(findBar).not.toBeInTheDocument();
    }
  }
});

test('the phone actions row folds the Studio commands and Find into More actions and keeps the current level reachable', async () => {
  await openShareableCloudPage({ withNeighbor: true, importedSkill: true });
  await openStudioSkill();
  const group = page.getByRole('group', { name: 'pane 1 review' });
  const move = group.getByRole('button', { name: 'Move to .agents' });
  await expect.element(move).toBeVisible();
  await expect.element(group.getByRole('button', { name: 'Update', exact: true })).toBeEnabled();
  const wideViewport = { width: window.innerWidth, height: window.innerHeight };
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  await page.viewport(390, 844);
  const more = group.getByRole('button', { name: 'More actions' });
  await expect.element(more).toBeVisible();
  await expect.element(move).not.toBeInTheDocument();
  await tap(more);
  const menu = page.getByRole('menu');
  for (const name of ['Find and replace', 'Add properties']) {
    await expect.element(menu.getByRole('menuitem', { name, exact: true })).toBeVisible();
  }
  await expect
    .element(menu.getByRole('menuitem', { name: 'New file in this skill' }))
    .toBeVisible();
  await expect.element(menu.getByRole('menuitem', { name: 'Move to .agents' })).toBeVisible();
  await expect.element(menu.getByRole('menuitem', { name: /^Level.*Brain/i })).toBeVisible();
  const update = menu.getByRole('menuitem', { name: 'Update', exact: true });
  const revert = menu.getByRole('menuitem', { name: 'Revert', exact: true });
  await expect.element(update).toBeEnabled();
  await expect.element(revert).toBeEnabled();
  expect(box(update).height).toBeGreaterThanOrEqual(40);
  expect(box(revert).height).toBeGreaterThanOrEqual(40);
  expect(box(revert).top).toBeGreaterThanOrEqual(box(update).bottom);
  await tap(update);
  const confirmation = page.getByRole('alertdialog', { name: 'Update review over your edits?' });
  await expect.element(confirmation).toBeVisible();
  await tap(confirmation.getByRole('button', { name: 'Keep mine' }));
  await expect.element(confirmation).not.toBeInTheDocument();
  await page.viewport(wideViewport.width, wideViewport.height);
  await expect.element(group.getByRole('combobox', { name: 'Level' })).toBeVisible();
});
