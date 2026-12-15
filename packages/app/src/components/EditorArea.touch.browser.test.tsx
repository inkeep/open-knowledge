import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { openBrainWindow } from './brain-window.test-helper';

const sourceLoad = vi.hoisted(() => Promise.withResolvers<void>());

vi.mock(import('@/editor/source-editor-module'), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    async loadSourceEditorModule() {
      await sourceLoad.promise;
      return original.loadSourceEditorModule();
    },
  };
});

test('touch Find explains why it is unavailable and opens on the same page once source loads', async () => {
  onTestFinished(sourceLoad.resolve);
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  onTestFinished(() => vi.unstubAllGlobals());
  await openBrainWindow({ viewport: { width: 1024, height: 844 }, documents: ['notes.md'] });
  await page.getByRole('treeitem', { name: 'notes.md', exact: true }).dblClick();
  await page.viewport(820, 844);
  const group = page.getByRole('group', { name: 'pane 1 notes', exact: true });
  const mode = group.getByRole('button', { name: 'Markdown editor' });
  const find = group.getByRole('button', { name: 'Find and replace' });
  const findField = page.getByRole('textbox', { name: 'Find', exact: true });
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
  await expect.element(find).toBeEnabled();
  await mode.click();
  await expect.element(mode).toHaveAttribute('aria-pressed', 'true');
  await expect.element(find).toBeDisabled();
  expect(source.query()).toBeNull();

  group.getByRole('button', { name: 'Copy page' }).element().focus();
  await userEvent.tab();
  expect(find.element()).toHaveFocus();
  expect(find.element()).toHaveAccessibleDescription('Loading editor');
  await expect.element(page.getByRole('tooltip')).toHaveTextContent('Loading editor');
  expect(window.okDesktop).toBeDefined();
  expect(getComputedStyle(find.element()).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  await userEvent.keyboard('{Enter} ');
  expect(find.element()).toHaveFocus();
  expect(findField.query()).toBeNull();

  await page.viewport(201, 844);
  const more = group.getByRole('button', { name: 'More actions' });
  await expect.element(find).not.toBeInTheDocument();
  await expect.element(more).toBeVisible();
  more.element().focus();
  await userEvent.keyboard('{Enter}');
  const menu = page.getByRole('menu');
  const item = menu.getByRole('menuitem', { name: 'Find and replace', exact: true });
  await expect.element(item).toBeDisabled();
  await userEvent.keyboard('{End}');
  await expect
    .element(menu.getByRole('menuitemcheckbox', { name: 'Markdown editor', exact: true }))
    .toHaveFocus();
  await userEvent.keyboard('{ArrowUp}');
  expect(item.element()).toHaveFocus();
  expect(item.element()).toHaveAccessibleDescription('Loading editor');
  expect(getComputedStyle(item.element()).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  await userEvent.keyboard('{Enter} ');
  expect(item.element()).toHaveFocus();
  expect(findField.query()).toBeNull();

  sourceLoad.resolve();
  await expect.element(source).toBeVisible();
  await expect.element(item).toBeEnabled();
  expect(item.element()).not.toHaveAccessibleDescription();
  await userEvent.keyboard('{Enter}');
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(findField).toHaveFocus();
});

test.each([
  { width: 1440, height: 900, touch: false },
  { width: 390, height: 844, touch: true },
])(
  'Find stays above the first heading and its active match at $width × $height',
  async ({ width, height, touch }) => {
    vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
    onTestFinished(() => vi.unstubAllGlobals());
    await openBrainWindow({
      viewport: { width: 1440, height: 900 },
      documents: ['notes.md'],
      documentText: () => 'Quarterly plan',
    });
    await page.getByRole('treeitem', { name: 'notes.md', exact: true }).dblClick();
    await page.getByText('Quarterly plan', { exact: true }).click();
    await userEvent.keyboard('{ControlOrMeta>}{Alt>}1{/Alt}{/ControlOrMeta}');
    if (touch) {
      await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
      onTestFinished(() => cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false }));
    }
    await page.viewport(width, height);
    expect(matchMedia('(pointer: coarse)').matches).toBe(touch);
    const heading = page.getByRole('heading', { name: 'Quarterly plan', exact: true });
    await expect.element(heading).toBeVisible();
    await document.fonts.ready;
    const textTop = () => {
      const line = document.createRange();
      line.selectNodeContents(heading.element());
      return line.getBoundingClientRect().top;
    };
    const closedTop = textTop();

    if (touch) {
      await page.getByRole('button', { name: 'More actions' }).click();
      await page.getByRole('menuitem', { name: 'Find and replace', exact: true }).click();
    } else await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
    const bar = page.getByTestId('find-replace-bar');
    const field = bar.getByRole('textbox', { name: 'Find', exact: true });
    await expect.element(field).toHaveFocus();
    await field.fill('plan');
    const match = heading.getByText('plan', { exact: true });
    await expect.element(match).toBeVisible();
    const barBottom = bar.element().getBoundingClientRect().bottom;
    const matchBox = match.element().getBoundingClientRect();
    expect(textTop(), 'first heading text').toBeGreaterThanOrEqual(barBottom);
    expect(matchBox.top, 'active match').toBeGreaterThanOrEqual(barBottom);
    expect(matchBox.bottom).toBeLessThanOrEqual(height);
    expect(matchBox.left).toBeGreaterThanOrEqual(0);
    expect(matchBox.right).toBeLessThanOrEqual(width);

    await bar.getByRole('button', { name: 'Close find' }).click();
    await expect.element(bar).not.toBeInTheDocument();
    expect(textTop()).toBe(closedTop);
  },
);
