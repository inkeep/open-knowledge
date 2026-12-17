import { type ComponentProps, use } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page } from 'vitest/browser';
import { BRAIN_NOTE_TEXT, openBrainWindow } from './brain-window.test-helper';

const renderGate = vi.hoisted(() => ({
  hold: null as { documentPath: string; entered: () => void; release: Promise<void> } | null,
}));

vi.mock(import('./EditorActivityPool'), async (importOriginal) => {
  const original = await importOriginal();
  const Pool = original.EditorActivityPool;
  return {
    ...original,
    EditorActivityPool(props: ComponentProps<typeof Pool>) {
      const hold = renderGate.hold;
      if (hold !== null && props.activePath === hold.documentPath) {
        hold.entered();
        use(hold.release);
      }
      return <Pool {...props} />;
    },
  };
});

const secondText = 'Only the second page has this text.';
const button = (name: string) => page.getByRole('button', { name, exact: true });
const exportButton = { name: 'Copy page', exact: true };
const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });

async function openActionPages() {
  vi.stubGlobal('__OK_EDITOR_MODE__', 'source');
  onTestFinished(() => vi.unstubAllGlobals());
  const written = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['first.md', 'second.md'],
    members: { clipboard: { writeText: written, copyImage: vi.fn() } },
  });

  const copyMarkdown = async (exportPage: Locator = button('Copy page')) => {
    written.mockClear();
    await exportPage.click();
    await page.getByRole('menuitem', { name: 'Copy as Markdown', exact: true }).click();
    return written.mock.calls.map(([text]) => text);
  };
  await page.getByRole('treeitem', { name: 'second.md', exact: true }).dblClick();
  await expect.element(source).toHaveTextContent(BRAIN_NOTE_TEXT);
  await source.fill(secondText);
  expect(await copyMarkdown()).toEqual([secondText]);

  await page.getByRole('treeitem', { name: 'first.md', exact: true }).dblClick();
  await expect.element(source).toHaveTextContent(BRAIN_NOTE_TEXT);
  expect(await copyMarkdown()).toEqual([BRAIN_NOTE_TEXT]);

  return { copyMarkdown, written };
}

test('Copy page follows the selected tab while its editor render is held', async () => {
  const { copyMarkdown } = await openActionPages();
  const exportPage = button('Copy page');
  const entered = vi.fn();
  const release = Promise.withResolvers<void>();
  renderGate.hold = { documentPath: 'second.md', entered, release: release.promise };
  onTestFinished(() => {
    renderGate.hold = null;
    release.resolve();
  });
  await button('second.md').click();
  await expect.poll(() => entered.mock.calls.length).toBeGreaterThan(0);
  expect(button('second.md').element().closest('[aria-current="page"]')).not.toBeNull();
  expect(source.element()).toHaveTextContent(BRAIN_NOTE_TEXT);
  if (exportPage.query() !== null) expect(await copyMarkdown()).toEqual([secondText]);

  release.resolve();
  await expect.element(source).toHaveTextContent(secondText);
  expect(await copyMarkdown()).toEqual([secondText]);
});

test('each visible pane exports its own page and projecting a pane removes the other actions', async () => {
  const { copyMarkdown, written } = await openActionPages();
  const toolbars = page.getByTestId('editor-toolbar');
  await expect.element(toolbars).toHaveLength(1);
  await button('second.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();

  const first = page.getByRole('region', { name: 'pane 1', exact: true });
  const second = page.getByRole('region', { name: 'pane 2', exact: true });
  const firstActions = page.getByRole('group', { name: 'pane 1 first', exact: true });
  const secondActions = page.getByRole('group', { name: 'pane 2 second', exact: true });
  await expect.element(toolbars).toHaveLength(2);
  await button('first.md').click();
  expect(await copyMarkdown(firstActions.getByRole('button', exportButton))).toEqual([
    BRAIN_NOTE_TEXT,
  ]);
  await expect.element(first).toHaveAttribute('aria-current', 'true');
  const download = secondActions.getByRole('button', exportButton);
  const footer = page.getByRole('region', { name: /Document statistics|Editor status bar/ });
  const footerBeforeClick = footer.element().getBoundingClientRect().left;
  let focusedOnRelease = false;
  download.element().addEventListener(
    'pointerup',
    () => {
      focusedOnRelease = first.element().getAttribute('aria-current') === 'true';
    },
    { once: true },
  );
  written.mockClear();
  await download.click();
  expect(focusedOnRelease).toBe(true);
  await expect.element(page.getByRole('menuitem', { name: 'Copy as Markdown' })).toBeVisible();
  await expect
    .poll(() => footer.element().getBoundingClientRect().left)
    .toBeGreaterThan(footerBeforeClick);
  await page.getByRole('menuitem', { name: 'Copy as Markdown' }).click();
  expect(written.mock.calls).toEqual([[secondText]]);

  await expect.element(second).toHaveAttribute('aria-current', 'true');
  await page.viewport(590, 900);
  const picker = page.getByRole('combobox', { name: 'Editor pane' });
  await expect.element(picker).toHaveTextContent('Pane 2');
  expect(toolbars.elements()).toEqual([secondActions.element()]);
  await picker.click();
  await page.getByRole('option', { name: 'Pane 1' }).click();
  await expect.element(picker).toHaveTextContent('Pane 1');
  expect(toolbars.elements()).toEqual([firstActions.element()]);
  expect(await copyMarkdown(firstActions.getByRole('button', exportButton))).toEqual([
    BRAIN_NOTE_TEXT,
  ]);

  await page.viewport(1440, 900);
  await expect.element(secondActions).toBeVisible();
  const panel = page.getByRole('button', { name: /^(Show|Hide) panel \(/ });
  await expect.element(panel).toBeVisible();
  await button('New tab').first().click();
  await expect.element(button('Activate new tab')).toBeVisible();
  await expect.element(panel).not.toBeInTheDocument();
  expect(toolbars.elements()).toEqual([secondActions.element()]);
});

test('crowded tabs leave room between New tab and page actions on either side of 30rem', async () => {
  const documents = Array.from({ length: 6 }, (_, i) => `chapter-${i + 1}.md`);
  await openBrainWindow({ viewport: { width: 1440, height: 900 }, documents });
  for (const path of documents) {
    await page.getByRole('treeitem', { name: path, exact: true }).dblClick();
  }
  const newTab = button('New tab');
  const group = page.getByRole('group', { name: 'pane 1 chapter-6' });
  const exportPage = group.getByRole('button', exportButton);
  await expect.element(exportPage).toBeVisible();
  await page.getByRole('button', { name: /^Hide Files \(/ }).click();
  const panel = page.getByRole('button', { name: /^(Show|Hide) panel \(/ });
  if (panel.element().getAttribute('aria-expanded') === 'true') await panel.click();
  const row = newTab.element().closest('[data-editor-pane-tabs]');
  const pane = row?.parentElement;
  if (!row || !pane) throw new Error('New tab has no pane');
  for (const [width, gap] of [
    [480, 32],
    [479, 16],
  ] as const) {
    pane.style.maxInlineSize = `${width}px`;
    await expect.poll(() => row.getBoundingClientRect().width).toBe(width);
    await expect.element(exportPage).toBeVisible();
    const newTabEnd = newTab.element().getBoundingClientRect().right;
    const groupStart = group.element().getBoundingClientRect().left;
    expect(groupStart - newTabEnd).toBeCloseTo(gap);
    expect(group.getByRole('button', { name: /^Share/ }).query()).toBeNull();
    expect(group.element().getBoundingClientRect().right).toBeLessThanOrEqual(
      panel.element().getBoundingClientRect().left,
    );
  }
  const scroller = page
    .getByRole('region', { name: 'pane 1' })
    .getByTestId('editor-scroll-container');
  expect(getComputedStyle(scroller.element()).paddingTop).toBe('0px');
  expect(scroller.element().getBoundingClientRect().top).toBeCloseTo(
    row.getBoundingClientRect().bottom,
  );
  pane.style.maxInlineSize = '249px';
  const more = group.getByRole('button', { name: 'More actions' });
  await expect.element(more).toBeVisible();
  expect(getComputedStyle(more.element()).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  await newTab.click();
  await expect.element(button('Activate new tab')).toBeVisible();
  await expect.element(panel).not.toBeInTheDocument();
});
