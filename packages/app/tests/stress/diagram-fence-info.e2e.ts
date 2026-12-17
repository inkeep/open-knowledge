import { randomUUID } from 'node:crypto';
import { DocumentContentSchema } from '@inkeep/openknowledge-core/schemas/api';
import { documentContentUrl, expect, test, waitForActiveProviderSynced } from './_helpers';

for (const { block, label, seed, typed, saved } of [
  {
    block: 'MermaidFence',
    label: 'Mermaid',
    seed: '```mermaid title="Release flow"\ngraph LR\n  A-->B\n```\n',
    typed: 'graph LR\n  A-->C',
    saved: '```mermaid title="Release flow"\ngraph LR\n  A-->C\n```\n',
  },
  {
    block: 'MermaidFence',
    label: 'Mermaid (backticks in the text)',
    seed: '~~~mermaid title=`flow`\ngraph LR\n  A-->B\n~~~\n',
    typed: 'graph LR\n  A-->C',
    saved: '~~~mermaid title=`flow`\ngraph LR\n  A-->C\n~~~\n',
  },
  {
    block: 'MermaidFence',
    label: 'Mermaid (a hand-written tag with a line break in the text)',
    seed: '<MermaidFence chart="graph LR; A-->B" meta="Release\u00a0\nflow" />\n',
    typed: 'graph LR\n  A-->C',
    saved: '```mermaid Release\u00a0 flow\ngraph LR\n  A-->C\n```\n',
  },
  {
    block: 'MermaidFence',
    label: 'Mermaid (a hand-written tag with escaped line breaks in the text)',
    seed: '<MermaidFence chart="graph LR; A-->B" meta={"Release\u00a0\\r\\nflow\\rplan"} />\n',
    typed: 'graph LR\n  A-->C',
    saved: '```mermaid Release\u00a0 flow plan\ngraph LR\n  A-->C\n```\n',
  },
  {
    block: 'MathFence',
    label: 'Math Fence',
    seed: '```math title="Energy"\nE = mc^2\n```\n',
    typed: 'E = h\\nu',
    saved: '```math title="Energy"\nE = h\\nu\n```\n',
  },
]) {
  test(`FENCE-INFO: an edit to a ${label} block keeps the text after the fence language`, async ({
    page,
    api,
    workerServer,
  }) => {
    const documentPath = `fence-info-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([{ name: documentPath, markdown: `Before\n\n${seed}` }]);
    await page.goto(`/#/${documentPath}.md`);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await waitForActiveProviderSynced(page);

    const component = page.locator(
      `.ProseMirror:not(.composer-prosemirror) [data-component-name="${block}"]`,
    );
    await component.hover();
    await component.getByTestId('jsx-component-edit-btn').click();
    const dialog = page.getByRole('dialog');
    await dialog.locator('.cm-content').fill(typed);
    await dialog.getByRole('button', { name: 'Save changes' }).click();

    await expect
      .poll(async () => {
        const response = await page.request.get(
          documentContentUrl(`${documentPath}.md`, workerServer.baseURL),
          { headers: { 'openknowledge-connection-type': 'browser' } },
        );
        return DocumentContentSchema.parse(await response.json()).content;
      })
      .toBe(`Before\n\n${saved}`);
  });
}
