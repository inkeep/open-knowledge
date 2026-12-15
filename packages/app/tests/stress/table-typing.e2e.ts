import { randomUUID } from 'node:crypto';
import type { CDPSession } from '@playwright/test';
import { expect, settleFrames, test, waitForActiveProviderSynced } from './_helpers';

async function cellStyleResolutions(
  session: CDPSession,
  cells: Set<number>,
  action: () => Promise<void>,
) {
  const events: Record<string, unknown>[] = [];
  const collect = ({ value }: { value: Record<string, unknown>[] }) => {
    for (const event of value) {
      if (event.name === 'StyleResolver::ResolveStyle' || event.name === 'EventDispatch') {
        events.push(event);
      }
    }
  };
  session.on('Tracing.dataCollected', collect);
  await session.send('Tracing.start', {
    categories: 'devtools.timeline,disabled-by-default-devtools.timeline.invalidationTracking',
    transferMode: 'ReportEvents',
  });
  const complete = new Promise<boolean>((resolve) =>
    session.once('Tracing.tracingComplete', ({ dataLossOccurred }) => resolve(dataLossOccurred)),
  );
  try {
    await action();
  } finally {
    await session.send('Tracing.end');
    expect(await complete, 'Chromium lost trace events').toBe(false);
    session.off('Tracing.dataCollected', collect);
  }
  const resolved: number[] = [];
  let inputs = 0;
  for (const { name, args } of events) {
    if (!args || typeof args !== 'object' || !('data' in args)) continue;
    const { data } = args;
    if (!data || typeof data !== 'object') continue;
    if (name === 'EventDispatch' && 'type' in data && data.type === 'input') inputs++;
    if (
      name === 'StyleResolver::ResolveStyle' &&
      'nodeId' in data &&
      typeof data.nodeId === 'number' &&
      cells.has(data.nodeId)
    ) {
      resolved.push(data.nodeId);
    }
  }
  return { resolved, inputs };
}

test('typing in a cell avoids repeated table-wide style recalculation', async ({
  page,
  api,
}, testInfo) => {
  const name = `table-typing-${randomUUID()}`;
  const rows = Array.from(
    { length: 276 },
    (_, index) => `| ${index === 0 ? 'A' : index} | Open | Ready | Done |`,
  );
  const markdown = [
    '# Notebook',
    '',
    '| Site | Morning | Afternoon | Evening |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
  await api.seedDocs([{ name, markdown }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page
    .locator('.ProseMirror[contenteditable="true"]')
    .filter({ has: page.locator('table') });
  const table = editor.locator('table');
  const first = table.locator('td').first();
  await expect(first).toHaveText('A');
  await table.evaluate(async () => {
    await document.fonts.ready;
  });
  await first.click();
  await expect(editor).toBeFocused();
  await page.keyboard.press('End');
  await page.mouse.move(0, 0);
  await settleFrames(page);
  const height = await table.evaluate((element) => element.getBoundingClientRect().height);
  expect(height).toBeGreaterThan(0);

  const session = await page.context().newCDPSession(page);
  try {
    const { root } = await session.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await session.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: '.ProseMirror[contenteditable="true"] table',
    });
    const { node } = await session.send('DOM.describeNode', { nodeId, depth: -1 });
    const cells = new Set<number>();
    const pending = [node];
    for (const child of pending) {
      if (child.localName === 'td') cells.add(child.backendNodeId);
      if (child.children) pending.push(...child.children);
    }
    expect(cells.size).toBe(rows.length * 4);

    const typed = 'bcde';
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const typing = await cellStyleResolutions(session, cells, async () => {
      for (const key of typed) {
        await page.keyboard.press(key);
        await settleFrames(page);
      }
    });
    await expect(first).toHaveText(`A${typed}`);
    await expect(editor).toBeFocused();
    expect(
      await page.evaluate(() => {
        const editor = window.__activeEditor;
        if (!editor) throw new Error('Missing active editor');
        const { empty, $from } = editor.state.selection;
        return { empty, text: $from.parent.textContent, offset: $from.parentOffset };
      }),
    ).toEqual({ empty: true, text: `A${typed}`, offset: typed.length + 1 });
    expect(await table.evaluate((element) => element.getBoundingClientRect().height)).toBe(height);

    expect(errors).toEqual([]);
    expect(typing.inputs).toBe(typed.length);
    const control = await cellStyleResolutions(session, cells, async () => {
      await page.addStyleTag({ content: 'td { --cell-restyle-probe: 1; }' });
      await settleFrames(page);
    });
    expect(new Set(control.resolved).size, 'trace must see each data cell').toBe(cells.size);
    await testInfo.attach('table-style-work', {
      contentType: 'application/json',
      body: JSON.stringify({
        cells: cells.size,
        inputs: typing.inputs,
        resolutions: typing.resolved.length,
        control: control.resolved.length,
      }),
    });
    expect(typing.resolved.length, 'style resolutions in data cells during typing').toBeLessThan(
      cells.size * typed.length,
    );
  } finally {
    await session.detach();
  }
});
