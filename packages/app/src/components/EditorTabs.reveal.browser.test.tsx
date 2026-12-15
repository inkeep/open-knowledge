import { assert, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { hydrateEditorWorkspace, NO_RECORDED_TAB_IDS } from '@/editor/editor-panes';
import {
  createEditorTabSessionState,
  editorTabSessionItem,
  writeEditorTabSession,
} from '@/editor/editor-tabs';
import { localBrainScope } from '@/editor/stored-names.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import { tabStripEdgePixels } from './tab-strip-pixels.test-helper';

test.for(['ltr', 'rtl'] as const)(
  'clicking or using the keyboard reveals a whole middle tab outside both fades in %s',
  async (direction, { onTestFinished }) => {
    const documents = Array.from({ length: 13 }, (_, i) => `page-${i + 1}`);
    const lastDocument = 'page-13';
    const brainId = crypto.randomUUID();
    const tabSession = editorTabSessionItem(localBrainScope(brainId));
    assert(tabSession !== undefined);
    onTestFinished(() => {
      tabSession.remove();
    });

    await openBrainWindow({
      brainId,
      viewport: { width: 1800, height: 900 },
      documents,
      beforeStart: () => {
        const workspace = hydrateEditorWorkspace({
          panes: [
            {
              id: 'pane-main',
              openTabs: documents,
              pinnedTabIds: [],
              activeTabId: lastDocument,
              size: 100,
            },
          ],
          focusedPaneId: 'pane-main',
        });
        writeEditorTabSession(
          tabSession,
          createEditorTabSessionState(workspace, NO_RECORDED_TAB_IDS),
        );
      },
    });
    const last = page.getByRole('button', { name: `${lastDocument}.md`, exact: true });
    await expect.element(last).toBeInTheDocument();
    const lastButton = last.element();
    expect(lastButton.closest('[data-editor-tab-sortable]')).toHaveAttribute(
      'aria-current',
      'page',
    );
    const row = lastButton.closest<HTMLElement>('[data-editor-pane-tabs]');
    const strip = row?.querySelector<HTMLElement>('[data-editor-tab-scroll]');
    if (!row || !strip?.parentElement) throw new Error('Missing the open pages strip');
    const tabs = Array.from(strip.querySelectorAll<HTMLElement>('[data-editor-tab-sortable]'));
    expect(tabs).toHaveLength(13);
    row.dir = direction;
    strip.parentElement.style.backgroundColor = 'white';
    strip.style.backgroundColor = 'black';
    const fullFade = 4 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    for (const width of [383, 416, 767]) {
      row.style.inlineSize = `${width}px`;
      await expect.poll(() => row.getBoundingClientRect().width).toBe(width);
      const range = strip.scrollWidth - strip.clientWidth;
      expect(range).toBeGreaterThan(strip.clientWidth);
      for (const endpoint of [range, 0]) {
        for (const input of ['click', 'keyboard']) {
          const tab = input === 'click' ? tabs[6] : tabs[8];
          strip.scrollLeft = direction === 'rtl' ? -endpoint : endpoint;
          expect(Math.abs(strip.scrollLeft)).toBe(endpoint);
          if (input === 'click') {
            await page.getByRole('button', { name: 'page-7.md', exact: true }).click();
          } else {
            tabs[7].focus({ preventScroll: true });
            await userEvent.tab();
            expect(tab).toHaveFocus();
            await userEvent.keyboard('{Enter}');
          }
          await expect.poll(() => tab.getAttribute('aria-current')).toBe('page');
          await expect
            .poll(() => {
              const box = strip.getBoundingClientRect();
              const shown = tab.getBoundingClientRect();
              const room = Math.min(fullFade, (box.width - shown.width) / 2);
              const style = getComputedStyle(strip);
              return (
                Math.abs(parseFloat(style.scrollPaddingInlineStart) - room) < 0.5 &&
                Math.abs(parseFloat(style.scrollPaddingInlineEnd) - room) < 0.5 &&
                shown.left - box.left >= room - 1 &&
                box.right - shown.right >= room - 1
              );
            })
            .toBe(true);
          const clip = strip.getBoundingClientRect();
          const selected = tab.getBoundingClientRect();
          const clearance = Math.min(fullFade, (clip.width - selected.width) / 2);
          expect(clearance).toBeGreaterThan(0);
          const padding = getComputedStyle(strip);
          expect(parseFloat(padding.scrollPaddingInlineStart)).toBeCloseTo(clearance, 0);
          expect(parseFloat(padding.scrollPaddingInlineEnd)).toBeCloseTo(clearance, 0);
          expect(selected.left - clip.left).toBeGreaterThanOrEqual(clearance - 1);
          expect(clip.right - selected.right).toBeGreaterThanOrEqual(clearance - 1);
          const pixels = await tabStripEdgePixels(strip);
          for (const read of [pixels.left, pixels.right]) {
            expect(read(Math.floor(clearance / 2))).toBeGreaterThan(90);
            expect(read(Math.floor(clearance / 2))).toBeLessThan(165);
            expect(read(Math.ceil(clearance))).toBeLessThan(12);
          }
        }
      }
    }
  },
);
