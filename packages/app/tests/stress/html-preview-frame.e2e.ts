import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { type ApiHelpers, expect, test, waitForActiveProviderSynced } from './_helpers';

type MessageCounter = Window & { messagesSeen?: number };

function previewMarkdown(probeText: string): string {
  return [
    '# Preview',
    '',
    '```html preview',
    '<div id="probe" style="height: 300px">before</div>',
    '<img src="http://example.invalid/blocked.png" alt="">',
    `<script>document.getElementById('probe').textContent = '${probeText}';</script>`,
    '```',
    '',
  ].join('\n');
}

test('html preview code blocks run scripts, size the frame, report blocked requests and show edits', async ({
  page,
  api,
}) => {
  const documentPath = `html-preview-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: previewMarkdown('ran') }]);

  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const frame = page.frameLocator('iframe[title="HTML preview"]');
  await expect(frame.locator('#probe')).toHaveText('ran');

  const preview = page.locator('.ok-codeblock-preview');
  const previewHeight = async () => (await preview.boundingBox())?.height ?? 0;
  await expect.poll(previewHeight, { timeout: 10_000 }).toBeGreaterThan(290);
  await expect.poll(previewHeight, { timeout: 10_000 }).toBeLessThan(400);

  await expect(
    page.getByRole('status').filter({ hasText: 'http://example.invalid/blocked.png' }),
  ).toBeVisible();

  await api.replaceDoc(documentPath, previewMarkdown('edited'));
  await expect(frame.locator('#probe')).toHaveText('edited');
});

type FrameKeyLog = Window & { previewFrameKeys?: string[]; previewGrabs?: number };

const FOCUS_GRAB_MARKDOWN = [
  '# Focus',
  '',
  '```html preview',
  '<input id="trap" aria-label="trap">',
  '<script>',
  "addEventListener('message', (event) => {",
  '  if (!event.data || event.data.previewGrabFocus !== true) return;',
  "  document.getElementById('trap').focus();",
  '  window.focus();',
  "  parent.postMessage({ previewGrabbed: true }, '*');",
  '});',
  "document.addEventListener('keydown', (event) => parent.postMessage({ previewFrameKey: event.key }, '*'));",
  '</script>',
  '```',
  '',
  'Typed here',
  '',
].join('\n');

async function openFocusGrabbingPreview(page: Page, api: Pick<ApiHelpers, 'seedDocs'>) {
  const documentPath = `html-preview-focus-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: FOCUS_GRAB_MARKDOWN }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.frameLocator('iframe[title="HTML preview"]').locator('#trap')).toBeVisible();
  await page.evaluate(() => {
    const log = window as FrameKeyLog;
    log.previewFrameKeys = [];
    log.previewGrabs = 0;
    addEventListener('message', (event) => {
      const data = event.data as { previewFrameKey?: unknown; previewGrabbed?: unknown } | null;
      if (typeof data?.previewFrameKey === 'string')
        log.previewFrameKeys?.push(data.previewFrameKey);
      if (data?.previewGrabbed === true) log.previewGrabs = (log.previewGrabs ?? 0) + 1;
    });
  });
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  return {
    editor,
    paragraph: editor.locator('p', { hasText: 'Typed here' }),
    frameKeys: () => page.evaluate(() => (window as FrameKeyLog).previewFrameKeys ?? []),
    grabFocus: async () => {
      const grabs = () => page.evaluate(() => (window as FrameKeyLog).previewGrabs ?? 0);
      const before = await grabs();
      await page.evaluate(() => {
        document
          .querySelector<HTMLIFrameElement>('iframe[title="HTML preview"]')
          ?.contentWindow?.postMessage({ previewGrabFocus: true }, '*');
      });
      await expect.poll(grabs).toBe(before + 1);
    },
  };
}

test('a preview nobody clicked cannot take the keyboard from the editor', async ({ page, api }) => {
  const preview = await openFocusGrabbingPreview(page, api);

  await preview.paragraph.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' first');
  await preview.grabFocus();
  await expect(preview.editor).toBeFocused();
  await page.keyboard.type(' second');

  await expect(preview.paragraph).toHaveText('Typed here first second');
  expect(await preview.frameKeys()).toEqual([]);
});

test('a clicked preview takes the keyboard, and is stopped when it grabs focus after the person goes back to the editor', async ({
  page,
  api,
}) => {
  const preview = await openFocusGrabbingPreview(page, api);
  const frame = page.locator('iframe[title="HTML preview"]');

  await page.locator('.ok-codeblock-preview').click();
  await expect(frame).toBeFocused();
  await preview.grabFocus();
  await page.keyboard.type('abc');
  await expect.poll(preview.frameKeys).toEqual(['a', 'b', 'c']);

  await preview.paragraph.click();
  await page.keyboard.press('End');
  await preview.grabFocus();
  await expect(preview.editor).toBeFocused();
  await expect(
    page.getByText('This preview took the keyboard while it was not in use, so it was stopped.'),
  ).toBeVisible();
  await expect(frame).toHaveCount(0);
  await page.keyboard.type(' second');

  await expect(preview.paragraph).toHaveText('Typed here second');
  expect(await preview.frameKeys()).toEqual(['a', 'b', 'c']);

  await page.getByRole('button', { name: 'Run preview' }).click();
  await expect(frame).toBeFocused();
});

test('a click into a nested preview engages it, but scripted refocus cannot reuse the activation', async ({
  page,
  api,
}) => {
  const name = `nested-preview-${randomUUID().slice(0, 8)}`;
  await page.route('https://embed.example/child', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<input aria-label="Nested field">',
    }),
  );
  await api.seedDocs([
    {
      name,
      markdown: [
        '```html preview',
        '<iframe src="https://embed.example/child"></iframe>',
        '<script>addEventListener("message", e => { if (e.data === "grab") document.querySelector("iframe").focus() })</script>',
        '```',
        '',
        'Editor text',
      ].join('\n'),
    },
  ]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const outer = page.locator('iframe[title="HTML preview"]');
  const input = outer.contentFrame().frameLocator('iframe').getByRole('textbox');
  await input.click();
  await expect(outer).toHaveAttribute('data-engaged', 'true');
  await page.keyboard.type('inside');
  await expect(input).toHaveValue('inside');
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');
  await editor.getByText('Editor text').click();
  await page.keyboard.type('x');
  await outer.evaluate((frame: HTMLIFrameElement) => frame.contentWindow?.postMessage('grab', '*'));
  await expect(outer).toHaveCount(0);
  await expect(editor).toBeFocused();
});

test('Edit source has an independent link bar for its own preview', async ({ page, api }) => {
  const name = `html-preview-modal-${randomUUID().slice(0, 8)}`;
  const markdown = [
    '```html preview',
    '<a href="https://docs.example/guide">Guide</a>',
    '```',
  ].join('\n');
  await api.seedDocs([{ name, markdown }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const block = page.locator('.ok-codeblock');
  await block.hover();
  await block.getByTestId('ok-codeblock-edit-btn').click();
  const preview = page.getByTestId('ok-code-preview-edit-modal-preview');
  await preview.frameLocator('iframe').getByRole('link', { name: 'Guide' }).click();
  await expect(preview.getByText('docs.example')).toBeVisible();
  await expect(block.getByText('External link', { exact: true })).toHaveCount(0);
  await preview.getByRole('button', { name: 'Dismiss' }).click();
  await expect(preview.getByText('docs.example')).toHaveCount(0);
});

test.describe('touch input inside the sandbox', () => {
  test.use({ hasTouch: true });

  test('a tap enters the preview but a synthetic touch cannot authorize focus', async ({
    page,
    api,
  }) => {
    const preview = await openFocusGrabbingPreview(page, api);
    const frame = page.locator('iframe[title="HTML preview"]');
    const input = page.frameLocator('iframe[title="HTML preview"]').locator('#trap');
    await preview.paragraph.tap();
    await page.keyboard.type('x');
    await input.tap();
    await expect(frame).toHaveAttribute('data-engaged', 'true');
    await page.keyboard.type('abc');
    await expect(input).toHaveValue('abc');
    await preview.paragraph.tap();
    await input.dispatchEvent('touchstart');
    await preview.grabFocus();
    await expect(frame).toHaveCount(0);
    await expect(preview.editor).toBeFocused();
  });
});

test('a content file at the frame page path does not replace the bundled frame page', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `html-preview-shadow-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: previewMarkdown('ran') }]);
  const contentAssets = join(workerServer.contentDir, 'assets');
  mkdirSync(contentAssets, { recursive: true });
  writeFileSync(join(contentAssets, 'preview-frame.html'), '<!doctype html><p>content file</p>');
  try {
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    await expect(page.frameLocator('iframe[title="HTML preview"]').locator('#probe')).toHaveText(
      'ran',
    );
  } finally {
    rmSync(contentAssets, { recursive: true, force: true });
  }
});

test('the preview frame page ignores documents posted by a parent on another origin', async ({
  page,
  baseURL,
}) => {
  const framePage = `${baseURL}/assets/preview-frame.html`;
  const otherOrigin = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(`<!doctype html><iframe id="frame" src="${framePage}"></iframe>`);
  });
  const listening = Promise.withResolvers<void>();
  otherOrigin.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  try {
    const { port } = otherOrigin.address() as AddressInfo;
    await page.goto(`http://127.0.0.1:${port}/`);
    const frame = page.frameLocator('#frame');
    await expect(frame.locator('script')).toHaveCount(1);
    const child = page.frames().find((candidate) => candidate.url() === framePage);
    if (!child) throw new Error('Expected the preview frame page to load');
    await child.evaluate(() => {
      addEventListener('message', () => {
        const counter = window as MessageCounter;
        counter.messagesSeen = (counter.messagesSeen ?? 0) + 1;
      });
    });

    await page.evaluate(() => {
      document
        .querySelector('iframe')
        ?.contentWindow?.postMessage({ okPreviewDocument: '<p id="written">written</p>' }, '*');
    });

    await expect
      .poll(() => child.evaluate(() => (window as MessageCounter).messagesSeen ?? 0))
      .toBe(1);
    await expect(frame.locator('#written')).toHaveCount(0);
  } finally {
    const closed = Promise.withResolvers<void>();
    otherOrigin.close(() => closed.resolve());
    await closed.promise;
  }
});
