import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, stubAgentCatalog, test, waitForActiveProviderSynced } from './_helpers';

const editable = '.ProseMirror:not(.composer-prosemirror):visible';

async function sharedDocument(page: Page) {
  return page.evaluate(() => {
    const editor = window.__activeEditor;
    const provider = window.__activeProvider;
    if (!editor || !provider) throw new Error('Missing collaborative editor');
    return {
      blocks: editor.state.doc.content.content.map((node) =>
        node.isTextblock ? node.textContent : node.type.name,
      ),
      markdown: provider.document.getText('source').toString(),
      synced: provider.isSynced && !provider.hasUnsyncedChanges,
    };
  });
}

for (const { side, initial, paragraph, expected } of [
  { side: 'before', initial: ['a', '---'], paragraph: 0, expected: ['Z', '---'] },
  { side: 'after', initial: ['---', 'a'], paragraph: 1, expected: ['---', 'Z'] },
]) {
  test(`typing ${side} a divider preserves it after a peer removes the last text`, async ({
    api,
    browser,
    baseURL,
    page,
  }) => {
    const name = `lost-caret-${randomUUID()}`;
    await api.seedDocs([{ name, markdown: `${initial.join('\n\n')}\n` }]);
    const context = await browser.newContext({ baseURL });
    try {
      const peer = await context.newPage();
      const pages = [page, peer];
      const expectSettled = async (blocks: string[]) => {
        for (const client of pages) {
          await expect
            .poll(() => sharedDocument(client))
            .toEqual({
              blocks: blocks.map((block) => (block === '---' ? 'thematicBreak' : block)),
              markdown: `${blocks.join('\n\n')}\n`,
              synced: true,
            });
        }
      };
      for (const client of pages) {
        await stubAgentCatalog(client);
        await client.goto(`/#/${name}.md`);
        await waitForActiveProviderSynced(client);
        await expect(client.locator(editable)).toBeEditable();
      }
      await expectSettled(initial);
      await page.bringToFront();
      await page.evaluate((index) => {
        const editor = window.__activeEditor;
        if (!editor) throw new Error('Missing editor');
        editor.view.focus();
        const { doc } = editor.state;
        const end = index === 0 ? doc.child(0).nodeSize - 1 : doc.content.size - 1;
        editor.commands.setTextSelection(end);
      }, paragraph);
      await expect(page.locator(editable)).toBeFocused();
      expect(
        await page.evaluate(() => window.__activeEditor?.state.selection.$head.parent.textContent),
      ).toBe('a');
      await peer.evaluate((index) => {
        const editor = window.__activeEditor;
        if (!editor) throw new Error('Missing peer editor');
        const { doc, tr } = editor.state;
        const start = index === 0 ? 0 : doc.child(0).nodeSize;
        editor.view.dispatch(tr.delete(start, start + doc.child(index).nodeSize));
      }, paragraph);
      await expectSettled(['---']);
      await expect(page.locator(editable)).toBeFocused();
      const restored = await page.evaluate(() => {
        const editor = window.__activeEditor;
        const dom = document.getSelection();
        if (!editor || !dom?.anchorNode || !dom.focusNode) throw new Error('Missing selection');
        return {
          selection: editor.state.selection.toJSON(),
          empty: editor.state.selection.empty,
          anchor: editor.view.posAtDOM(dom.anchorNode, dom.anchorOffset),
          head: editor.view.posAtDOM(dom.focusNode, dom.focusOffset),
        };
      });
      await page.keyboard.type('Z');
      await expectSettled(expected);
      expect(restored).toEqual({
        selection: { type: 'gapcursor', pos: paragraph },
        empty: true,
        anchor: paragraph,
        head: paragraph,
      });
    } finally {
      await context.close();
    }
  });
}
