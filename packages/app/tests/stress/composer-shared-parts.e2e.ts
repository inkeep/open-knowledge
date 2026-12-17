import { randomUUID } from 'node:crypto';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { OK_THREAD_SURFACE_PREAMBLE } from '@inkeep/openknowledge-core/handoff';
import type { BrowserContext, Page } from '@playwright/test';
import { type ApiHelpers, acpCatalogBody, expect, NAMED_THREAD_SOCKET_URL, test } from './_helpers';

const AGENT_ID = 'composer-parts-agent';
const AGENT_NAME = 'Composer Parts Agent';
const SECOND_AGENT = { id: 'composer-parts-second', name: 'Second Parts Agent' } as const;
const FIRST_PAINT_TIMEOUT_MS = 30_000;
const CHANNEL_AND_HANDSHAKE_WAIT_MS = 2 * 8_000;
const CREATE_FRAME_WAIT_MS = CHANNEL_AND_HANDSHAKE_WAIT_MS + 14_000;

const REVIEW = { name: 'review', description: 'Review the current page', input: null };
const OLD_COMMAND = { name: 'old-command', description: 'A withdrawn command', input: null };

const OFFER = {
  configOptions: [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      options: [
        { value: 'default', name: 'Default (recommended)', description: 'Opus for everyday work' },
        { value: 'opus', name: 'Opus', description: 'Opus for everyday work' },
        { value: 'haiku', name: 'Haiku', description: 'Haiku for quick answers' },
      ],
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'high', name: 'High' },
      ],
    },
  ],
};

async function offerOneAgent(
  page: Page,
  installedApps: Readonly<Record<string, boolean>> = {},
  otherAgents: readonly { readonly id: string; readonly name: string }[] = [],
): Promise<void> {
  await page.addInitScript(
    ({ id, offer }) => {
      localStorage.setItem('ok-acp-agent-offers-v1', JSON.stringify({ [id]: offer }));
    },
    { id: AGENT_ID, offer: OFFER },
  );
  await page.route('**/v1/local/agents/installed', (route) =>
    route.fulfill({ json: installedApps }),
  );
  await page.route('**/v1/local/agents/catalog', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(acpCatalogBody([{ id: AGENT_ID, name: AGENT_NAME }, ...otherAgents])),
    }),
  );
}

function earlierChat(
  threadId: string,
  availableCommands: ThreadInfo['availableCommands'],
  agent: { readonly id: string; readonly name: string } = { id: AGENT_ID, name: AGENT_NAME },
): ThreadInfo {
  return {
    threadId,
    agent: { id: agent.id, source: 'registry', name: agent.name },
    title: 'Earlier chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    availableCommands,
  };
}

const openedThreads = new WeakMap<Page, Set<string>>();

async function waitForThreadHarness(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__acpThreadHarness !== undefined, null, {
    timeout: FIRST_PAINT_TIMEOUT_MS,
  });
}

async function injectThreadInfo(page: Page, infos: readonly ThreadInfo[]): Promise<void> {
  await waitForThreadHarness(page);
  const opened = openedThreads.get(page) ?? new Set<string>();
  openedThreads.set(page, opened);
  const unopened = new Map<string, ThreadInfo>();
  for (const info of infos) if (!opened.has(info.threadId)) unopened.set(info.threadId, info);
  for (const threadId of unopened.keys()) opened.add(threadId);
  await page.evaluate(
    ({ open, frames }) => {
      const harness = window.__acpThreadHarness;
      if (harness === undefined) throw new Error('the ACP thread harness is not installed');
      for (const info of open)
        harness.openThread({ agent: info.agent, threadId: info.threadId, title: info.title });
      for (const info of frames) harness.frame({ op: 'info', info });
    },
    { open: [...unopened.values()], frames: infos },
  );
}

async function sendRoster(page: Page, threads: readonly ThreadInfo[]): Promise<void> {
  await waitForThreadHarness(page);
  await page.evaluate((roster) => {
    const harness = window.__acpThreadHarness;
    if (harness === undefined) throw new Error('the ACP thread harness is not installed');
    harness.frame({ op: 'threads', threads: roster });
  }, threads);
}

function announce(
  page: Page,
  threadId: string,
  commands: NonNullable<ThreadInfo['availableCommands']>,
): Promise<void> {
  return injectThreadInfo(page, [earlierChat(threadId, null), earlierChat(threadId, commands)]);
}

async function capturePrompts(context: BrowserContext): Promise<readonly string[]> {
  const prompts: string[] = [];
  await context.routeWebSocket(NAMED_THREAD_SOCKET_URL, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (typeof message === 'string') {
        const frame = JSON.parse(message) as { op?: string; prompt?: string };
        if (frame.op === 'create' && typeof frame.prompt === 'string') prompts.push(frame.prompt);
      }
      server.send(message);
    });
    server.onMessage((message) => socket.send(message));
  });
  return prompts;
}

async function openCommandsMenu(page: Page, addToPrompt: string): Promise<void> {
  await page.getByTestId(addToPrompt).click();
  await expect(page.getByRole('menuitem', { name: 'Mention a page' })).toBeVisible();
}

async function openDoc(page: Page, api: ApiHelpers, markdown = 'Composer parts fixture.\n') {
  const documentPath = `composer-parts-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: `${documentPath}.md`, markdown }]);
  await page.goto(`/#/${documentPath}.md`);
  await expect(page.getByTestId('ask-ai-composer-card')).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT_MS,
  });
}

async function openNewTab(page: Page, api: ApiHelpers): Promise<void> {
  await openDoc(page, api);
  await page.getByRole('main').getByTestId('editor-new-tab-button').click();
  await expect(page.getByTestId('create-prompt-card')).toBeVisible({
    timeout: FIRST_PAINT_TIMEOUT_MS,
  });
}

async function nextFrames(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

test.describe('Shared composer parts', () => {
  test('the new tab composer shows the model by name, not a gear, and no effort while none is chosen', async ({
    page,
    api,
  }) => {
    await offerOneAgent(page);
    await openNewTab(page, api);

    const settings = page.getByTestId('create-chat-settings');
    await expect(settings).toHaveText('Opus');
    await expect(page.getByTestId('create-chat-settings-effort')).toHaveCount(0);
    await expect(settings).toHaveAccessibleName('New Composer Parts Agent chat settings — Opus');
    await expect(settings.locator('svg.lucide-settings')).toHaveCount(0);
  });

  test('with nothing saved, the new tab and the Ask AI bar show what the most recently active chat with the agent used', async ({
    page,
    api,
  }) => {
    await offerOneAgent(page);
    await openNewTab(page, api);
    const chatUsing = (
      threadId: string,
      model: string,
      effort: string,
      lastActivityAt: number,
    ): ThreadInfo => ({
      ...earlierChat(threadId, null),
      lastActivityAt,
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: model,
          options: [
            { value: 'default', name: 'Default (recommended)', description: 'Opus for work' },
            { value: 'opus', name: 'Opus', description: 'Opus for work' },
            { value: 'haiku', name: 'Haiku', description: 'Haiku for quick answers' },
          ],
        },
        {
          id: 'effort',
          name: 'Effort',
          category: 'thought_level',
          type: 'select',
          currentValue: effort,
          options: [
            { value: 'default', name: 'Default' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    });
    await injectThreadInfo(page, [
      chatUsing('recent-chat', 'haiku', 'high', 20),
      chatUsing('older-chat', 'opus', 'default', 10),
    ]);

    const newTabSettings = page
      .getByTestId('create-prompt-card')
      .getByTestId('create-chat-settings');
    await expect(newTabSettings).toHaveAccessibleName(
      'New Composer Parts Agent chat settings — Haiku, High',
    );
    await newTabSettings.click();
    await expect(page.getByTestId('agent-thread-config-model')).toContainText('Haiku');
    await expect(page.getByTestId('agent-thread-config-effort')).toContainText('High');
    await page.keyboard.press('Escape');

    await openDoc(page, api);
    await expect(
      page.getByTestId('ask-ai-composer-card').getByTestId('create-chat-settings'),
    ).toHaveAccessibleName('New Composer Parts Agent chat settings — Haiku, High');
  });

  test("the chat panel label names the agent's default model and shows only an effort off its default", async ({
    page,
    api,
  }) => {
    await offerOneAgent(page);
    await openDoc(page, api);
    const chatOn = (effort: string): ThreadInfo => ({
      ...earlierChat('settings-chat', null),
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'default',
          options: [
            { value: 'default', name: 'Default (recommended)', description: 'Opus for work' },
            { value: 'opus', name: 'Opus', description: 'Opus for work' },
          ],
        },
        {
          id: 'effort',
          name: 'Effort',
          category: 'thought_level',
          type: 'select',
          currentValue: effort,
          options: [
            { value: 'default', name: 'Default' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    });
    await injectThreadInfo(page, [chatOn('default')]);

    const trigger = page.getByTestId('agent-thread-settings');
    const effort = page.getByTestId('agent-thread-effort');
    await expect(trigger).toHaveText('Opus');
    await expect(effort).toHaveCount(0);
    await expect(trigger).toHaveAccessibleName('Agent settings — Composer Parts, Opus');

    await trigger.click();
    await expect(page.getByTestId('agent-thread-config-model')).toContainText('Opus · default');
    await page.keyboard.press('Escape');

    await injectThreadInfo(page, [chatOn('high')]);
    await expect(effort).toHaveText('High');
    await expect(trigger).toHaveAccessibleName('Agent settings — Composer Parts, Opus, High');
  });

  test("the new tab composer's + menu matches the chat panel's", async ({ page, api }) => {
    await offerOneAgent(page);
    await openNewTab(page, api);
    await announce(page, 'earlier-chat', [REVIEW]);

    await page.getByTestId('create-add-to-prompt').click();
    await expect(page.getByRole('menuitem', { name: 'Attach files' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Mention a page' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Commands' }).click();

    const slashMenu = page.getByTestId('composer-slash-menu');
    await expect(slashMenu).toBeVisible();
    await expect(slashMenu).toContainText('review');
  });

  test('on the new tab, Attach files and the model label follow the chosen agent', async ({
    page,
    api,
  }) => {
    await offerOneAgent(page, { cursor: true });
    await openNewTab(page, api);

    const settings = page.getByTestId('create-chat-settings');
    await expect(settings).toBeVisible();
    await page.getByTestId('create-add-to-prompt').click();
    await expect(page.getByRole('menuitem', { name: 'Attach files' })).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByTestId('create-with-agent-menu').click();
    await page.getByTestId('create-agent-option-cursor').click();

    await expect(settings).toHaveCount(0);
    await page.getByTestId('create-add-to-prompt').click();
    await expect(page.getByRole('menuitem', { name: 'Mention a page' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Attach files' })).toHaveCount(0);
  });

  test('only a chat whose command list changed replaces the saved list, and the settings label stays', async ({
    page,
    api,
  }) => {
    await offerOneAgent(page);
    await openNewTab(page, api);
    await injectThreadInfo(page, [earlierChat('older-chat', [OLD_COMMAND])]);
    await announce(page, 'newer-chat', [REVIEW]);
    await injectThreadInfo(page, [
      { ...earlierChat('older-chat', [OLD_COMMAND]), title: 'Renamed older chat' },
    ]);

    await page.getByTestId('create-add-to-prompt').click();
    await page.getByRole('menuitem', { name: 'Commands' }).click();
    const slashMenu = page.getByTestId('composer-slash-menu');
    await expect(slashMenu).toContainText('review');
    await expect(slashMenu).not.toContainText('old-command');
    await expect(page.getByTestId('create-chat-settings')).toHaveText('Opus');
  });

  test('an agent that announces no commands takes Commands out of the new tab', async ({
    page,
    api,
  }) => {
    await offerOneAgent(page);
    await openNewTab(page, api);
    await announce(page, 'earlier-chat', [REVIEW]);
    const addToPrompt = page.getByTestId('create-add-to-prompt');
    await addToPrompt.click();
    await expect(page.getByRole('menuitem', { name: 'Commands' })).toBeVisible();
    await page.keyboard.press('Escape');

    await injectThreadInfo(page, [earlierChat('earlier-chat', [])]);

    await addToPrompt.click();
    await expect(page.getByRole('menuitem', { name: 'Mention a page' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Commands' })).toHaveCount(0);
  });

  test('a list first seen in the roster is offered when none was saved, and does not replace a saved one', async ({
    page,
    api,
  }) => {
    await offerOneAgent(page);
    await openNewTab(page, api);
    await sendRoster(page, [earlierChat('roster-chat', [REVIEW])]);

    await openCommandsMenu(page, 'create-add-to-prompt');
    const commands = page.getByRole('menuitem', { name: 'Commands' });
    await expect(commands).toBeVisible();
    await commands.click();
    const slashMenu = page.getByTestId('composer-slash-menu');
    await expect(slashMenu).toContainText('review');
    await page.keyboard.press('Escape');

    await sendRoster(page, [
      earlierChat('roster-chat', [REVIEW]),
      earlierChat('other-roster-chat', [OLD_COMMAND]),
    ]);
    await page.getByTestId('create-prompt-card').getByRole('textbox').fill('');
    await openCommandsMenu(page, 'create-add-to-prompt');
    await page.getByRole('menuitem', { name: 'Commands' }).click();
    await expect(slashMenu).toContainText('review');
    await expect(slashMenu).not.toContainText('old-command');
  });

  test('after a reconnect, the most recently active chat sets the list when two chats changed theirs', async ({
    page,
    api,
  }) => {
    await offerOneAgent(page);
    await openNewTab(page, api);
    await injectThreadInfo(page, [
      earlierChat('first-chat', null),
      earlierChat('second-chat', null),
    ]);

    await sendRoster(page, [
      { ...earlierChat('first-chat', [REVIEW]), lastActivityAt: 300 },
      { ...earlierChat('second-chat', [OLD_COMMAND]), lastActivityAt: 200 },
    ]);

    await openCommandsMenu(page, 'create-add-to-prompt');
    const commands = page.getByRole('menuitem', { name: 'Commands' });
    await expect(commands).toBeVisible();
    await commands.click();
    const slashMenu = page.getByTestId('composer-slash-menu');
    await expect(slashMenu).toContainText('review');
    await expect(slashMenu).not.toContainText('old-command');
  });

  test('a roster whose most recently active chat announced no commands offers none', async ({
    page,
    api,
  }) => {
    await offerOneAgent(page);
    await openNewTab(page, api);
    await sendRoster(page, [
      { ...earlierChat('older-chat', [REVIEW]), lastActivityAt: 100 },
      { ...earlierChat('newer-chat', []), lastActivityAt: 200 },
    ]);

    await openCommandsMenu(page, 'create-add-to-prompt');
    await expect(page.getByRole('menuitem', { name: 'Commands' })).toHaveCount(0);
  });

  test("a list storage refused to keep does not hide another window's list for another agent", async ({
    page,
    api,
  }) => {
    await page.addInitScript(() => {
      const setItem = Storage.prototype.setItem;
      Reflect.set(window, 'storeFromAnotherWindow', (key: string, value: string) => {
        setItem.call(localStorage, key, value);
        window.dispatchEvent(
          new StorageEvent('storage', { key, newValue: value, storageArea: localStorage }),
        );
      });
      Storage.prototype.setItem = function refuseCommands(key: string, value: string) {
        if (key.includes('acp-agent-commands')) {
          Reflect.set(window, 'refusedCommandsKey', key);
          throw new DOMException('Storage is full', 'QuotaExceededError');
        }
        setItem.call(this, key, value);
      };
    });
    await offerOneAgent(page, {}, [SECOND_AGENT]);
    await openNewTab(page, api);
    await announce(page, 'earlier-chat', [REVIEW]);
    const refusedKey = await page.evaluate(() => Reflect.get(window, 'refusedCommandsKey'));
    expect(typeof refusedKey).toBe('string');

    await page.evaluate(
      ({ key, value }) => Reflect.get(window, 'storeFromAnotherWindow')(key, value),
      { key: refusedKey, value: JSON.stringify({ [SECOND_AGENT.id]: [OLD_COMMAND] }) },
    );

    const slashMenu = page.getByTestId('composer-slash-menu');
    await page.getByTestId('create-with-agent-menu').click();
    await page.getByTestId(`create-agent-option-thread-registry:${SECOND_AGENT.id}`).click();
    await openCommandsMenu(page, 'create-add-to-prompt');
    await page.getByRole('menuitem', { name: 'Commands' }).click();
    await expect(slashMenu).toContainText('old-command');
    await page.keyboard.press('Escape');
    await page.getByTestId('create-prompt-card').getByRole('textbox').fill('');

    await page.getByTestId('create-with-agent-menu').click();
    await page.getByTestId(`create-agent-option-thread-registry:${AGENT_ID}`).click();
    await openCommandsMenu(page, 'create-add-to-prompt');
    await page.getByRole('menuitem', { name: 'Commands' }).click();
    await expect(slashMenu).toContainText('review');
  });

  test("a list storage refused for one agent does not keep another agent's list from being stored", async ({
    page,
    api,
  }) => {
    await page.addInitScript(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function refuseOldCommand(key: string, value: string) {
        if (key.includes('acp-agent-commands') && value.includes('old-command'))
          throw new DOMException('Storage is full', 'QuotaExceededError');
        setItem.call(this, key, value);
      };
    });
    await offerOneAgent(page, {}, [SECOND_AGENT]);
    await openNewTab(page, api);
    await announce(page, 'earlier-chat', [OLD_COMMAND]);
    await injectThreadInfo(page, [
      earlierChat('second-chat', null, SECOND_AGENT),
      earlierChat('second-chat', [REVIEW], SECOND_AGENT),
    ]);

    const slashMenu = page.getByTestId('composer-slash-menu');
    await page.getByTestId('create-with-agent-menu').click();
    await page.getByTestId(`create-agent-option-thread-registry:${AGENT_ID}`).click();
    await openCommandsMenu(page, 'create-add-to-prompt');
    await page.getByRole('menuitem', { name: 'Commands' }).click();
    await expect(slashMenu).toContainText('old-command');
    await page.keyboard.press('Escape');
    await page.getByTestId('create-prompt-card').getByRole('textbox').fill('');

    await page.reload();
    await openNewTab(page, api);
    await page.getByTestId('create-with-agent-menu').click();
    await page.getByTestId(`create-agent-option-thread-registry:${SECOND_AGENT.id}`).click();
    await openCommandsMenu(page, 'create-add-to-prompt');
    await page.getByRole('menuitem', { name: 'Commands' }).click();
    await expect(slashMenu).toContainText('review');
  });

  test('commands stay offered for this session when the browser refuses to store them', async ({
    page,
    api,
  }) => {
    await page.addInitScript(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function refuseCommands(key: string, value: string) {
        if (key.includes('acp-agent-commands'))
          throw new DOMException('Storage is full', 'QuotaExceededError');
        setItem.call(this, key, value);
      };
    });
    await offerOneAgent(page);
    await openNewTab(page, api);
    await announce(page, 'earlier-chat', [REVIEW]);

    await openCommandsMenu(page, 'create-add-to-prompt');
    await expect(page.getByRole('menuitem', { name: 'Commands' })).toBeVisible();
    await page.keyboard.press('Escape');

    await injectThreadInfo(page, [earlierChat('earlier-chat', [])]);
    await openCommandsMenu(page, 'create-add-to-prompt');
    await expect(page.getByRole('menuitem', { name: 'Commands' })).toHaveCount(0);
  });

  test('with no commands announced, / in the new tab stays plain text', async ({ page, api }) => {
    await offerOneAgent(page);
    await openNewTab(page, api);

    const input = page.getByTestId('create-prompt-card').getByRole('textbox');
    await input.click();
    await page.keyboard.type('/re');
    await expect(input).toContainText('/re');
    await nextFrames(page);

    await expect(page.getByTestId('composer-slash-menu')).toHaveCount(0);
  });

  test('a picked command turns back into text when the chosen agent has no commands', async ({
    page,
    api,
  }) => {
    await offerOneAgent(page, { cursor: true });
    await openNewTab(page, api);
    await announce(page, 'earlier-chat', [REVIEW]);
    const input = page.getByTestId('create-prompt-card').getByRole('textbox');

    await page.getByTestId('create-add-to-prompt').click();
    await page.getByRole('menuitem', { name: 'Commands' }).click();
    await expect(page.getByTestId('composer-slash-menu')).toContainText('review');
    await expect(input).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(input.locator('[data-composer-command="review"]')).toBeVisible();

    await page.getByTestId('create-with-agent-menu').click();
    await page.getByTestId('create-agent-option-cursor').click();

    await expect(input.locator('[data-composer-command]')).toHaveCount(0);
    await expect(input).toContainText('/review');
  });

  test('a picked command restored with the draft turns into text when the agent has no known commands', async ({
    page,
    api,
  }) => {
    await offerOneAgent(page);
    await openNewTab(page, api);
    await announce(page, 'earlier-chat', [REVIEW]);
    const input = page.getByTestId('create-prompt-card').getByRole('textbox');
    await page.getByTestId('create-add-to-prompt').click();
    await page.getByRole('menuitem', { name: 'Commands' }).click();
    await expect(page.getByTestId('composer-slash-menu')).toContainText('review');
    await expect(input).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(input.locator('[data-composer-command="review"]')).toBeVisible();
    await page.keyboard.type('the roadmap');
    await expect(input).toContainText('the roadmap');

    await page.evaluate(() => {
      for (const key of Object.keys(localStorage))
        if (key.includes('acp-agent-commands')) localStorage.removeItem(key);
    });
    await page.reload();
    await page.getByRole('main').getByTestId('editor-new-tab-button').click();
    const restored = page.getByTestId('create-prompt-card').getByRole('textbox');
    await expect(restored).toContainText('/review the roadmap', {
      timeout: FIRST_PAINT_TIMEOUT_MS,
    });
    await expect(restored.locator('[data-composer-command]')).toHaveCount(0);
  });

  test('a mentioned .mdx page reaches the agent under its own extension', async ({
    page,
    context,
    api,
  }) => {
    await offerOneAgent(page);
    const prompts = await capturePrompts(context);
    const documentPath = `composer-parts-${randomUUID().slice(0, 8)}`;
    const mdxName = `mdx-notes-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([
      { name: `${documentPath}.md`, markdown: 'Composer parts fixture.\n' },
      { name: `${mdxName}.mdx`, markdown: '# MDX notes\n' },
    ]);
    await page.goto(`/#/${documentPath}.md`);
    await page.getByRole('main').getByTestId('editor-new-tab-button').click();
    const input = page.getByTestId('create-prompt-card').getByRole('textbox');
    await expect(input).toBeVisible({ timeout: FIRST_PAINT_TIMEOUT_MS });

    await page.getByTestId('create-add-to-prompt').click();
    await page.getByRole('menuitem', { name: 'Mention a page' }).click();
    await expect(input).toBeFocused();
    await page.keyboard.type(mdxName);
    await expect(page.getByRole('option').first()).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(input.getByRole('button', { name: /^Remove .* from context$/ })).toBeVisible();
    await page.keyboard.type('summarize it');
    await page.getByTestId('create-with-agent').click();

    await expect.poll(() => prompts.length, { timeout: CREATE_FRAME_WAIT_MS }).toBeGreaterThan(0);
    expect(prompts[0]).toContain(`${mdxName}.mdx`);
  });

  test('the Ask AI bar sends an announced command as typed', async ({ page, context, api }) => {
    await offerOneAgent(page);
    const prompts = await capturePrompts(context);
    await openDoc(page, api, 'Command fixture.\n');
    await announce(page, 'earlier-chat', [REVIEW]);
    const input = page.getByRole('textbox', { name: 'Ask AI', exact: true });

    await page.getByTestId('ask-ai-add-to-prompt').click();
    await page.getByRole('menuitem', { name: 'Commands' }).click();
    await expect(page.getByTestId('composer-slash-menu')).toContainText('review');
    await expect(input).toBeFocused();
    await expect(input).toContainText('/');
    await page.keyboard.press('Enter');
    await expect(input.locator('[data-composer-command="review"]')).toBeVisible();
    await page.keyboard.type('the summary');
    await expect(input).toContainText('the summary');
    await page.getByTestId('ask-ai-send').click();

    await expect.poll(() => prompts.length, { timeout: CREATE_FRAME_WAIT_MS }).toBeGreaterThan(0);
    expect(prompts[0]).toMatch(/^\/review the summary/);
    expect(prompts[0]).not.toContain(OK_THREAD_SURFACE_PREAMBLE);
  });

  test('with a passage pinned, the Ask AI bar offers no Commands', async ({ page, api }) => {
    await offerOneAgent(page);
    await openDoc(page, api, 'A passage to ask about.\n');
    await announce(page, 'earlier-chat', [REVIEW]);
    const addToPrompt = page.getByTestId('ask-ai-add-to-prompt');
    await addToPrompt.click();
    await expect(page.getByRole('menuitem', { name: 'Commands' })).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByRole('main').getByText('A passage to ask about.').dblclick();
    await expect(page.getByTestId('composer-selection-pill')).toBeVisible();

    await addToPrompt.click();
    await expect(page.getByRole('menuitem', { name: 'Mention a page' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Commands' })).toHaveCount(0);
  });

  test('files dragged over the Ask AI bar tint the whole card', async ({ page, api }) => {
    await offerOneAgent(page);
    await openDoc(page, api);
    const card = page.getByTestId('ask-ai-composer-card');
    const background = () => card.evaluate((element) => getComputedStyle(element).backgroundColor);
    const resting = await background();

    await card.evaluate((element) => {
      const data = new DataTransfer();
      data.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }));
      element.dispatchEvent(
        new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: data }),
      );
    });

    await expect(card).toHaveAttribute('data-drag-active', /^(accept|refuse)$/);
    await expect.poll(background).not.toBe(resting);
  });
});
