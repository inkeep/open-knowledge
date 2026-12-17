import { randomUUID } from 'node:crypto';
import type { CDPSession } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';

const MARKDOWN = `First claim.[^1] Third claim.[^3] Named claim.[^source]

[^3]: Third note.

[^1]: First note.

[^source]: Named note.
`;

async function renderedTextOfNotes(cdp: CDPSession): Promise<string[]> {
  const { root } = await cdp.send('DOM.getDocument');
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', {
    nodeId: root.nodeId,
    selector: `${EDITOR} [data-footnote-def]`,
  });
  return Promise.all(
    nodeIds.map(async (nodeId) => {
      const { nodes } = await cdp.send('Accessibility.queryAXTree', { nodeId, role: 'StaticText' });
      return nodes.map((node) => String(node.name?.value)).join('');
    }),
  );
}

test('each footnote in the list shows the label of its reference', async ({ page, api }) => {
  const documentPath = `footnote-list-label-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: MARKDOWN }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator(`${EDITOR} sup[data-footnote-ref]`)).toHaveText([
    '[1]',
    '[3]',
    '[source]',
  ]);

  const cdp = await page.context().newCDPSession(page);
  await expect
    .poll(() => renderedTextOfNotes(cdp))
    .toEqual([
      expect.stringMatching(/^3\.Third note\./),
      expect.stringMatching(/^1\.First note\./),
      expect.stringMatching(/^source\.Named note\./),
    ]);
});
