import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { Page } from '@playwright/test';
import { expect, selectText, test, waitForActiveProviderSynced } from './_helpers';

const PASSAGE = 'toast the pepitas';
const SEED = `Warm the bowl, then ${PASSAGE} until they pop.\n\nServe with the dressing on the side.`;
const COMMENT = 'Toast or roast? Say which.';

const commentCards = '[data-comment-thread-card]';

async function openWithComment(page: Page, documentPath: string): Promise<void> {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const editor = page.locator('.tiptap-editor .ProseMirror').first();
  await expect(editor).toContainText('Warm the bowl');
  await selectText(page, PASSAGE);
  await page.getByTestId('comment-bubble-button').click();
  await page
    .getByRole('textbox', { name: /add a comment/i })
    .last()
    .click();
  await page.keyboard.type(COMMENT);
  await page.getByRole('button', { name: 'Add Comment (Enter)' }).click();
  const comments = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: new URL(page.url()).origin,
    validation: 'full',
  }).brains.comments;
  let threadId: string | undefined;
  await expect
    .poll(async () => {
      const { items } = await comments.list({ brainId: 'local' });
      threadId = items.find(
        (thread) =>
          thread.path === `${documentPath}.md` &&
          thread.messages.some((message) => message.body === COMMENT),
      )?.id;
      return threadId;
    })
    .not.toBeUndefined();
  await page.waitForFunction((id) => {
    const provider = window.__activeProvider;
    if (!provider || provider.hasUnsyncedChanges) return false;
    const marks = (attributes: Record<string, unknown>) =>
      Object.entries(attributes).some(([key, value]) => {
        if (key.replace(/^ymark:/, '').split('--', 1)[0] !== 'commentThread') return false;
        const mark = typeof value === 'string' ? JSON.parse(value) : value;
        return typeof mark === 'object' && mark !== null && mark.threadId === id;
      });
    type Node = {
      toDelta?: () => { attributes?: Record<string, unknown> }[];
      getAttributes?: () => Record<string, unknown>;
      toArray?: () => Node[];
    };
    const holds = (node: Node): boolean =>
      (node.toDelta?.().some((segment) => marks(segment.attributes ?? {})) ?? false) ||
      (node.getAttributes !== undefined && marks(node.getAttributes())) ||
      (node.toArray?.().some(holds) ?? false);
    return provider.document.getXmlFragment('default').toArray().some(holds);
  }, threadId);
  await page.reload();
  await waitForActiveProviderSynced(page);
}

test('clicking a commented passage shows the comment in the panel, not over the doc', async ({
  page,
  api,
}) => {
  const documentPath = `comment-in-panel-${Date.now()}`;
  await api.seedDocs([{ name: documentPath, markdown: SEED }]);

  await openWithComment(page, documentPath);

  const editor = page.locator('.tiptap-editor .ProseMirror').first();
  await expect(editor).toContainText('Warm the bowl');

  const highlight = editor.locator('[data-comment-thread]').first();
  await expect(highlight).toBeVisible();
  await expect(page.locator(commentCards)).toHaveCount(0);

  await highlight.click();

  const panel = page.locator('#panel-comments');
  await expect(panel.locator(commentCards)).toContainText(COMMENT);

  await expect(page.locator(commentCards)).toHaveCount(1);
});

test('clicking unrelated text stands the comment down again', async ({ page, api }) => {
  const documentPath = `comment-stand-down-${Date.now()}`;
  await api.seedDocs([{ name: documentPath, markdown: SEED }]);

  await openWithComment(page, documentPath);

  const editor = page.locator('.tiptap-editor .ProseMirror').first();
  await expect(editor).toContainText('Warm the bowl');

  const marker = page.getByRole('button', { name: 'Open comment', exact: true });
  const litMarker = page.getByRole('button', { name: 'Close comment', exact: true });

  await editor.locator('[data-comment-thread]').first().click();
  await expect(litMarker).toBeVisible();

  await editor.getByText('Serve with the dressing').click();

  await expect(marker).toBeVisible();
  await expect(litMarker).toHaveCount(0);
  await expect(page.locator('#panel-comments').locator(commentCards)).toContainText(COMMENT);
});

test('the margin icon opens the same comment in the same place', async ({ page, api }) => {
  const documentPath = `comment-in-panel-rail-${Date.now()}`;
  await api.seedDocs([{ name: documentPath, markdown: SEED }]);

  await openWithComment(page, documentPath);
  await expect(page.locator('.tiptap-editor .ProseMirror').first()).toContainText('Warm the bowl');

  await page.getByRole('button', { name: 'Open comment', exact: true }).click();

  await expect(page.locator('#panel-comments').locator(commentCards)).toContainText(COMMENT);
  await expect(page.locator(commentCards)).toHaveCount(1);

  await page.getByRole('button', { name: 'Close comment', exact: true }).click();
  await expect(page.locator('#panel-comments').locator(commentCards)).toContainText(COMMENT);
});

test('the margin icon is still lit for the open comment after leaving and returning', async ({
  page,
  api,
}) => {
  const documentPath = `comment-rail-remount-${Date.now()}`;
  const other = `comment-rail-elsewhere-${Date.now()}`;
  await api.seedDocs([
    { name: documentPath, markdown: SEED },
    { name: other, markdown: 'Somewhere else entirely.' },
  ]);

  await openWithComment(page, documentPath);
  await expect(page.locator('.tiptap-editor .ProseMirror').first()).toContainText('Warm the bowl');

  await page.getByRole('button', { name: 'Open comment', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Close comment', exact: true })).toBeVisible();

  await page.goto(`/#/${other}.md`);
  await expect(page.locator('.tiptap-editor .ProseMirror').first()).toContainText(
    'Somewhere else entirely',
  );
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.tiptap-editor .ProseMirror').first()).toContainText('Warm the bowl');

  const litMarker = page.getByRole('button', { name: 'Close comment', exact: true });
  await expect(litMarker).toBeVisible();
  await litMarker.click();
  await expect(page.getByRole('button', { name: 'Open comment', exact: true })).toBeVisible();
});

test('a pending reply stays in its thread through acknowledgement and refresh', async ({
  page,
  api,
}, testInfo) => {
  const documentPath = `comment-pending-reply-${crypto.randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: SEED }]);
  await openWithComment(page, documentPath);
  await page.locator('.tiptap-editor .ProseMirror [data-comment-thread]').first().click();
  const panel = page.locator('#panel-comments');
  const parent = panel.locator(commentCards).filter({ hasText: COMMENT });
  await expect(parent).toBeVisible();
  const reply = parent.getByRole('textbox', { name: 'Reply', exact: true });
  await reply.fill('A reply that is still posting');
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const { promise: heldRefresh, resolve: releaseRefresh } = Promise.withResolvers<void>();
  let refreshHeld = false;
  let holdRefresh = false;
  await page.route('**/v1/brains/*/comments**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (
      request.method() === 'POST' &&
      /\/comments\/[^/]+\/messages$/.test(path) &&
      request.postDataJSON().body === 'A reply that is still posting'
    ) {
      await held;
      holdRefresh = true;
      const response = await route.fetch();
      await route.fulfill({ response });
      return;
    }
    if (holdRefresh && request.method() === 'GET' && path.endsWith('/comments')) {
      refreshHeld = true;
      await heldRefresh;
    }
    await route.continue();
  });
  try {
    await parent.getByRole('button', { name: 'Reply', exact: true }).click();
    await expect(parent.locator('[data-outbox-card]')).toContainText(
      'A reply that is still posting',
    );
    await expect(panel.locator(commentCards)).toHaveCount(1);
    await parent.screenshot({ path: testInfo.outputPath('reply-pending.png') });
    release();
    await expect
      .poll(() => refreshHeld, {
        message: 'the acknowledged reply never started a comments refresh through the held route',
      })
      .toBe(true);
    await expect(parent.locator('[data-outbox-card]')).toContainText(
      'A reply that is still posting',
    );
    await parent.screenshot({
      path: testInfo.outputPath('reply-acknowledged-refresh-pending.png'),
    });
  } finally {
    release();
    releaseRefresh();
  }
  await expect(parent.locator('[data-outbox-card]')).toHaveCount(0);
  await expect(parent.getByText('A reply that is still posting', { exact: true })).toHaveCount(1);
  await expect(panel.locator(commentCards)).toHaveCount(1);
});
