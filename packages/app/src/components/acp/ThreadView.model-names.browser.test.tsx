import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ThreadView } from './ThreadView';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

test('shows both full model names in the open menu before selection', async () => {
  await page.viewport(720, 720);
  const prefix = 'AtlasExtendedContext'.repeat(6);
  const alternatives = ['East', 'West'].map((region) => ({
    value: region,
    name: prefix + region,
    description: 'General purpose',
  }));
  renderWithI18n(
    <TooltipProvider>
      <ThreadView
        info={{
          threadId: 'model-menu',
          agent: { id: 'atlas', name: 'Atlas', source: 'custom' },
          title: 'Model choices',
          status: 'ready',
          createdAt: 1,
          lastActivityAt: 1,
          lastSeq: 0,
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: 'compact',
              options: [{ value: 'compact', name: 'Compact' }, ...alternatives],
            },
          ],
        }}
      />
    </TooltipProvider>,
  );

  await page.getByRole('button', { name: /^Agent settings/ }).click();
  await page.getByRole('menuitem', { name: /^Model/ }).click();
  await expect.element(page.getByRole('menuitemradio', { name: 'Compact' })).toBeChecked();
  await document.fonts.ready;

  for (const { name } of alternatives) {
    const row = page.getByRole('menuitemradio').filter({ hasText: name });
    await expect.element(row).toBeVisible();
    const label = row.getByText(name, { exact: true }).element();
    const text = document.createRange();
    text.selectNodeContents(label);
    const ink = text.getBoundingClientRect();
    const labelBounds = label.getBoundingClientRect();
    const rowBounds = row.element().getBoundingClientRect();
    expect(ink.width).toBeGreaterThan(0);
    expect(rowBounds.width).toBeLessThanOrEqual(window.innerWidth);
    expect
      .soft(ink.right, name)
      .toBeLessThanOrEqual(Math.min(labelBounds.right, rowBounds.right) + 1);
    expect
      .soft(ink.bottom, name)
      .toBeLessThanOrEqual(Math.min(labelBounds.bottom, rowBounds.bottom) + 1);
  }
});
