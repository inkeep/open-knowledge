import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  type ApiHelpers,
  expect,
  test,
  waitForActiveProviderSynced,
  waitForPmCaretAt,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const TAB_PILLS = '.tabs-tablist [role="tab"]';

const TWO_TABS_MD = `Before the tabs.

<Tabs>

<Tab label="macOS">

Install the macOS app.

</Tab>

<Tab label="Windows">

Install the Windows app.

</Tab>

</Tabs>

After the tabs.
`;

const NESTED_MD = `Before the tabs.

<Tabs>

<Tab label="Guide">

<Tabs>

<Tab label="Inner one">

Inner one text.

</Tab>

<Tab label="Inner two">

Inner two text.

</Tab>

</Tabs>

</Tab>

<Tab label="Setup">

<Accordion title="Details">

Accordion body.

</Accordion>

After the accordion.

</Tab>

</Tabs>

After the tabs.
`;

interface Move {
  name: string;
  markdown: string;
  open: string[];
  start: string;
  edge: 'start' | 'end';
  arrow: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';
  shown: string;
  typed: string;
}

const MOVES: Move[] = [
  {
    name: 'ArrowUp from the start of a panel goes to the line above the Tabs block',
    markdown: TWO_TABS_MD,
    open: ['Windows'],
    start: 'Install the Windows app.',
    edge: 'start',
    arrow: 'ArrowUp',
    shown: 'Install the Windows app.',
    typed: 'Before the tabs.X',
  },
  {
    name: 'ArrowLeft from the start of a panel goes to the line above the Tabs block',
    markdown: TWO_TABS_MD,
    open: ['Windows'],
    start: 'Install the Windows app.',
    edge: 'start',
    arrow: 'ArrowLeft',
    shown: 'Install the Windows app.',
    typed: 'Before the tabs.X',
  },
  {
    name: 'ArrowDown from the end of a panel goes to the line below the Tabs block',
    markdown: TWO_TABS_MD,
    open: ['macOS'],
    start: 'Install the macOS app.',
    edge: 'end',
    arrow: 'ArrowDown',
    shown: 'Install the macOS app.',
    typed: 'XAfter the tabs.',
  },
  {
    name: 'ArrowRight from the end of a panel goes to the line below the Tabs block',
    markdown: TWO_TABS_MD,
    open: ['macOS'],
    start: 'Install the macOS app.',
    edge: 'end',
    arrow: 'ArrowRight',
    shown: 'Install the macOS app.',
    typed: 'XAfter the tabs.',
  },
  {
    name: 'ArrowDown from the line above goes into the open first panel',
    markdown: TWO_TABS_MD,
    open: ['macOS'],
    start: 'Before the tabs.',
    edge: 'end',
    arrow: 'ArrowDown',
    shown: 'Install the macOS app.',
    typed: 'XInstall the macOS app.',
  },
  {
    name: 'ArrowDown from the line above goes into the open second panel, past the hidden first one',
    markdown: TWO_TABS_MD,
    open: ['Windows'],
    start: 'Before the tabs.',
    edge: 'end',
    arrow: 'ArrowDown',
    shown: 'Install the Windows app.',
    typed: 'XInstall the Windows app.',
  },
  {
    name: 'ArrowUp from the line below goes into the open last panel',
    markdown: TWO_TABS_MD,
    open: ['Windows'],
    start: 'After the tabs.',
    edge: 'start',
    arrow: 'ArrowUp',
    shown: 'Install the Windows app.',
    typed: 'Install the Windows app.X',
  },
  {
    name: 'ArrowUp from the line below goes into the open first panel, past the hidden last one',
    markdown: TWO_TABS_MD,
    open: ['macOS'],
    start: 'After the tabs.',
    edge: 'start',
    arrow: 'ArrowUp',
    shown: 'Install the macOS app.',
    typed: 'Install the macOS app.X',
  },
  {
    name: 'ArrowDown into a panel that starts with nested Tabs lands in the open inner panel',
    markdown: NESTED_MD,
    open: ['Guide', 'Inner two'],
    start: 'Before the tabs.',
    edge: 'end',
    arrow: 'ArrowDown',
    shown: 'Inner two text.',
    typed: 'XInner two text.',
  },
  {
    name: 'ArrowUp into a panel that ends with nested Tabs lands in the open inner panel',
    markdown: NESTED_MD,
    open: ['Guide', 'Inner one'],
    start: 'After the tabs.',
    edge: 'start',
    arrow: 'ArrowUp',
    shown: 'Inner one text.',
    typed: 'Inner one text.X',
  },
  {
    name: 'ArrowDown into a panel that starts with a closed Accordion skips its hidden body',
    markdown: NESTED_MD,
    open: ['Setup'],
    start: 'Before the tabs.',
    edge: 'end',
    arrow: 'ArrowDown',
    shown: 'After the accordion.',
    typed: 'XAfter the accordion.',
  },
];

function readSource(page: Page): Promise<string> {
  return page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? '');
}

function caretIsShown(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const node = document.getSelection()?.focusNode ?? null;
    const element = node instanceof Element ? node : (node?.parentElement ?? null);
    return element?.checkVisibility() ?? false;
  });
}

function pill(page: Page, label: string) {
  return page.locator(TAB_PILLS).filter({ hasText: label });
}

async function openDocument(page: Page, api: ApiHelpers, move: Move): Promise<void> {
  const documentPath = `tabs-gap-cursor-${randomUUID().slice(0, 8)}`;
  await api.createPage(`${documentPath}.md`);
  await api.replaceDoc(documentPath, move.markdown);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await page.waitForSelector(EDITOR);
  for (const label of move.open) {
    await pill(page, label).click();
    await expect(pill(page, label)).toHaveAttribute('aria-selected', 'true');
  }
  await expect(page.getByText(move.shown)).toBeVisible();
}

test.describe('Tabs and the gap cursor', () => {
  for (const move of MOVES) {
    test(move.name, async ({ page, api }) => {
      await openDocument(page, api, move);
      const pillCount = await page.locator(TAB_PILLS).count();

      await page.getByText(move.start).click();
      await page.keyboard.press(move.edge === 'start' ? 'Home' : 'End');
      await waitForPmCaretAt(page, { text: move.start, edge: move.edge });
      await page.keyboard.press(move.arrow);

      await expect(page.locator('.tabs .ProseMirror-gapcursor')).toHaveCount(0);
      await expect.poll(() => caretIsShown(page)).toBe(true);
      await expect(page.getByText(move.shown)).toBeVisible();
      for (const label of move.open) {
        await expect(pill(page, label)).toHaveAttribute('aria-selected', 'true');
      }
      await page.keyboard.type('X');
      await expect.poll(() => readSource(page)).toContain(move.typed);
      await expect(page.locator(TAB_PILLS)).toHaveCount(pillCount);
    });
  }
});
