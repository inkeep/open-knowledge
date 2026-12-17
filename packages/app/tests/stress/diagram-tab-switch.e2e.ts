import type { Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';
import { browserTabSessionStorageKey } from './_helpers/tab-session-storage-key.ts';

const NOTES_DOC = 'diagram-tabs-notes.md';
const DIAGRAMS_DOC = 'diagram-tabs-diagrams.md';
const FLOW_DOC = 'diagram-tabs-flow.mmd';

const DIAGRAMS_MARKDOWN = [
  '# Diagrams',
  '',
  '```mermaid',
  'flowchart TD',
  '  A[Draft] --> B[Review]',
  '  B --> C[Publish]',
  '```',
  '',
  '```mermaid',
  'sequenceDiagram',
  '  Alice->>Bob: Hello',
  '  Bob-->>Alice: Hi',
  '```',
  '',
].join('\n');

const FLOW_SOURCE = 'flowchart LR\n  A[Plan] --> B[Build] --> C[Ship]\n';

type KeptDiagrams = { __keptDiagrams?: Record<string, Element[]> };

function readyDiagrams(documentPath: string): string {
  return `[data-ok-activity-host="${documentPath}"] [data-component-type="mermaid"].mermaid-ready .mw-svg-host > svg`;
}

async function expectVisibleDiagrams(page: Page, documentPath: string, count: number) {
  const diagrams = page.locator(readyDiagrams(documentPath));
  await expect(diagrams).toHaveCount(count);
  await expect(diagrams.filter({ visible: true })).toHaveCount(count);
}

function editorTab(page: Page, name: string) {
  return page.getByRole('main').getByRole('button', { name, exact: true });
}

async function openTabs(
  page: Page,
  storageKey: string,
  openTabs: string[],
  activeTabId: string,
): Promise<void> {
  await page.addInitScript(
    ({ key, tabs, active }) => {
      window.localStorage.setItem(
        key,
        JSON.stringify({
          updatedAt: '2026-10-27T00:00:00.000Z',
          panes: [
            { id: 'pane-main', openTabs: tabs, pinnedTabIds: [], activeTabId: active, size: 100 },
          ],
          focusedPaneId: 'pane-main',
        }),
      );
    },
    { key: storageKey, tabs: openTabs, active: activeTabId },
  );
}

async function keepDiagrams(page: Page, documentPath: string): Promise<void> {
  await page.evaluate(
    ({ selector, key }) => {
      const scope = window as unknown as KeptDiagrams;
      scope.__keptDiagrams = {
        ...scope.__keptDiagrams,
        [key]: Array.from(document.querySelectorAll(selector)),
      };
    },
    { selector: readyDiagrams(documentPath), key: documentPath },
  );
}

async function showsKeptDiagrams(page: Page, documentPath: string): Promise<boolean> {
  return page.evaluate(
    ({ selector, key }) => {
      const kept = (window as unknown as KeptDiagrams).__keptDiagrams?.[key] ?? [];
      const shown = Array.from(document.querySelectorAll(selector));
      return (
        kept.length > 0 && shown.length === kept.length && shown.every((svg, i) => svg === kept[i])
      );
    },
    { selector: readyDiagrams(documentPath), key: documentPath },
  );
}

test('switching back to a tab shows the diagrams it already rendered', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([
    { name: NOTES_DOC, markdown: '# Notes\n\nPlain text.\n' },
    { name: DIAGRAMS_DOC, markdown: DIAGRAMS_MARKDOWN },
    { name: FLOW_DOC, markdown: FLOW_SOURCE },
  ]);
  const storageKey = await browserTabSessionStorageKey(workerServer.baseURL);
  await openTabs(page, storageKey, [NOTES_DOC, DIAGRAMS_DOC], NOTES_DOC);
  await page.goto(`/#/${NOTES_DOC}`);
  await waitForActiveProviderSynced(page);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  const notes = page.getByRole('heading', { name: 'Notes', exact: true });
  await expect(notes).toBeVisible();
  await editorTab(page, DIAGRAMS_DOC).click();
  await expectVisibleDiagrams(page, DIAGRAMS_DOC, 2);
  await keepDiagrams(page, DIAGRAMS_DOC);

  await page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name: FLOW_DOC, exact: true })
    .dblclick();
  await expectVisibleDiagrams(page, FLOW_DOC, 1);
  await keepDiagrams(page, FLOW_DOC);

  await editorTab(page, NOTES_DOC).click();
  await expect(notes).toBeVisible();
  await editorTab(page, DIAGRAMS_DOC).click();
  await expectVisibleDiagrams(page, DIAGRAMS_DOC, 2);
  expect(await showsKeptDiagrams(page, DIAGRAMS_DOC)).toBe(true);

  await editorTab(page, NOTES_DOC).click();
  await expect(notes).toBeVisible();
  await editorTab(page, FLOW_DOC).click();
  await expectVisibleDiagrams(page, FLOW_DOC, 1);
  expect(await showsKeptDiagrams(page, FLOW_DOC)).toBe(true);
});
