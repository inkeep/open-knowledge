import type { Page } from '@playwright/test';
import { expect, test } from './_helpers';

test.use({ workerServerEnv: { OK_TEST_PRODUCTION_SHELL: '1' } });

function recordSwitch(page: Page, heldSource?: string) {
  return page.evaluateHandle((heldSource) => {
    const send = Worker.prototype.postMessage;
    let release: (() => void) | undefined;
    if (heldSource !== undefined) {
      Worker.prototype.postMessage = new Proxy(send, {
        apply(target, worker, args) {
          if (typeof args[0] === 'string' && args[0].trim() === heldSource) {
            release = () => Reflect.apply(target, worker, args);
            return;
          }
          return Reflect.apply(target, worker, args);
        },
      });
    }
    const frames: { body: string; stats: string | null }[] = [];
    let deferredDeliveries = 0;
    const postMessage = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = new Proxy(postMessage, {
      apply(target, port, args) {
        if (args.length === 1 && args[0] === null) {
          requestAnimationFrame(() => {
            deferredDeliveries++;
            Reflect.apply(target, port, args);
          });
        } else {
          Reflect.apply(target, port, args);
        }
      },
    });

    let frame: number;
    function sample() {
      const heading = Array.from(document.querySelectorAll<HTMLElement>('.ProseMirror h1')).find(
        (node) => {
          const rect = node.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + 1, rect.top + rect.height / 2);
          return (
            rect.height > 0 &&
            hit !== null &&
            (node.contains(hit) || (hit.contains(node) && node.closest('[inert]') !== null))
          );
        },
      );
      const footer = Array.from(
        document.querySelectorAll<HTMLElement>(
          'section[aria-label="Document statistics"], section[aria-label="Editor status bar"]',
        ),
      ).find((node) => node.checkVisibility());
      if (heading && footer) {
        const body = heading.innerText.trim();
        const text =
          footer.getAttribute('aria-label') === 'Document statistics'
            ? footer.innerText.replace(/\s+/g, ' ').trim()
            : null;
        const last = frames.at(-1);
        if (body !== last?.body || text !== last.stats) frames.push({ body, stats: text });
      }
      frame = requestAnimationFrame(sample);
    }
    frame = requestAnimationFrame(sample);
    return {
      frames,
      held: () => release !== undefined,
      release() {
        if (!release) throw new Error('The destination count was never submitted');
        Worker.prototype.postMessage = send;
        release();
      },
      snapshot: () => ({ frames, deferredDeliveries }),
      stop() {
        cancelAnimationFrame(frame);
        MessagePort.prototype.postMessage = postMessage;
        if (heldSource !== undefined) Worker.prototype.postMessage = send;
      },
    };
  }, heldSource);
}

test('document counts match the visible body during a warm switch', async ({
  page,
  api,
}, testInfo) => {
  const short = 'Morning';
  const long = 'Evening walk';
  await api.seedDocs([
    { name: 'morning-note', markdown: `# ${short}` },
    { name: 'evening-note', markdown: `# ${long}` },
  ]);
  await page.goto('/');

  const footer = page.getByRole('region', { name: 'Document statistics' });
  const editor = page.locator('.ProseMirror');
  const expected = new Map<string, string>();
  for (const [name, heading] of [
    ['evening-note', long],
    ['morning-note', short],
  ] as const) {
    await page.getByRole('treeitem', { name: `${name}.md`, exact: true }).click();
    await expect(editor.getByRole('heading', { name: heading, exact: true })).toBeInViewport();
    await expect(footer).toContainText(`${heading.length} chars`);
    expected.set(heading, (await footer.innerText()).replace(/\s+/g, ' ').trim());
  }

  const recorder = await recordSwitch(page);
  try {
    await page.waitForFunction((reader) => reader.frames.length > 0, recorder);
    await page.getByRole('treeitem', { name: 'evening-note.md', exact: true }).click();
    await page.waitForFunction(
      ({ reader, destination, stats }) =>
        reader.frames.some((frame) => frame.body === destination && frame.stats === stats),
      { reader: recorder, destination: long, stats: expected.get(long) },
    );
    const snapshot = await recorder.evaluate((reader) => reader.snapshot());
    const { frames } = snapshot;
    await testInfo.attach('warm-switch-frames', {
      body: JSON.stringify(snapshot),
      contentType: 'application/json',
    });
    expect(frames[0]).toEqual({ body: short, stats: expected.get(short) });
    expect(snapshot.deferredDeliveries, 'Setup: the scheduler deferral never ran').toBeGreaterThan(
      0,
    );
    expect(
      frames.some((frame) => frame.body === short && frame.stats !== expected.get(short)),
      'Setup: no frame showed the outgoing body after the footer moved off its counts',
    ).toBe(true);
    for (const frame of frames) {
      if (frame.stats === null) continue;
      expect(frame.stats, `Visible body: ${frame.body}`).toBe(expected.get(frame.body));
    }
  } finally {
    await recorder.evaluate((reader) => reader.stop());
    await recorder.dispose();
  }
});

test('a cold switch withholds document totals until the visible destination has an exact count', async ({
  page,
  api,
}, testInfo) => {
  const from = 'Morning';
  const to = 'Evening walk';
  await api.seedDocs([
    { name: 'morning-note', markdown: `# ${from}` },
    { name: 'evening-note', markdown: `# ${to}` },
  ]);
  await page.goto('/');
  await page.getByRole('treeitem', { name: 'morning-note.md', exact: true }).click();
  const counts = page.getByRole('region', { name: 'Document statistics' });
  await expect(counts).toContainText('7 chars');
  const recorder = await recordSwitch(page, `# ${to}`);
  try {
    await page.waitForFunction((reader) => reader.frames.length > 0, recorder);
    await page.getByRole('treeitem', { name: 'evening-note.md', exact: true }).click();
    await expect(
      page.locator('.ProseMirror').getByRole('heading', { name: to, exact: true }),
    ).toBeInViewport();
    await page.waitForFunction(
      ({ reader, to }) => reader.held() && reader.frames.some((frame) => frame.body === to),
      { reader: recorder, to },
    );
    const pending = await recorder.evaluate((reader) => reader.snapshot());
    await testInfo.attach('cold-pending-frames', {
      body: JSON.stringify(pending),
      contentType: 'application/json',
    });
    expect(pending.frames[0]).toEqual({ body: from, stats: '1 word 7 chars ~2 tokens' });
    expect(pending.frames.filter((frame) => frame.body === to)).toEqual([
      { body: to, stats: null },
    ]);
    await expect(page.getByRole('region', { name: 'Editor status bar' })).toHaveText('');
    await recorder.evaluate((reader) => reader.release());
    await page.waitForFunction(
      ({ reader, to }) => reader.frames.some((frame) => frame.body === to && frame.stats !== null),
      { reader: recorder, to },
    );
    const complete = await recorder.evaluate((reader) => reader.snapshot());
    await testInfo.attach('cold-switch-frames', {
      body: JSON.stringify(complete),
      contentType: 'application/json',
    });
    expect(complete.frames.filter((frame) => frame.body === to)).toEqual([
      { body: to, stats: null },
      { body: to, stats: '2 words 12 chars ~3 tokens' },
    ]);
  } finally {
    await recorder.evaluate((reader) => reader.stop());
    await recorder.dispose();
  }
});
