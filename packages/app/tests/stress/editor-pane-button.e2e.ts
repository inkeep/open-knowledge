import type { Page } from '@playwright/test';
import type { ApiHelpers } from './_helpers';
import {
  test as baseTest,
  CHAT_PANE_CARD,
  EDITOR_PANE_CARD,
  expect,
  expectEditorHidden,
  headerPaneButton,
  selectText,
  setHeaderPane,
  stubAgentCatalog,
  waitForActiveProviderSynced,
} from './_helpers';
import { brainFileActions } from './_helpers/brain-mutation-requests.ts';
import {
  type startHiddenChatAgent,
  withHiddenChatAgent,
} from './hidden-chat-transport.test-helper';

type LiveThread = Awaited<ReturnType<typeof startHiddenChatAgent>>;

const test = baseTest.extend<{ liveThread: LiveThread }>({
  liveThread: async ({ workerServer }, use) => {
    await withHiddenChatAgent(workerServer, use, 'Editor Pane');
  },
});

const BOOT_TIMEOUT_MS = 30_000;
const THREAD_FIRST_RENDER_TIMEOUT_MS = 60_000;
const DOC_TEXT = 'The quick brown fox jumps over the lazy dog.';
const EDITOR_REGION = '[data-editor-region]';
const NARROW_VIEWPORT = { width: 767, height: 900 };

function threadRootSelector(threadId: string): string {
  return `[data-session-id="${threadId}"] [data-agent-thread-root]`;
}

function otherPath(slug: string): string {
  return `editor-pane-${slug}-other-${test.info().workerIndex}`;
}

async function seedDoc(api: ApiHelpers, slug: string, extraParagraphs = 0): Promise<string> {
  const name = `editor-pane-${slug}-${test.info().workerIndex}`;
  const filler = Array.from(
    { length: extraParagraphs },
    (_, i) => `Paragraph ${i + 1}. ${DOC_TEXT}`,
  );
  const other = otherPath(slug);
  await api.seedDocs([
    { name, markdown: [`# ${name}`, DOC_TEXT, ...filler].join('\n\n') },
    { name: other, markdown: `# ${other}\n\nThe other document.\n` },
  ]);
  return name;
}

async function waitForDocument(page: Page): Promise<void> {
  await expect(page.locator('.tiptap-editor .ProseMirror').first()).toContainText(DOC_TEXT, {
    timeout: BOOT_TIMEOUT_MS,
  });
}

async function addCommentInEditor(
  page: Page,
  documentPath: string,
  passage: string,
  body: string,
): Promise<void> {
  const editor = page.locator('.tiptap-editor .ProseMirror').first();
  await expect(editor).toContainText(passage);
  await selectText(page, passage);
  await page.getByTestId('comment-bubble-button').click();
  await page
    .getByRole('textbox', { name: /add a comment/i })
    .last()
    .click();
  await page.keyboard.type(body);
  await page.getByRole('button', { name: 'Add Comment (Enter)' }).click();
  await expect
    .poll(async () => {
      const response = await page.request.get('/v1/brains/local/comments', {
        headers: { 'openknowledge-connection-type': 'browser' },
      });
      const listed = (await response.json()) as {
        items: { path?: string; messages: { body: string }[] }[];
      };
      return listed.items.some(
        (thread) =>
          thread.path === `${documentPath}.md` &&
          thread.messages.some((message) => message.body === body),
      );
    })
    .toBe(true);
  await page.waitForFunction(() => {
    const provider = window.__activeProvider;
    const active = window.__activeEditor;
    if (!provider || !active || provider.hasUnsyncedChanges) return false;
    let marked = false;
    active.state.doc.descendants((node) => {
      if (node.marks.some((mark) => mark.type.name === 'commentThread')) marked = true;
    });
    return marked;
  });
}

async function openWeb(page: Page, api: ApiHelpers, slug: string, extraParagraphs = 0) {
  const name = await seedDoc(api, slug, extraParagraphs);
  await stubAgentCatalog(page);
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect(headerPaneButton(page, 'agents')).toBeVisible({ timeout: BOOT_TIMEOUT_MS });
  await waitForDocument(page);
  return name;
}

async function hideEditor(page: Page): Promise<void> {
  await page.setViewportSize(NARROW_VIEWPORT);
  await setHeaderPane(page, 'agents', true);
  await expectEditorHidden(page);
}

async function panelButtonNames(page: Page): Promise<(string | null)[]> {
  return page
    .getByRole('group', { name: 'Panels' })
    .getByRole('button')
    .evaluateAll((buttons) => buttons.map((b) => b.getAttribute('aria-label')));
}

test.describe('the Editor header button', () => {
  test('appears first in the Panels group only below 48rem, names itself Editor and shows no shortcut', async ({
    page,
    api,
  }) => {
    await openWeb(page, api, 'order');
    expect(await panelButtonNames(page)).toEqual(['Agents']);

    await page.setViewportSize(NARROW_VIEWPORT);
    await expect(headerPaneButton(page, 'editor')).toHaveAttribute('aria-pressed', 'true');
    expect(await panelButtonNames(page)).toEqual(['Editor', 'Agents']);

    await headerPaneButton(page, 'editor').hover();
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toHaveText('Editor');
    await expect(tooltip.locator('[data-slot="kbd"]')).toHaveCount(0);
  });

  test('keyboard activation shows the editor and moves focus into it, and does nothing once it is shown', async ({
    page,
    api,
  }) => {
    await openWeb(page, api, 'keyboard');
    await hideEditor(page);
    const button = headerPaneButton(page, 'editor');
    await button.focus();
    await page.keyboard.press('Space');
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(EDITOR_PANE_CARD)).not.toHaveAttribute('inert', '');
    await expect(page.locator(EDITOR_REGION)).toBeFocused();

    await button.focus();
    await page.keyboard.press('Enter');
    await expect(button).toBeFocused();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(EDITOR_PANE_CARD)).not.toHaveAttribute('inert', '');
  });

  test('leaving for Agents and coming back keeps the same editor, tabs and scroll position without reloading', async ({
    page,
    api,
  }) => {
    await openWeb(page, api, 'same-instance', 80);
    await page.setViewportSize(NARROW_VIEWPORT);
    const scroller = page.getByTestId('editor-scroll-container').first();
    await expect(scroller).toBeVisible();
    await scroller.evaluate((el) => {
      el.scrollTop = 900;
    });
    const before = await page.evaluate(() => {
      const editor = document.querySelector('.tiptap-editor .ProseMirror') as
        | (HTMLElement & { __editorPaneMark?: string })
        | null;
      if (editor === null) throw new Error('no editor');
      editor.__editorPaneMark = 'kept';
      return {
        tabs: [...document.querySelectorAll('[data-editor-tab-id]')].map((t) =>
          t.getAttribute('data-editor-tab-id'),
        ),
      };
    });
    const scrollBefore = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollBefore).toBeGreaterThan(0);

    await hideEditor(page);
    await setHeaderPane(page, 'editor', true);

    await expect(page.locator(EDITOR_PANE_CARD)).not.toHaveAttribute('inert', '');
    const after = await page.evaluate(() => {
      const editor = document.querySelector('.tiptap-editor .ProseMirror') as
        | (HTMLElement & { __editorPaneMark?: string })
        | null;
      return {
        mark: editor?.__editorPaneMark ?? null,
        tabs: [...document.querySelectorAll('[data-editor-tab-id]')].map((t) =>
          t.getAttribute('data-editor-tab-id'),
        ),
      };
    });
    expect(after.mark).toBe('kept');
    expect(after.tabs).toEqual(before.tabs);
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(scrollBefore);
  });
});

async function openThread(
  page: Page,
  title: string,
  { threadId, agent }: LiveThread,
): Promise<string> {
  await page.waitForFunction(() => Boolean(window.__acpThreadHarness), null, {
    timeout: BOOT_TIMEOUT_MS,
  });
  await page.evaluate(
    (options) => {
      const harness = window.__acpThreadHarness;
      if (harness === undefined) throw new Error('ACP thread harness is not installed');
      harness.openThread(options);
    },
    { threadId, agent, title },
  );
  await expect(page.locator(threadRootSelector(threadId))).toBeVisible({
    timeout: THREAD_FIRST_RENDER_TIMEOUT_MS,
  });
  return threadId;
}

async function pushAgentMessage(page: Page, threadId: string, text: string): Promise<void> {
  await page.evaluate(
    ({ id, message }) => {
      const harness = window.__acpThreadHarness;
      if (harness === undefined) throw new Error('ACP thread harness is not installed');
      harness.pushUpdates(id, [
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: message } },
      ] as Parameters<typeof harness.pushUpdates>[1]);
    },
    { id: threadId, message: text },
  );
}

test.describe('agent threads', () => {
  test('opens the requested thread when another thread stays mounted', async ({
    page,
    api,
    liveThread,
  }) => {
    const requested = await liveThread.createThread();
    await openWeb(page, api, 'thread-root-scope');
    await setHeaderPane(page, 'agents', true);

    const agents = page.locator(CHAT_PANE_CARD);
    const backgroundThread = page.locator(threadRootSelector(liveThread.threadId));
    const requestedThread = page.locator(threadRootSelector(requested));
    await expect(requestedThread).toHaveCount(1);
    await agents.locator(`[role="tab"][data-tab-id="${liveThread.threadId}"]`).click();
    await expect(backgroundThread).toBeVisible({ timeout: THREAD_FIRST_RENDER_TIMEOUT_MS });

    await agents.locator(`[role="tab"][data-tab-id="${requested}"]`).click();
    await expect(requestedThread).toBeVisible({ timeout: THREAD_FIRST_RENDER_TIMEOUT_MS });
    await expect(backgroundThread).toHaveCount(1);
  });
});

async function expectEditorShownOn(page: Page, documentPath: string): Promise<void> {
  await expect(page.locator(EDITOR_PANE_CARD)).toBeVisible();
  await expect(page.locator(EDITOR_PANE_CARD)).not.toHaveAttribute('inert', '');
  await expect
    .poll(() => page.evaluate(() => decodeURIComponent(window.location.hash)))
    .toContain(documentPath);
}

async function quickOpen(page: Page, documentPath: string): Promise<void> {
  await page.keyboard.press('ControlOrMeta+k');
  const input = page.locator('[data-slot="command-input"]');
  await expect(input).toBeFocused();
  await input.fill(documentPath);
  const row = page.locator(`[data-slot="command-list"] [data-testid^="command-palette-nav-"]`, {
    hasText: documentPath,
  });
  await expect(row.first()).toBeVisible();
  await row.first().click();
  await expect(page.locator('[data-slot="command-list"]')).toBeHidden();
}

test.describe('deliberate opens show an editor hidden behind Agents', () => {
  test('quick open of another document and of the active one both show the editor on it', async ({
    page,
    api,
  }) => {
    const active = await openWeb(page, api, 'quick-open');
    const other = otherPath('quick-open');

    await hideEditor(page);
    await quickOpen(page, other);
    await expectEditorShownOn(page, other);

    await hideEditor(page);
    await quickOpen(page, other);
    await expectEditorShownOn(page, other);
    expect(active).not.toBe(other);
  });

  test('going back shows the editor on the earlier document', async ({ page, api }) => {
    const first = await openWeb(page, api, 'back');
    const second = otherPath('back');
    for (const documentPath of [second, first]) {
      await page.evaluate((hash) => {
        window.location.hash = hash;
      }, `#/${documentPath}.md`);
      await expectEditorShownOn(page, documentPath);
    }

    await hideEditor(page);
    await page.goBack();
    await expectEditorShownOn(page, second);
  });

  test('a link in an agent message to the document already open shows the editor', async ({
    page,
    api,
    liveThread,
  }) => {
    const name = await openWeb(page, api, 'agent-link');
    await setHeaderPane(page, 'agents', true);
    const threadId = await openThread(page, 'Agent link', liveThread);
    await pushAgentMessage(page, threadId, `See [the notes](#/${name}.md).`);
    const link = page.getByTestId('agent-thread-doc-link');
    await expect(link).toBeVisible();

    await hideEditor(page);
    await link.click();
    await expectEditorShownOn(page, name);
  });

  test('follow-the-agent navigation to another document shows the editor', async ({
    page,
    api,
    liveThread,
  }) => {
    await openWeb(page, api, 'follow');
    const second = otherPath('follow');
    await setHeaderPane(page, 'agents', true);
    const threadId = await openThread(page, 'Follow', liveThread);
    const thread = page.locator(threadRootSelector(threadId));
    await hideEditor(page);
    await thread.locator('[data-testid="agent-thread-composer"]:visible').fill('Edit the notes');
    await thread.locator('[data-testid="agent-thread-send"]:visible').click();
    await expect(thread.locator('[data-testid="agent-thread-transcript"]:visible')).toContainText(
      'Streaming',
    );
    await expect(page.locator('[data-follow-pill]')).toHaveText('Following Editor Pane');

    await page.evaluate(
      ({ id, documentPath }) => {
        const harness = window.__acpThreadHarness;
        if (harness === undefined) throw new Error('ACP thread harness is not installed');
        harness.pushUpdates(id, [
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'follow-edit',
            title: 'Edit the other document',
            kind: 'edit',
            status: 'completed',
            rawInput: { docName: documentPath },
            _meta: { claudeCode: { toolName: 'mcp__open-knowledge__edit' } },
          },
        ] as Parameters<typeof harness.pushUpdates>[1]);
      },
      { id: threadId, documentPath: `${second}.md` },
    );
    await expectEditorShownOn(page, `${second}.md`);
  });

  test('a comment marker on the document leaves with the editor and returns with it', async ({
    page,
    api,
  }) => {
    const name = await openWeb(page, api, 'comment-marker');
    await addCommentInEditor(page, name, 'brown fox', 'Is the fox brown?');
    await page.reload();
    await waitForActiveProviderSynced(page);
    const marker = page.getByRole('button', { name: 'Open comment', exact: true });
    await expect(marker).toBeVisible();

    await hideEditor(page);
    await expect(marker).toHaveCount(0);

    await setHeaderPane(page, 'editor', true);
    await expect(marker).toBeVisible();
  });

  test('the bubble menu over a selection leaves with the editor', async ({ page, api }) => {
    await openWeb(page, api, 'bubble-menu');
    await page.getByText(DOC_TEXT, { exact: true }).click({ clickCount: 3 });
    const bubbleMenu = page.getByTestId('bubble-menu-bar');
    await expect(bubbleMenu).toBeVisible();

    await hideEditor(page);
    await expect(bubbleMenu).toHaveCount(0);
  });

  test('renaming the open document keeps a hidden editor hidden, while an address change from outside shows it', async ({
    page,
    api,
  }) => {
    const first = await openWeb(page, api, 'rename');
    const second = otherPath('rename');
    await quickOpen(page, second);
    await expectEditorShownOn(page, second);
    await expect(page.locator('[data-editor-tab-id]')).toHaveCount(2);
    await hideEditor(page);
    await page.evaluate(() => {
      const counted = window as unknown as { __hashChanges: number };
      counted.__hashChanges = 0;
      window.addEventListener('hashchange', () => {
        counted.__hashChanges += 1;
      });
    });

    const renamed = `${second}-renamed.md`;
    const response = await brainFileActions(new URL(page.url()).origin).move({
      kind: 'file',
      fromPath: `${second}.md`,
      toPath: renamed,
    });
    expect(response.status).toBe(200);
    await expect
      .poll(() => page.evaluate(() => decodeURIComponent(window.location.hash)))
      .toContain(renamed);
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { __hashChanges: number }).__hashChanges),
      )
      .toBeGreaterThan(0);
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await expectEditorHidden(page);

    await page.evaluate((hash) => {
      window.location.hash = hash;
    }, `#/${first}.md`);
    await expectEditorShownOn(page, first);
  });

  async function runPaletteCommand(page: Page, query: string, commandId: string): Promise<void> {
    await page.keyboard.press('ControlOrMeta+k');
    const input = page.locator('[data-slot="command-input"]');
    await expect(input).toBeFocused();
    await input.fill(query);
    const row = page.getByTestId(`command-palette-${commandId}`);
    await expect(row).toBeVisible();
    await row.click();
  }

  test('Blob Run from the palette shows the editor with the game open', async ({ page, api }) => {
    await openWeb(page, api, 'blob-run');
    await hideEditor(page);
    await runPaletteCommand(page, 'blob', 'open-blob-run');
    await expect(headerPaneButton(page, 'editor')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-slot="ok-blob-runner"]')).toBeVisible();
  });

  test('Skills from the palette shows the editor with the skills dock open', async ({
    page,
    api,
  }) => {
    await openWeb(page, api, 'skills-dock');
    await hideEditor(page);
    await runPaletteCommand(page, 'skills', 'open-skills');
    await expect(headerPaneButton(page, 'editor')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('skills-dock')).toBeVisible();
  });

  test('Expand all from the palette shows the editor', async ({ page, api }) => {
    await openWeb(page, api, 'tree-commands');
    await hideEditor(page);
    await runPaletteCommand(page, 'expand', 'expand-all-tree');
    await expect(headerPaneButton(page, 'editor')).toHaveAttribute('aria-pressed', 'true');
  });

  test('a file created from the palette opens with the editor shown', async ({ page, api }) => {
    await openWeb(page, api, 'palette-new-file');
    await hideEditor(page);
    await runPaletteCommand(page, 'new file', 'new-file');
    const name = `palette-made-${test.info().workerIndex}`;
    const nameInput = page.getByPlaceholder('my-note');
    await expect(nameInput).toBeVisible();
    await nameInput.fill(name);
    await nameInput.press('Enter');
    await expectEditorShownOn(page, name);
  });

  test('asking for a side panel tab from the palette shows the editor', async ({ page, api }) => {
    await openWeb(page, api, 'graph');
    await hideEditor(page);
    await page.keyboard.press('ControlOrMeta+k');
    const input = page.locator('[data-slot="command-input"]');
    await input.fill('graph');
    await page.getByTestId('command-palette-open-graph').click();
    await expect(headerPaneButton(page, 'editor')).toHaveAttribute('aria-pressed', 'true');
  });
});

test.describe('editor shortcuts show an editor hidden behind Agents before acting', () => {
  test('the next-tab shortcut shows the editor and switches tabs', async ({ page, api }) => {
    const first = await openWeb(page, api, 'next-tab');
    const second = otherPath('next-tab');
    const editor = page.locator('.tiptap-editor .ProseMirror').first();
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' kept');
    await expect(editor).toContainText('kept');
    await quickOpen(page, second);
    await expectEditorShownOn(page, second);
    await expect(page.locator('[data-editor-tab-id]')).toHaveCount(2);

    await hideEditor(page);
    await page.keyboard.press('Control+Tab');
    await expectEditorShownOn(page, first);
  });

  test('the side panel and file list shortcuts show the editor', async ({ page, api }) => {
    await openWeb(page, api, 'panel-shortcuts');
    await hideEditor(page);
    await page.keyboard.press('ControlOrMeta+Alt+KeyB');
    await expect(headerPaneButton(page, 'editor')).toHaveAttribute('aria-pressed', 'true');

    await hideEditor(page);
    await page.keyboard.press('ControlOrMeta+Alt+KeyS');
    await expect(headerPaneButton(page, 'editor')).toHaveAttribute('aria-pressed', 'true');
  });
});

test.describe('dialogs that ride the address bar', () => {
  test('opening and closing Settings leaves a hidden editor hidden', async ({ page, api }) => {
    const name = await openWeb(page, api, 'brain-settings');
    await hideEditor(page);

    await page.getByTestId('header-settings-button').click();
    await expect(page.getByRole('dialog', { name: 'Brain settings' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Brain settings' })).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => decodeURIComponent(window.location.hash)))
      .toContain(name);

    await expectEditorHidden(page);
  });
});
