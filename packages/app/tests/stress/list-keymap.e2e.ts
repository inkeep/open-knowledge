import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  type ApiHelpers,
  expect,
  test,
  waitForPmCaretAt,
  waitForActiveProviderSynced as waitForProvider,
} from './_helpers';

async function getYText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const provider = window.__activeProvider;
    return provider?.document?.getText('source')?.toString() ?? '';
  });
}

async function seedMarkdown(api: ApiHelpers, page: Page, documentPath: string, markdown: string) {
  await api.replaceDoc(documentPath, markdown);
  await expect.poll(() => getYText(page)).toContain(markdown.split('\n')[0]?.trim() || '');
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).not.toBeEmpty();
}

async function openDoc(api: ApiHelpers, page: Page, documentPath: string) {
  await api.createPage(`${documentPath}.md`);
  await api.testReset(documentPath);
  await page.goto(`/#/${documentPath}.md`);
  await waitForProvider(page);
  await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
}

function uniquePath(label: string): string {
  return `test-listkeymap-${label}-${randomUUID().slice(0, 8)}`;
}

test.describe('OQ1: Tab/Shift-Tab scoping by cursor context', () => {
  test('Tab keeps a paragraph after a list outside the list and retains editor focus', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('tab-after-list');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- First\n- Second\n\nAfter\n');
    const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
    const paragraph = editor.locator('p').filter({ hasText: /^After$/ });
    await paragraph.click();
    await page.keyboard.press('Home');
    await waitForPmCaretAt(page, { text: 'After', edge: 'start' });

    await page.keyboard.press('Tab');

    await expect(editor).toBeFocused();
    expect(await paragraph.evaluate((element) => element.closest('li') === null)).toBe(true);
    await waitForPmCaretAt(page, { text: 'After', edge: 'start' });
  });

  test('Tab inside a tableCell advances to the next cell (list keymap does NOT hijack)', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('tab-tablecell');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '| a | b |\n| - | - |\n| 1 | 2 |\n');

    const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
    const cellOne = editor.locator('td').filter({ hasText: /^1$/ });
    await cellOne.click();
    await expect(editor).toBeFocused();
    await page.keyboard.press('End');

    await waitForPmCaretAt(page, { text: '1', edge: 'end' });

    const cellBeforeText = await page.evaluate(() => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return null;
      let el: Node | null = sel.anchorNode;
      while (el) {
        if (el.nodeType === 1 && (el as Element).matches('td,th')) {
          return (el as Element).textContent?.trim() ?? '';
        }
        el = el.parentNode;
      }
      return null;
    });
    expect(cellBeforeText).toBe('1');

    await editor.press('Tab');

    await expect
      .poll(() =>
        page.evaluate(() => {
          const sel = window.getSelection();
          if (!sel || sel.rangeCount === 0) return null;
          let el: Node | null = sel.anchorNode;
          while (el) {
            if (el.nodeType === 1 && (el as Element).matches('td,th')) {
              return (el as Element).textContent?.trim() ?? '';
            }
            el = el.parentNode;
          }
          return null;
        }),
      )
      .toBe('2');

    const stillInTable = await page.evaluate(() => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return false;
      let el: Node | null = sel.anchorNode;
      while (el) {
        if (el.nodeType === 1 && (el as Element).matches('td,th')) return true;
        el = el.parentNode;
      }
      return false;
    });
    expect(stillInTable).toBe(true);

    const ytext = await getYText(page);
    expect(ytext).toContain('| 1 | 2 |');
    expect(ytext).not.toMatch(/^ {2}/m);
  });

  test('Enter at end of a non-empty bullet item creates a new bullet', async ({ page, api }) => {
    const documentPath = uniquePath('enter-bullet');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- sf\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li').first().click();
    await page.keyboard.press('End');
    await waitForPmCaretAt(page, { text: 'sf', edge: 'end' });

    await page.keyboard.press('Enter');
    await expect.poll(() => getYText(page)).toMatch(/^- sf\n- ?$/m);
  });

  test('Backspace on the empty line after a list merges back in (no stray bullet)', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('bksp-after-list');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- item one\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li').first().click();
    await page.keyboard.press('End');
    await waitForPmCaretAt(page, { text: 'item one', edge: 'end' });

    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Backspace');

    await expect.poll(() => getYText(page).then((t) => t.trim())).toBe('- item one');
    const ytext = await getYText(page);
    expect(ytext).not.toMatch(/^- *$/m);
  });

  test('Backspace on an empty nested item removes it (does not toggle the bullet)', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('bksp-nested-empty');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- top\n  - sub\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li li').first().click();
    await page.keyboard.press('End');
    await waitForPmCaretAt(page, { text: 'sub', edge: 'end' });

    await page.keyboard.press('Enter');
    await page.keyboard.press('Backspace');

    await expect.poll(() => getYText(page)).toMatch(/^- top\n {2}- sub\n?$/m);
    const ytext = await getYText(page);
    expect(ytext.match(/- sub/g)?.length).toBe(1);
    expect(ytext).not.toMatch(/- *\n {2}- *\n {2}- /);
  });

  test('Typing "1. " below a bullet list starts a numbered list, not another bullet', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('ordered-after-bullet');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- bullet item\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li').first().click();
    await page.keyboard.press('End');
    await waitForPmCaretAt(page, { text: 'bullet item', edge: 'end' });

    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('1. numbered item');

    await expect.poll(() => getYText(page)).toMatch(/^1\. numbered item$/m);
    const ytext = await getYText(page);
    expect(ytext).toContain('- bullet item');
    expect(ytext).not.toMatch(/^- *$/m);
  });
});

test.describe('Nested list-item boundary merges (Backspace/Delete)', () => {
  test('Backspace merging into a previous item with a nested sublist does not orphan the merged item', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('bksp-merge-sublist');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- [ ] top\n  - [ ] child\n- [ ] next\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li', { hasText: 'next' }).last().click();
    await page.keyboard.press('Home');
    await waitForPmCaretAt(page, { text: 'next', edge: 'start' });

    await page.keyboard.press('Backspace');

    await expect.poll(() => getYText(page)).toContain('childnext');
    const ytext = await getYText(page);
    expect(ytext).not.toMatch(/\n\nnext/);
    expect(ytext).toContain('- [ ] top');
  });

  test('Delete at the end of a nested item merges the next top-level item at the correct depth', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('del-merge-depth');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- [ ] a\n  - [ ] b\n  - [ ] c\n- [ ] d\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li').filter({ hasText: /^c$/ }).last().click();
    await page.keyboard.press('End');
    await waitForPmCaretAt(page, { text: 'c', edge: 'end' });

    await page.keyboard.press('Delete');

    await expect.poll(() => getYText(page)).toMatch(/^ {2}- \[ \] cd$/m);
    const ytext = await getYText(page);
    expect(ytext).toContain('- [ ] a');
    expect(ytext).not.toMatch(/^ {2}- d$/m);
    expect(ytext).not.toMatch(/^- d$/m);
  });
});

test.describe('Enter and Tab in lists and code blocks write the matching markdown', () => {
  test('Tab inside a listItem increases list depth', async ({ page, api }) => {
    const documentPath = uniquePath('tab-listitem');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- first\n- second\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li').nth(1).click();
    await page.keyboard.press('End');

    await waitForPmCaretAt(page, { text: 'second', edge: 'end' });

    await page.keyboard.press('Tab');

    await expect.poll(() => getYText(page)).toMatch(/ {2}[-*+] second/);
    const ytext = await getYText(page);
    expect(ytext).toContain('- first');
  });

  test('Shift-Tab inside a nested listItem lifts it one level', async ({ page, api }) => {
    const documentPath = uniquePath('shifttab-nested');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- top\n  - nested\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    const nestedLi = page.locator('.ProseMirror li li').first();
    await nestedLi.click();
    await page.keyboard.press('End');

    await waitForPmCaretAt(page, { text: 'nested', edge: 'end' });

    await page.keyboard.press('Shift+Tab');

    await expect.poll(() => getYText(page)).toMatch(/^- top\n- nested/m);
  });

  test('Enter at end of a non-empty ordered item creates a new ordered item', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('enter-ordered');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '1. sf\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li').first().click();
    await page.keyboard.press('End');
    await waitForPmCaretAt(page, { text: 'sf', edge: 'end' });

    await page.keyboard.press('Enter');
    await expect.poll(() => getYText(page)).toMatch(/^1\. sf\n2\. ?$/m);
  });

  test('Enter at end of a task item creates a new task item that keeps its checkbox', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('enter-task');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- [ ] sf\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li').first().click();
    await page.keyboard.press('End');
    await waitForPmCaretAt(page, { text: 'sf', edge: 'end' });

    await page.keyboard.press('Enter');
    await expect.poll(() => getYText(page)).toMatch(/^- \[ \] sf\n- \[ \] \S/m);
    await expect(page.locator('.ProseMirror li input[type="checkbox"]')).toHaveCount(2);

    await page.keyboard.type('next');
    await expect.poll(() => getYText(page)).toMatch(/^- \[ \] sf\n- \[ \] next$/m);
    await expect(page.locator('.ProseMirror li input[type="checkbox"]')).toHaveCount(2);
  });

  test('Enter at end of an all-ones ordered list repeats the list number', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('enter-ordered-ones');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '1. a\n1. b\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li').nth(1).click();
    await page.keyboard.press('End');
    await waitForPmCaretAt(page, { text: 'b', edge: 'end' });

    await page.keyboard.press('Enter');
    await page.keyboard.type('c');
    await expect.poll(() => getYText(page)).toMatch(/^1\. a\n1\. b\n1\. c$/m);
  });

  test('Enter at end of a checked task item starts an unchecked task item', async ({
    page,
    api,
  }) => {
    const documentPath = uniquePath('enter-task-checked');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '- [x] done\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror li').first().click();
    await page.keyboard.press('End');
    await waitForPmCaretAt(page, { text: 'done', edge: 'end' });

    await page.keyboard.press('Enter');
    await page.keyboard.type('todo');
    await expect.poll(() => getYText(page)).toMatch(/^- \[x\] done\n- \[ \] todo$/m);
    await expect(page.locator('.ProseMirror li input[type="checkbox"]').nth(1)).not.toBeChecked();
  });

  test('Tab inside a codeBlock inserts 2 spaces', async ({ page, api }) => {
    const documentPath = uniquePath('tab-codeblock');
    await openDoc(api, page, documentPath);
    await seedMarkdown(api, page, documentPath, '```\nfirst\n```\n');

    await page.locator('.ProseMirror:not(.composer-prosemirror)').focus();
    await page.locator('.ProseMirror pre code').click();
    await page.keyboard.press('End');

    await page.keyboard.press('Tab');

    await expect.poll(() => getYText(page)).toMatch(/first {2}/);
    const ytext = await getYText(page);
    expect(ytext).toContain('```');
    expect(ytext).not.toMatch(/^- /m);
  });
});
