import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, stubAgentCatalog, test, waitForActiveProviderSynced } from './_helpers';
import { stubEmojiPickerData } from './fixtures/emoji-picker-data.ts';

function richEditor(page: Page) {
  return page.locator('.ProseMirror:not(.composer-prosemirror)').first();
}

test.beforeEach(async ({ page }) => {
  await stubAgentCatalog(page);
  await page.addInitScript(() => {
    let holding = false;
    const pendingMetadata: (() => void)[] = [];
    const timers: WindowOrWorkerGlobalScope = window;
    const originalSetTimeout = timers.setTimeout;
    timers.setTimeout = (handler, delay, ...args) => {
      if (typeof handler !== 'function' || handler.name !== 'updateMetas') {
        return originalSetTimeout.call(window, handler, delay, ...args);
      }
      return originalSetTimeout.call(
        window,
        () => {
          if (!holding) {
            Reflect.apply(handler, window, args);
            return;
          }
          pendingMetadata.push(() => Reflect.apply(handler, window, args));
          document.documentElement.setAttribute('data-test-cursor-metadata', 'held');
        },
        delay,
      );
    };

    document.addEventListener('test-arm-composer-selection', () => {
      const editor = window.__activeEditor;
      if (!editor) throw new Error('The selection editor is unavailable');
      const getPassageBlock = () => {
        const paragraph = editor.view.nodeDOM(0);
        if (!(paragraph instanceof HTMLElement)) {
          throw new Error('The passage block is unavailable');
        }
        return paragraph;
      };
      const observer: unknown = Reflect.get(editor.view, 'domSel');
      if (
        typeof observer !== 'object' ||
        observer === null ||
        !('onSelectionChange' in observer) ||
        typeof observer.onSelectionChange !== 'function'
      ) {
        throw new Error('The native selection observer is unavailable');
      }
      holding = true;
      const originalSelectionChange = observer.onSelectionChange as EventListener;
      const pendingSelections: (() => void)[] = [];
      document.removeEventListener('selectionchange', originalSelectionChange);
      const controlledSelectionChange = (event: Event) => {
        if (holding && window.getSelection()?.toString() === 'Select this passage') {
          pendingSelections.push(() => originalSelectionChange(event));
        } else {
          originalSelectionChange(event);
        }
      };
      observer.onSelectionChange = controlledSelectionChange;
      document.addEventListener('selectionchange', controlledSelectionChange);
      document.addEventListener(
        'keyup',
        (event) => {
          if (event.key !== 'Home' || !event.shiftKey || !holding) return;
          const root = document.documentElement;
          root.setAttribute(
            'data-test-native-selection-before-metadata',
            window.getSelection()?.toString() ?? '',
          );
          root.setAttribute(
            'data-test-model-selection-before-metadata',
            editor.state.selection.empty ? 'empty' : 'selected',
          );
          holding = false;
          timers.setTimeout = originalSetTimeout;
          const { domObserver } = editor.view as typeof editor.view & {
            domObserver: { stopped(write: () => void): void };
          };
          domObserver.stopped(() => {
            getPassageBlock().style.removeProperty('--ok-cv-h');
          });
          for (const callback of pendingMetadata.splice(0)) callback();
          root.setAttribute(
            'data-test-published-height',
            getPassageBlock().style.getPropertyValue('--ok-cv-h'),
          );
          for (const callback of pendingSelections.splice(0)) callback();
          root.setAttribute('data-test-cursor-metadata', 'released');
        },
        true,
      );
    });
  });
});

test('emoji interaction stays inside the Ask AI selection composer', async ({ page, api }) => {
  const documentPath = `emoji-selection-${randomUUID()}`;
  await api.seedDocs([{ name: `${documentPath}.md`, markdown: '' }]);
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForFunction(
    () => performance.getEntriesByName('ok/startup/first-content').length > 0,
    null,
    { timeout: 30_000 },
  );
  await expect(richEditor(page)).toBeVisible({ timeout: 30_000 });
  await richEditor(page).click({ position: { x: 4, y: 4 } });
  await page.evaluate(() => {
    document.dispatchEvent(new Event('test-arm-composer-selection'));
  });
  await page.keyboard.type('Select this passage');
  await richEditor(page).press('End');
  const peer = await page.context().newPage();
  await peer.goto(page.url());
  await waitForActiveProviderSynced(peer);
  await expect(page.locator('html')).toHaveAttribute('data-test-cursor-metadata', 'held');
  await richEditor(page).press('Shift+Home');
  await expect(page.locator('html')).toHaveAttribute('data-test-cursor-metadata', 'released');
  await expect(page.locator('html')).toHaveAttribute(
    'data-test-native-selection-before-metadata',
    'Select this passage',
  );
  await expect(page.locator('html')).toHaveAttribute(
    'data-test-model-selection-before-metadata',
    'empty',
  );
  await expect(page.locator('html')).toHaveAttribute(
    'data-test-published-height',
    /^\d+(?:\.\d+)?px$/,
  );
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString()))
    .toBe('Select this passage');
  await page.getByRole('button', { name: 'Ask AI', exact: true }).click();
  const host = page.getByTestId('ask-ai-box');
  const input = host.getByRole('textbox', { name: 'Ask about this passage' });
  await input.fill('A note ');
  await stubEmojiPickerData(page);
  await host.getByRole('button', { name: 'Emoji', exact: true }).click();
  const picker = page
    .locator('[data-comment-composer-popup]')
    .filter({ has: page.getByPlaceholder('Search emoji') });
  await picker.getByPlaceholder('Search emoji').fill('grinning');
  await expect(host).toBeVisible();
  await picker.getByText('😀', { exact: true }).click();
  await expect(input).toContainText('😀');
  await expect(input).toBeFocused();
  await host.getByRole('button', { name: 'Emoji', exact: true }).click();
  await richEditor(page).click({ position: { x: 4, y: 4 }, timeout: 5_000 });
  await expect(host).toHaveCount(0);
  await expect(richEditor(page)).toBeFocused();
  await peer.close();
});
