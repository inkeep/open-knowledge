import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, stubAgentCatalog, test, waitForActiveProviderSynced } from './_helpers';

const initial = ['North', 'Alpha', 'Bravo', 'Delta', 'South'];
const editor = '.ProseMirror:not(.composer-prosemirror):visible';

async function place(page: Page, from: number, to = from) {
  await page.evaluate(
    ({ from, to }) => {
      const active = window.__activeEditor;
      if (!active) throw new Error('Missing active editor');
      active.view.focus();
      active.commands.setTextSelection({ from, to });
    },
    { from, to },
  );
  await expect(page.locator(editor)).toBeFocused();
  expect(await selection(page)).toEqual([from, to, to]);
}

function selection(page: Page) {
  return page.evaluate(() => {
    const active = window.__activeEditor;
    const dom = document.getSelection();
    if (!active || !dom?.focusNode) throw new Error('Missing editor selection');
    const { anchor, head } = active.state.selection;
    return [anchor, head, active.view.posAtDOM(dom.focusNode, dom.focusOffset)];
  });
}

async function expectShared(pages: Page[], paragraphs: string[]) {
  for (const page of pages) {
    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = window.__activeEditor;
          const provider = window.__activeProvider;
          if (!active || !provider) throw new Error('Missing collaborative editor');
          return {
            paragraphs: active.state.doc.content.content.map((node) => node.textContent),
            source: provider.document.getText('source').toString().split(/\n+/).filter(Boolean),
            synced: provider.isSynced && !provider.hasUnsyncedChanges,
          };
        }),
      )
      .toEqual({ paragraphs, source: paragraphs.filter(Boolean), synced: true });
  }
}

const scenarios = [
  { edit: 'undoing Enter', line: '', before: 15, after: 15, typed: 'KBravo' },
  { edit: 'undoing a typed line', line: 'Z', before: 16, after: 15, typed: 'KBravo' },
  {
    edit: 'undoing a paste from inside the inserted paragraphs',
    html: '<p data-pm-slice="0 1 []">Cedar</p><p>Birch</p>',
    before: 27,
    after: 15,
    typed: 'KBravo',
  },
  {
    edit: 'undoing a paste with the caret in the surviving paragraph',
    html: '<p>Cedar</p><p>Birch</p>',
    before: 29,
    after: 15,
    typed: 'KBravo',
  },
  {
    edit: 'a peer deletes the current paragraph',
    peerEdit: 'delete',
    before: 17,
    after: 15,
    typed: 'KDelta',
  },
  {
    edit: 'a peer joins the current paragraph to the previous one',
    peerEdit: 'join',
    before: 17,
    after: 20,
    typed: 'KDelta',
  },
  {
    edit: 'a peer deletes the preceding paragraph',
    peerEdit: 'delete',
    before: 24,
    after: 17,
    typed: 'DeKlta',
  },
] as const;

for (const scenario of scenarios) {
  const { edit, before, after, typed } = scenario;
  test(`where the next key lands after ${edit}`, async ({ api, baseURL, browser, page }) => {
    const name = `caret-${randomUUID()}`;
    await api.seedDocs([{ name, markdown: `${initial.join('\n\n')}\n` }]);
    const context = await browser.newContext({ baseURL });
    try {
      const peer = await context.newPage();
      const pages = [page, peer];
      for (const writer of pages) {
        await stubAgentCatalog(writer);
        await writer.goto(`/#/${name}.md`);
        await waitForActiveProviderSynced(writer);
        await expect(writer.locator(editor)).toBeEditable();
      }
      await expectShared(pages, initial);

      const remaining = initial.slice();
      if (!('peerEdit' in scenario)) {
        await place(page, 13);
        const inserted = initial.slice();
        if ('line' in scenario) {
          await page.keyboard.press('Enter');
          if (scenario.line) await page.keyboard.type(scenario.line);
          inserted.splice(2, 0, scenario.line);
        } else {
          await page.locator(editor).evaluate((target, html) => {
            const data = new DataTransfer();
            data.setData('text/html', html);
            data.setData('text/plain', 'Cedar\n\nBirch');
            target.dispatchEvent(
              new ClipboardEvent('paste', {
                bubbles: true,
                cancelable: true,
                clipboardData: data,
              }),
            );
          }, scenario.html);
          inserted.splice(2, 0, 'Cedar', 'Birch');
        }
        await expectShared(pages, inserted);
        expect(await selection(page)).toEqual([before, before, before]);
        await page.keyboard.press('ControlOrMeta+z');
      } else {
        await place(page, before);
        if (scenario.peerEdit === 'join') {
          await place(peer, 15);
          remaining.splice(1, 2, 'AlphaBravo');
        } else {
          await place(peer, 15, 22);
          remaining.splice(2, 1);
        }
        await peer.keyboard.press('Backspace');
      }

      await expectShared(pages, remaining);
      await expect(page.locator(editor)).toBeFocused();
      const caret = await selection(page);
      await page.keyboard.type('K');
      expect(caret).toEqual([after, after, after]);
      remaining[2] = typed;
      await expectShared(pages, remaining);
    } finally {
      await context.close();
    }
  });
}
