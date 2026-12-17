import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

interface SeededComment {
  readonly quote: string;
  readonly body: string;
  readonly replies?: readonly string[];
  readonly resolved?: boolean;
}

async function openDocWithComments(
  page: Page,
  documentPath: string,
  comments: readonly SeededComment[],
): Promise<string[]> {
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);
  const documentId = await page
    .waitForFunction((name) => {
      const provider = window.__activeProvider;
      if (provider?.configuration.name !== name) return null;
      const id = provider.document.getMap('lifecycle').get('docId');
      return typeof id === 'string' && id.length > 0 ? id : null;
    }, `${documentPath}.md`)
    .then((handle) => handle.jsonValue());
  const threadIds: string[] = [];
  for (const { quote, body, replies = [], resolved = false } of comments) {
    const created = await page.request.post('/v1/brains/local/comments', {
      headers: { 'openknowledge-connection-type': 'browser' },
      data: {
        documentId,
        target: { kind: 'text', quote },
        visibility: 'shared',
        body,
        idempotencyKey: randomUUID(),
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    const thread = (await created.json()) as { id: string };
    for (const reply of replies) {
      const answered = await page.request.post(`/v1/brains/local/comments/${thread.id}/messages`, {
        headers: { 'openknowledge-connection-type': 'browser' },
        data: { body: reply, idempotencyKey: randomUUID() },
      });
      expect(answered.ok(), await answered.text()).toBe(true);
    }
    if (resolved) {
      const closed = await page.request.patch(`/v1/brains/local/comments/${thread.id}`, {
        headers: { 'openknowledge-connection-type': 'browser' },
        data: { status: 'resolved' },
      });
      expect(closed.ok(), await closed.text()).toBe(true);
    }
    threadIds.push(thread.id);
  }
  await page.reload();
  await waitForActiveProviderSynced(page);
  return threadIds;
}

async function openDocWithComment(
  page: Page,
  documentPath: string,
  quote: string,
  body: string,
): Promise<string> {
  const [threadId] = await openDocWithComments(page, documentPath, [{ quote, body }]);
  return threadId;
}

function activeCommentMatch(
  page: Page,
): Promise<{ text: string; card: string | null; before: string; message: string } | null> {
  return page.evaluate(() => {
    const [range] = CSS.highlights.get('ok-find-comment-match-active') ?? [];
    if (range === undefined) return null;
    const host = range.startContainer.parentElement;
    const message = host?.closest('[data-comment-message-id]');
    const preceding = document.createRange();
    if (message) preceding.setStart(message, 0);
    preceding.setEnd(range.startContainer, range.startOffset);
    return {
      text:
        range.startContainer === range.endContainer
          ? (range.startContainer.textContent ?? '').slice(range.startOffset, range.endOffset)
          : '',
      card: host?.closest('[data-comment-thread-card]')?.getAttribute('data-testid') ?? null,
      before: preceding.toString(),
      message: message?.textContent ?? '',
    };
  });
}

async function closeSidePanel(page: Page) {
  const panelToggle = page.locator('[data-doc-panel-toggle]');
  await expect(panelToggle).toHaveAttribute('aria-expanded', 'true');
  await panelToggle.click();
  await expect(panelToggle).toHaveAttribute('aria-expanded', 'false');
  return panelToggle;
}

async function openFind(page: Page, query: string) {
  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByTestId('find-replace-bar');
  const findInput = bar.getByRole('textbox', { name: 'Find' });
  await expect(findInput).toBeFocused();
  await findInput.fill(query);
  return { bar, findInput };
}

test('Cmd+F counts comment matches and Next opens the Comments tab on one', async ({
  page,
  api,
}) => {
  const documentPath = `find-in-comments-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown: '# Launch plan\n\nThe needle of the launch sits in the body.\n',
    },
  ]);
  const threadId = await openDocWithComment(
    page,
    documentPath,
    'launch sits',
    'Move the needle before Friday.',
  );
  const card = page.getByTestId(`comment-thread-${threadId}`);
  const panelToggle = await closeSidePanel(page);
  await expect(card).toHaveCount(0);

  const { bar, findInput } = await openFind(page, 'needle');
  const status = bar.getByRole('status');
  await expect(status).toHaveText('1 / 2');
  await expect(page.locator('.ok-find-match-active')).toHaveText('needle');
  await expect(card).toHaveCount(0);

  await page.keyboard.press('Enter');
  await expect(status).toHaveText('2 / 2 in a comment');
  await expect(panelToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(card).toBeVisible();
  await expect(card).toBeInViewport();
  await expect(findInput).toBeFocused();
  await expect(page.locator('.ok-find-match-active')).toHaveCount(0);
  await expect
    .poll(() => activeCommentMatch(page))
    .toMatchObject({ text: 'needle', card: `comment-thread-${threadId}` });

  await page.keyboard.press('Enter');
  await expect(status).toHaveText('1 / 2');
  await expect(page.locator('.ok-find-match-active')).toHaveText('needle');
  await expect.poll(() => activeCommentMatch(page)).toBeNull();
});

test('Cmd+F walks comment matches in panel order, skips resolved threads and highlights each occurrence', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-order-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    {
      name: documentPath,
      markdown:
        '# Order\n\nThe needle sits in the body.\n\nOlder notes. Newer notes. Closed notes.\n',
    },
  ]);
  const [older, newer] = await openDocWithComments(page, documentPath, [
    { quote: 'Older notes', body: 'An older needle.' },
    {
      quote: 'Newer notes',
      body: 'A newer needle.',
      replies: ['One needle and a second needle.'],
    },
    { quote: 'Closed notes', body: 'A resolved needle.', resolved: true },
  ]);

  const { bar } = await openFind(page, 'needle');
  const status = bar.getByRole('status');
  await expect(status).toHaveText('1 / 5');

  const expected = [
    { card: newer, message: 'A newer needle.', before: 'A newer ' },
    { card: newer, message: 'One needle and a second needle.', before: 'One ' },
    { card: newer, message: 'One needle and a second needle.', before: 'One needle and a second ' },
    { card: older, message: 'An older needle.', before: 'An older ' },
  ];
  for (const [index, step] of expected.entries()) {
    await page.keyboard.press('Enter');
    await expect(status).toHaveText(`${index + 2} / 5 in a comment`);
    await expect
      .poll(() => activeCommentMatch(page))
      .toEqual({
        text: 'needle',
        card: `comment-thread-${step.card}`,
        before: step.before,
        message: step.message,
      });
  }
});

test('Whole word finds a word that ends a paragraph of a comment and highlights it', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-paragraphs-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Paragraphs\n\nTwo needles sit here.\n' }]);
  const threadId = await openDocWithComment(
    page,
    documentPath,
    'sit here',
    'Check the needle\n\nhaystack next',
  );

  const { bar, findInput } = await openFind(page, 'needle');
  const status = bar.getByRole('status');
  await expect(status).toHaveText('1 / 2');
  await bar.getByRole('button', { name: 'Whole word' }).click();
  await expect(status).toHaveText('1 / 1 in a comment');
  await findInput.focus();

  await page.keyboard.press('Enter');
  await expect(page.getByTestId(`comment-thread-${threadId}`)).toBeVisible();
  await expect
    .poll(() => activeCommentMatch(page))
    .toMatchObject({ text: 'needle', card: `comment-thread-${threadId}`, before: 'Check the ' });
});

test('Replace moves on to a page match, and Replace all leaves the Comments panel closed', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-replace-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    { name: documentPath, markdown: '# Replace\n\nOne needle here and a second needle there.\n' },
  ]);
  const threadId = await openDocWithComment(
    page,
    documentPath,
    'here and',
    'A needle in a comment.',
  );
  const panelToggle = await closeSidePanel(page);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)');

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Alt+F' : 'Control+H');
  const bar = page.getByTestId('find-replace-bar');
  const status = bar.getByRole('status');
  await bar.getByRole('textbox', { name: 'Find' }).fill('needle');
  await expect(status).toHaveText('1 / 3');
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('2 / 3');

  await bar.getByRole('textbox', { name: 'Replace' }).fill('pin');
  await bar.getByRole('button', { name: 'Replace current match' }).click();
  await expect(editor).toContainText('One needle here and a second pin there.');
  await expect(status).toHaveText('1 / 2');
  await expect(page.locator('.ok-find-match-active')).toHaveText('needle');

  await bar.getByRole('button', { name: 'Replace all matches' }).click();
  await expect(editor).toContainText('One pin here and a second pin there.');
  await expect(status).toHaveText('1 / 1 in a comment');
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
  await expect(panelToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId(`comment-thread-${threadId}`)).toHaveCount(0);
});

test('a page edit leaves the Comments panel scroll alone, and Enter scrolls back to the match', async ({
  page,
  api,
}) => {
  const documentPath = `find-comment-scroll-${randomUUID().slice(0, 8)}`;
  const fillers = Array.from({ length: 8 }, (_, index) => `Filler ${index + 1}`);
  await api.seedDocs([
    {
      name: documentPath,
      markdown: `# Scroll\n\nTarget passage.\n\n${fillers.map((filler) => `${filler} line.`).join('\n\n')}\n`,
    },
  ]);
  const [target] = await openDocWithComments(page, documentPath, [
    { quote: 'Target passage', body: 'The needle is in the oldest comment.' },
    ...fillers.map((filler) => ({
      quote: filler,
      body: `${filler} has a long comment so that the panel needs to scroll. `.repeat(4),
    })),
  ]);

  const { bar } = await openFind(page, 'needle');
  await expect(bar.getByRole('status')).toHaveText('1 / 1 in a comment');
  await page.keyboard.press('Enter');
  const card = page.getByTestId(`comment-thread-${target}`);
  await expect(card).toBeInViewport();
  const scroller = page.locator('[data-comments-state] [data-slot="panel-body"]');
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  await scroller.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(card).not.toBeInViewport();
  await page.evaluate(() => {
    window.__activeEditor?.commands.insertContentAt(1, 'Edited ');
  });
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText('Edited');
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1_000)));
  expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0);

  await page.keyboard.press('Enter');
  await expect(bar.getByRole('status')).toHaveText('1 / 1 in a comment');
  await expect(card).toBeInViewport();
});

test.describe('in a narrow window', () => {
  test.use({ viewport: { width: 600, height: 760 } });

  test('the find box keeps focus while the Comments cover shows a comment match', async ({
    page,
    api,
  }) => {
    const documentPath = `find-comment-cover-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([
      {
        name: documentPath,
        markdown:
          '# Launch plan\n\nShip the pricing page before the beta opens.\n\nThe pricing review is on Friday.\n',
      },
    ]);
    const threadId = await openDocWithComment(
      page,
      documentPath,
      'pricing page',
      'Confirm the pricing tiers with finance first.',
    );
    const cover = page.locator('[data-doc-panel-cover]');

    const { bar, findInput } = await openFind(page, 'pricing');
    const status = bar.getByRole('status');
    await expect(status).toHaveText('1 / 3');
    await page.keyboard.press('Enter');
    await expect(status).toHaveText('2 / 3');

    await page.keyboard.press('Enter');
    await expect(status).toHaveText('3 / 3 in a comment');
    await expect(cover.getByTestId(`comment-thread-${threadId}`)).toBeVisible();
    await expect(findInput).toBeFocused();
    await expect(cover.getByTestId('find-replace-bar')).toBeVisible();
    await expect
      .poll(() => activeCommentMatch(page))
      .toMatchObject({ text: 'pricing', card: `comment-thread-${threadId}` });

    await page.keyboard.press('Enter');
    await expect(status).toHaveText('1 / 3');
    await expect(cover).toHaveCount(0);
    await expect(page.locator('.ok-find-match-active')).toHaveText('pricing');
    await expect(page.locator('.ok-find-match-active')).toBeInViewport();
    await expect(findInput).toBeFocused();
  });

  async function openCoverDoc(
    page: Page,
    api: { seedDocs: (docs: { name: string; markdown: string }[]) => Promise<unknown> },
  ) {
    const documentPath = `find-comment-cover-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([
      {
        name: documentPath,
        markdown: '# Launch plan\n\nShip the pricing page before the beta opens.\n',
      },
    ]);
    await openDocWithComment(page, documentPath, 'pricing page', 'Confirm the pricing tiers.');
    return page.locator('[data-doc-panel-cover]');
  }

  test('Replace in the Comments cover closes the cover when it moves on to a page match', async ({
    page,
    api,
  }) => {
    const cover = await openCoverDoc(page, api);
    const { bar } = await openFind(page, 'pricing');
    const status = bar.getByRole('status');
    await expect(status).toHaveText('1 / 2');
    await page.keyboard.press('Enter');
    await expect(status).toHaveText('2 / 2 in a comment');
    await expect(cover).toBeVisible();

    await bar.getByRole('button', { name: 'Show replace' }).click();
    const replaceInput = bar.getByRole('textbox', { name: 'Replace' });
    await replaceInput.fill('cost');
    await replaceInput.press('Enter');

    await expect(cover).toHaveCount(0);
    await expect(status).toHaveText('1 / 2');
    await expect(page.locator('.ok-find-match-active')).toHaveText('pricing');
    await expect(page.locator('.ok-find-match-active')).toBeInViewport();
  });

  test('when find closes a cover that the panel button opened, the find box keeps focus', async ({
    page,
    api,
  }) => {
    const documentPath = `find-comment-cover-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([
      {
        name: documentPath,
        markdown:
          '# Launch plan\n\nShip the pricing page first.\n\nThe pricing review is on Friday.\n',
      },
    ]);
    await openDocWithComment(page, documentPath, 'pricing page', 'Confirm the pricing tiers.');
    const cover = page.locator('[data-doc-panel-cover]');
    const panelToggle = page.locator('[data-doc-panel-toggle]');
    await expect(panelToggle).toHaveAttribute('aria-expanded', 'false');
    await panelToggle.click();
    await expect(cover).toBeVisible();

    const { bar, findInput } = await openFind(page, 'pricing');
    const status = bar.getByRole('status');
    await expect(status).toHaveText('1 / 3');
    await page.keyboard.press('Enter');

    await expect(status).toHaveText('2 / 3');
    await expect(cover).toHaveCount(0);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
    await expect(findInput).toBeFocused();
  });

  test('Escape in find inside the Comments cover moves focus to Back to editor', async ({
    page,
    api,
  }) => {
    const cover = await openCoverDoc(page, api);
    const { bar } = await openFind(page, 'pricing');
    await expect(bar.getByRole('status')).toHaveText('1 / 2');
    await page.keyboard.press('Enter');
    await expect(bar.getByRole('status')).toHaveText('2 / 2 in a comment');
    await expect(cover).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(bar).toHaveCount(0);
    await expect(cover).toBeVisible();
    await expect(cover.getByRole('button', { name: 'Back to editor' })).toBeFocused();
  });

  test('Escape from a control outside the find bar closes find and leaves focus on that control', async ({
    page,
    api,
  }) => {
    const cover = await openCoverDoc(page, api);
    const { bar } = await openFind(page, 'pricing');
    await expect(bar.getByRole('status')).toHaveText('1 / 2');
    await page.keyboard.press('Enter');
    await expect(bar.getByRole('status')).toHaveText('2 / 2 in a comment');
    await expect(cover).toBeVisible();

    const search = page.getByRole('button', { name: /Search content/ });
    await search.focus();
    await expect(search).toBeFocused();
    await page.keyboard.press('Escape');

    await expect(bar).toHaveCount(0);
    await expect(search).toBeFocused();
  });
});

test('the In comments filter of Cmd+K finds a comment by its text and opens its thread', async ({
  page,
  api,
}) => {
  const documentPath = `palette-comments-${randomUUID().slice(0, 8)}`;
  const elsewhere = `palette-comments-start-${randomUUID().slice(0, 8)}`;
  const word = `zephyr${randomUUID().slice(0, 6)}`;
  await api.seedDocs([
    { name: documentPath, markdown: '# Notes\n\nCheck the rollout plan with finance.\n' },
    { name: elsewhere, markdown: '# Start\n\nNothing to see here.\n' },
  ]);
  const threadId = await openDocWithComment(
    page,
    documentPath,
    'rollout plan',
    `Ask about the ${word} budget first.`,
  );
  await page.goto(`/#/${elsewhere}.md`);
  await waitForActiveProviderSynced(page);

  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await palette.getByTestId('command-palette-filter-comment').click();
  await expect(palette.getByTestId('command-palette-badge-comment')).toBeVisible();
  const input = palette.getByRole('combobox');
  await expect(input).toBeFocused();
  await expect(input).toHaveAttribute('placeholder', 'Search comments');
  await input.pressSequentially(word);

  await expect(palette.getByText(`Comments matching "${word}"`)).toBeVisible();
  const row = palette.getByTestId(`command-palette-comment-${threadId}`);
  await expect(row).toContainText(`${word} budget`);
  await expect(row).toContainText(documentPath);
  await expect(row).toHaveAttribute('aria-disabled', 'false');
  await expect(palette.locator('[data-testid^="command-palette-comment-"]')).toHaveCount(1);

  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/${RegExp.escape(documentPath)}\\.md`));
  await expect(page.getByTestId(`comment-thread-${threadId}`)).toBeVisible();
});

test('typing comment: in Cmd+K turns into the comments badge and Backspace removes it', async ({
  page,
  api,
}) => {
  const documentPath = `palette-comment-prefix-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Prefix\n\nA plain page.\n' }]);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  await page.keyboard.press('ControlOrMeta+k');
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const input = palette.getByRole('combobox');
  await input.pressSequentially('comment:');
  await expect(palette.getByTestId('command-palette-badge-comment')).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(palette.getByTestId('command-palette-filter-comment')).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await page.keyboard.press('Backspace');
  await expect(palette.getByTestId('command-palette-badge-comment')).toHaveCount(0);
  await expect(palette.getByTestId('command-palette-filter-comment')).toHaveAttribute(
    'aria-pressed',
    'false',
  );
});
