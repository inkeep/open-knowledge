import { randomUUID } from 'node:crypto';
import { DocumentContentSchema } from '@inkeep/openknowledge-core/schemas/api';
import type { Locator, Page } from '@playwright/test';
import {
  type ApiHelpers,
  documentContentUrl,
  expect,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

async function readDocumentContent(page: Page, pageName: string): Promise<string> {
  const response = await page.request.get(documentContentUrl(`${pageName}.md`), {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  expect(response.ok()).toBe(true);
  return DocumentContentSchema.parse(await response.json()).content;
}

async function renderedLines(text: Locator): Promise<string[]> {
  return text.evaluate((element) => {
    const node = element.firstChild;
    if (!(node instanceof Text)) throw new Error('label has no single text node');
    const range = document.createRange();
    const lines = [''];
    let lineTop: number | null = null;
    for (let i = 0; i < node.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const box = range.getClientRects()[0];
      if (box) {
        if (lineTop !== null && Math.abs(box.top - lineTop) > 2) lines.push('');
        lineTop = box.top;
      }
      lines[lines.length - 1] += node.data[i];
    }
    return lines;
  });
}

async function openDiagram(page: Page, api: ApiHelpers, documentPath: string, flowchart: string) {
  await api.createPage(`${documentPath}.md`);
  await api.replaceDoc(documentPath, `# Diagram\n\n\`\`\`mermaid\n${flowchart}\n\`\`\`\n`);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page, { timeout: 15_000 });
  return page.locator('[data-component-type="mermaid"].mermaid-ready');
}

test('mermaid canvas renders a flowchart and Escape cancels an in-place label edit', async ({
  page,
  api,
}) => {
  const documentPath = `mermaid-${randomUUID().slice(0, 8)}`;
  const diagram = await openDiagram(
    page,
    api,
    documentPath,
    'flowchart TD\n  A[Start] --> B[Finish]',
  );
  const startLabel = diagram.locator('.nodeLabel', { hasText: 'Start' });
  await expect(startLabel).toBeVisible();
  await expect(diagram.locator('.nodeLabel', { hasText: 'Finish' })).toBeVisible();

  await startLabel.dblclick();
  const editing = diagram.locator('[contenteditable="true"]');
  await expect(editing).toHaveText('Start');
  await page.keyboard.type('Cancelled');
  await expect(editing).toHaveText('Cancelled');
  await expect
    .poll(() => readDocumentContent(page, documentPath), { timeout: 10_000 })
    .toContain('Cancelled');
  await page.keyboard.press('Escape');

  await expect(editing).toHaveCount(0);
  await expect(startLabel).toHaveText('Start');
  await expect
    .poll(() => readDocumentContent(page, documentPath), { timeout: 10_000 })
    .not.toContain('Cancelled');
  expect(await readDocumentContent(page, documentPath)).toContain('A[Start] --> B[Finish]');
});

test('editing a long wrapped label keeps the line layout mermaid rendered', async ({
  page,
  api,
}) => {
  const diagram = await openDiagram(
    page,
    api,
    `mermaid-long-label-${randomUUID().slice(0, 8)}`,
    'flowchart TD\n  A[Start] --> B{A browser action, a call that leaves the sandbox, or an OpenKnowledge tool that always asks?}',
  );
  const text = diagram.locator('.nodeLabel', { hasText: 'A browser action' }).locator('p');
  await expect(text).toBeVisible();
  const rendered = await renderedLines(text);
  expect(rendered.length).toBeGreaterThan(1);
  const renderedWhiteSpace = await text.evaluate((element) => getComputedStyle(element).whiteSpace);

  await text.dblclick();
  await expect(text).toHaveAttribute('contenteditable', 'true');

  expect(await renderedLines(text)).toEqual(rendered);
  expect(await text.evaluate((element) => getComputedStyle(element).whiteSpace)).toBe(
    renderedWhiteSpace,
  );
});

test('Escape restores a formatted label exactly as mermaid rendered it', async ({ page, api }) => {
  const diagram = await openDiagram(
    page,
    api,
    `mermaid-formatted-${randomUUID().slice(0, 8)}`,
    'flowchart TD\n  A["`**bold** text`"] --> B[Finish]',
  );
  const label = diagram.locator('.nodeLabel', { hasText: 'bold text' });
  await expect(label.locator('strong')).toHaveText('bold');

  await label.dblclick();
  await expect(diagram.locator('[contenteditable="true"]')).toHaveCount(1);
  await page.keyboard.press('Escape');

  await expect(diagram.locator('[contenteditable="true"]')).toHaveCount(0);
  await expect(label).toHaveText('bold text');
  await expect(label.locator('strong')).toHaveText('bold');
});

async function editedNodeLayout(label: Locator) {
  return label.evaluate((element) => {
    const node = element.closest('g.node');
    const neighbour = [...(element.closest('svg')?.querySelectorAll('g.node') ?? [])].find(
      (candidate) => candidate !== node,
    );
    const shape = node?.querySelector('rect');
    const next = neighbour?.querySelector('rect');
    if (!shape || !next) throw new Error('flowchart nodes not found');
    const range = document.createRange();
    range.selectNodeContents(element);
    const text = range.getBoundingClientRect();
    const box = shape.getBoundingClientRect();
    return {
      width: box.width,
      textInside: text.left >= box.left - 1 && text.right <= box.right + 1,
      clearOfNeighbour: box.right <= next.getBoundingClientRect().left,
    };
  });
}

test('a node grows to fit its label while it is typed into, before Enter', async ({
  page,
  api,
}) => {
  const diagram = await openDiagram(
    page,
    api,
    `mermaid-grow-${randomUUID().slice(0, 8)}`,
    'flowchart LR\n  A[Start] --> B[Finish]',
  );
  const label = diagram.locator('.nodeLabel', { hasText: 'Start' }).locator('p');
  await expect(label).toBeVisible();
  const before = await editedNodeLayout(label);

  await label.dblclick();
  await expect(label).toHaveAttribute('contenteditable', 'true');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.type(' and a much longer label');

  await expect
    .poll(async () => (await editedNodeLayout(label)).textInside, { timeout: 5_000 })
    .toBe(true);
  const grown = await editedNodeLayout(label);
  expect(grown.width).toBeGreaterThan(before.width);
  expect(grown.clearOfNeighbour).toBe(true);
  await expect(label).toHaveAttribute('contenteditable', 'true');
});

test('a missing layout resource leaves both the affected diagram and the next diagram usable', async ({
  page,
  api,
}) => {
  const name = `survey-${randomUUID()}`;
  const entrance = `entrance-${randomUUID()}`;
  const first = '```mermaid\nflowchart LR\nA[First harbor] --> B[Hill]\n```';
  const next = '```mermaid\nsequenceDiagram\nAlice->>Bob: Next harbor\n```';
  await api.seedDocs([
    {
      name: entrance,
      markdown: '# Entrance\n\n```mermaid\nflowchart LR\nA[Welcome] --> B[Bay]\n```\n',
    },
    { name, markdown: `# Survey\n\n${first}\n` },
  ]);
  const resource = /\/mermaid-layout-[a-f0-9]{96}\.js$/;
  let failChild = false;
  let childFailures = 0;
  const hostLoads: number[] = [];
  page.on('response', (response) => {
    if (resource.test(response.url()) && response.request().frame() === page.mainFrame())
      hostLoads.push(response.status());
  });
  await page.route(resource, async (route) => {
    if (failChild && route.request().frame() !== page.mainFrame() && childFailures === 0) {
      childFailures++;
      return route.fulfill({ status: 404, body: '' });
    }
    const response = await route.fetch();
    return route.fulfill({
      response,
      headers: { ...response.headers(), 'cache-control': 'no-store' },
    });
  });
  await page.goto(`/#/${entrance}.md`);
  const diagrams = page.locator('.tiptap.ProseMirror:visible .mw-svg-host > svg');
  await expect(diagrams).toContainText('Welcome');
  expect(hostLoads).toEqual([200]);
  failChild = true;
  await page.getByRole('treeitem', { name: `${name}.md`, exact: true }).click();
  await expect(diagrams).toContainText('First harbor');
  expect(childFailures).toBe(1);
  const nextLoad = page.waitForResponse(
    (response) =>
      resource.test(response.url()) &&
      response.request().frame() !== page.mainFrame() &&
      response.ok(),
  );
  await api.appendDoc(name, `\n\n${next}\n`);
  await expect(diagrams).toHaveCount(2);
  await expect(diagrams.first()).toContainText('First harbor');
  await expect(diagrams.last()).toContainText('Next harbor');
  expect((await nextLoad).request().frame()).not.toBe(page.mainFrame());
  expect(hostLoads).toEqual([200]);
  await expect(page.getByRole('alert').filter({ hasText: 'newer version' })).toHaveCount(0);
});

test('a sequence diagram using the app font avoids a second layout in the editor', async ({
  page,
  api,
}) => {
  const measured: string[] = [];
  await page.exposeFunction('recordSequenceLayout', (id: string) => measured.push(id));
  await page.addInitScript(() => {
    if (window.top !== window) return;
    const original = SVGGraphicsElement.prototype.getBBox;
    SVGGraphicsElement.prototype.getBBox = function (...options) {
      const drawing = this.closest('svg');
      if (
        drawing?.isConnected &&
        !drawing.closest('.mw-svg-host') &&
        drawing.textContent?.includes('Tide signal')
      ) {
        Reflect.get(window, 'recordSequenceLayout')(drawing.id);
      }
      return original.apply(this, options);
    };
  });
  const diagram = await openDiagram(
    page,
    api,
    `sequence-${randomUUID().slice(0, 8)}`,
    'sequenceDiagram\nObserver->>Recorder: Tide signal',
  );
  await expect(diagram.getByText('Tide signal', { exact: true })).toBeVisible();
  expect(measured).toEqual([]);
});

test('a later diagram recovers when the editor renderer first fails to load', async ({
  api,
  page,
}) => {
  const name = `trail-${randomUUID()}`;
  await api.seedDocs([
    {
      name,
      markdown: '# Trail\n\n```mermaid\nflowchart LR\nA[First stop] --> B[Dock]\n```\n',
    },
  ]);
  const resource = /\/mermaid-layout-[a-f0-9]{96}\.js$/;
  const statuses: number[] = [];
  let failed = false;
  page.on('response', (response) => {
    if (resource.test(response.url()) && response.request().frame() === page.mainFrame())
      statuses.push(response.status());
  });
  await page.route(resource, (route) => {
    if (route.request().frame() === page.mainFrame() && !failed) {
      failed = true;
      return route.fulfill({ status: 404, body: '' });
    }
    return route.continue();
  });
  await page.goto(`/#/${name}.md`);
  const editor = page.locator('.tiptap.ProseMirror:visible');
  await expect(editor.getByRole('alert')).toBeVisible();
  await expect(editor.locator('.mw-svg-host > svg')).toHaveCount(0);
  await api.appendDoc(name, '\n\n```mermaid\nflowchart LR\nA[Next stop] --> B[Hill]\n```\n');
  await expect(editor.locator('.mw-svg-host > svg').last()).toContainText('Next stop');
  expect(statuses).toEqual([404, 200]);
  await expect(editor.locator('.mw-svg-host > svg')).toHaveCount(1);
  await expect(editor.getByRole('alert')).toBeVisible();
  await expect(editor.getByRole('button', { name: 'Reload' })).toBeVisible();
});
