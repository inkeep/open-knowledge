import { randomUUID } from 'node:crypto';
import type { ThreadServerFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { Page } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import {
  dockUnitRect,
  expect,
  NAMED_THREAD_SOCKET_URL,
  test,
  waitForActiveProviderSynced,
} from './_helpers';
import { hideRegistryAgents, sendAgentThreadLaunches } from './agent-thread-launch.test-helper';
import { startHiddenChatAgent } from './hidden-chat-transport.test-helper';

async function chatWidth(page: Page): Promise<number> {
  return (await dockUnitRect(page, 'agents'))?.width ?? 0;
}

async function registerFixtureAgent(page: Page, agentId: string): Promise<void> {
  await page.addInitScript((id) => {
    localStorage.setItem(
      'ok-acp-registered-agents-v1',
      JSON.stringify({
        agents: [{ source: 'custom', id, name: 'Hidden activity fixture' }],
        defaultKey: `custom:${id}`,
      }),
    );
  }, agentId);
}

function collectBrowserThreadIds(page: Page, fixtureThreadId: string): Set<string> {
  const threadIds = new Set<string>();
  page.on('websocket', (socket) => {
    if (!NAMED_THREAD_SOCKET_URL.test(socket.url())) return;
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return;
      const frame = JSON.parse(payload) as ThreadServerFrame;
      if (frame.op === 'threads') {
        for (const thread of frame.threads) {
          if (thread.threadId !== fixtureThreadId) threadIds.add(thread.threadId);
        }
      }
      if (frame.op === 'created' && frame.info.threadId !== fixtureThreadId)
        threadIds.add(frame.info.threadId);
    });
  });
  return threadIds;
}

async function closeCreatedThreads(
  fixture: Awaited<ReturnType<typeof startHiddenChatAgent>>,
  createdThreadIds: Set<string>,
): Promise<void> {
  try {
    for (const id of createdThreadIds) await fixture.closeThread(id);
  } finally {
    await fixture.close();
  }
}
test.beforeEach(async ({ page }) => {
  await hideRegistryAgents(page);
});
test('Chat shortcut restores a hidden real thread in the same frame', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `chat-shortcut-${randomUUID()}`;
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await api.seedDocs([{ name: documentPath, markdown: '# Chat shortcut fixture\n' }]);
  const fixture = await startHiddenChatAgent(workerServer);
  fixture.trackBrowserLaunches(page);
  await registerFixtureAgent(page, fixture.agentId);
  const createdThreadIds = collectBrowserThreadIds(page, fixture.threadId);
  const client = await page.context().newCDPSession(page);
  const frames: string[] = [];
  client.on('Page.screencastFrame', (event) => {
    frames.push(event.data);
    void client.send('Page.screencastFrameAck', { sessionId: event.sessionId });
  });
  try {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    const button = page.getByTestId('header-pane-button-agents');
    await expect(button).toBeVisible();
    await button.click();
    await expect.poll(() => chatWidth(page)).toBeGreaterThan(250);
    const threadTab = page.locator(`[role="tab"][data-tab-id="${fixture.threadId}"]`);
    await expect(threadTab).toHaveCount(1);
    await threadTab.click();
    await button.click();
    await expect.poll(() => chatWidth(page)).toBe(0);
    await expect(button).toHaveAttribute('aria-pressed', 'false');
    await page.evaluate(() => {
      const swatch = document.createElement('div');
      Object.assign(swatch.style, {
        position: 'fixed',
        left: '0',
        top: '0',
        width: '32px',
        height: '32px',
        zIndex: '2147483647',
        pointerEvents: 'none',
      });
      const ticker = document.createElement('div');
      Object.assign(ticker.style, {
        position: 'fixed',
        left: '40px',
        top: '0',
        width: '8px',
        height: '8px',
        zIndex: '2147483647',
        pointerEvents: 'none',
      });
      document.body.append(swatch, ticker);
      const firstUnit = document.querySelector('[data-dock-unit="agents"]');
      let unitReplaced = false;
      let tickCount = 0;
      const sample = () => {
        const unit = document.querySelector('[data-dock-unit="agents"]');
        const button = document.querySelector('[data-testid="header-pane-button-agents"]');
        if (unit !== firstUnit) unitReplaced = true;
        const wide =
          unit instanceof HTMLElement &&
          !unit.hidden &&
          !unit.hasAttribute('data-dock-unit-off') &&
          unit.getBoundingClientRect().width > 0;
        const pressed = button?.getAttribute('aria-pressed') === 'true';
        swatch.style.backgroundColor = wide
          ? pressed
            ? 'rgb(0, 255, 0)'
            : 'rgb(255, 0, 0)'
          : pressed
            ? 'rgb(255, 0, 255)'
            : 'rgb(0, 0, 255)';
      };
      const mutation = new MutationObserver((records) => {
        if (records.some((record) => record.target !== swatch && record.target !== ticker))
          sample();
      });
      mutation.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['aria-pressed', 'hidden', 'data-dock-unit-off', 'style'],
      });
      let running = true;
      const tick = () => {
        if (!running) return;
        tickCount += 1;
        if (tickCount % 6 === 0)
          ticker.style.backgroundColor =
            tickCount % 12 === 0 ? 'rgb(0, 0, 0)' : 'rgb(255, 255, 255)';
        sample();
        requestAnimationFrame(tick);
      };
      sample();
      requestAnimationFrame(tick);
      Object.assign(window, {
        __qa009Samples: {
          unitReplaced: () => unitReplaced,
          stop: () => {
            running = false;
            mutation.disconnect();
            swatch.remove();
            ticker.remove();
          },
        },
      });
    });
    await client.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
    await expect.poll(() => frames.length).toBeGreaterThan(0);
    await page.keyboard.press('ControlOrMeta+Shift+j');
    await expect.poll(() => chatWidth(page)).toBeGreaterThan(250);
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    const firstWidth = await chatWidth(page);
    await page.keyboard.press('ControlOrMeta+Shift+j');
    await expect.poll(() => chatWidth(page)).toBeGreaterThan(250);
    await expect(button).toHaveAttribute('aria-pressed', 'true');
    const framesAfterReveal = frames.length;
    await expect.poll(() => frames.length).toBeGreaterThan(framesAfterReveal);
    await client.send('Page.stopScreencast');
    const unitReplaced = await page.evaluate(
      () =>
        (
          window as Window & {
            __qa009Samples?: { unitReplaced(): boolean };
          }
        ).__qa009Samples?.unitReplaced() ?? false,
    );
    const samples = await page.evaluate(async (paintedFrames) => {
      const canvas = document.createElement('canvas');
      canvas.width = 1;
      canvas.height = 1;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Canvas 2D context unavailable');
      const painted: Array<{ width: number; pressed: boolean }> = [];
      for (const frame of paintedFrames) {
        const bytes = Uint8Array.from(atob(frame), (character) => character.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        context.drawImage(image, 8, 8, 1, 1, 0, 0, 1, 1);
        image.close();
        const [red, green, blue] = context.getImageData(0, 0, 1, 1).data;
        if (red > 200 && green < 50 && blue < 50) {
          painted.push({ width: 1, pressed: false });
        } else if (green > 200 && red < 50 && blue < 50) {
          painted.push({ width: 1, pressed: true });
        } else if (blue > 200 && red < 50 && green < 50) {
          painted.push({ width: 0, pressed: false });
        } else if (red > 200 && blue > 200 && green < 50) {
          painted.push({ width: 0, pressed: true });
        }
      }
      (
        window as Window & {
          __qa009Samples?: { stop(): void };
        }
      ).__qa009Samples?.stop();
      return painted;
    }, frames);
    expect(samples.length).toBeGreaterThan(0);
    expect(
      samples.some((sample) => sample.width > 0),
      JSON.stringify({ frames: frames.length, unitReplaced, samples }),
    ).toBe(true);
    expect(samples.filter((sample) => sample.pressed !== sample.width > 0)).toEqual([]);
    await expect(threadTab).toHaveCount(1);
    await expect(
      page.locator(`[data-session-id="${fixture.threadId}"] [data-testid="agent-thread-composer"]`),
    ).toBeAttached();
    await threadTab.focus();
    await expect(threadTab).toBeFocused();
    await page.screenshot({ path: test.info().outputPath('chat-shortcut-restored.png') });
    await test.info().attach('chat-shortcut-observations', {
      body: JSON.stringify(
        { documentPath, threadId: fixture.threadId, firstWidth, unitReplaced, samples, pageErrors },
        null,
        2,
      ),
      contentType: 'application/json',
    });
    expect(pageErrors).toEqual([]);
  } finally {
    await client.detach();
    await closeCreatedThreads(fixture, createdThreadIds);
  }
});

for (const action of [
  'open Ask AI in a new tab',
  'reuse the active thread with Ask AI',
  'launch an agent thread',
] as const) {
  test(`${action} reveals a hidden Chat pane with an existing thread`, async ({
    page,
    api,
    workerServer,
  }) => {
    const documentPath = `chat-shortcut-${randomUUID()}`;
    await api.seedDocs([{ name: documentPath, markdown: '# Chat reveal fixture\n' }]);
    const fixture = await startHiddenChatAgent(workerServer);
    fixture.trackBrowserLaunches(page);
    await registerFixtureAgent(page, fixture.agentId);
    const createdThreadIds = collectBrowserThreadIds(page, fixture.threadId);
    try {
      await page.setViewportSize({ width: 1600, height: 900 });
      await page.goto(`/#/${documentPath}.md`);
      await waitForActiveProviderSynced(page);
      const button = page.getByTestId('header-pane-button-agents');
      const mount = page.locator('[data-agents-panel-mount]');
      const threadTab = page.locator(`[role="tab"][data-tab-id="${fixture.threadId}"]`);
      await expect(button).toBeVisible();
      await expect(threadTab).toHaveCount(1);
      await button.click();
      await expect.poll(() => chatWidth(page)).toBeGreaterThan(250);
      await expect(threadTab).toHaveCount(1);
      await threadTab.click();
      const tabs = mount.locator('[role="tab"][data-tab-id]');
      await button.click();
      await expect.poll(() => chatWidth(page)).toBe(0);
      await expect(button).toHaveAttribute('aria-pressed', 'false');
      const originalTabIds = await tabs.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute('data-tab-id')).sort(),
      );
      expect(originalTabIds).toContain(fixture.threadId);

      if (
        action === 'open Ask AI in a new tab' ||
        action === 'reuse the active thread with Ask AI'
      ) {
        await page.evaluate((newTab) => {
          window.dispatchEvent(
            new CustomEvent('openknowledge:active-terminal-input', {
              detail: { text: 'Review this document', newTab, submit: false, target: 'agents' },
            }),
          );
        }, action === 'open Ask AI in a new tab');
      } else {
        await sendAgentThreadLaunches(page, [
          { sender: action, agentId: fixture.agentId, documentPath },
        ]);
      }

      if (action === 'open Ask AI in a new tab') {
        await expect
          .poll(async () => {
            const currentTabIds = await tabs.evaluateAll((elements) =>
              elements.map((element) => element.getAttribute('data-tab-id')),
            );
            return {
              retained: originalTabIds.every((id) => currentTabIds.includes(id)),
              added: currentTabIds.filter((id) => !originalTabIds.includes(id)).length,
            };
          })
          .toEqual({ retained: true, added: 1 });
        if (originalTabIds.length === 1) await expect(tabs).toHaveCount(2);
      } else if (action === 'reuse the active thread with Ask AI') {
        await expect(
          mount.getByRole('textbox', { name: 'Message Hidden activity fixture' }),
        ).toContainText('Review this document');
        expect(
          await tabs.evaluateAll((elements) =>
            elements.map((element) => element.getAttribute('data-tab-id')).sort(),
          ),
        ).toEqual(originalTabIds);
      } else {
        await expect
          .poll(async () => {
            const currentTabIds = await tabs.evaluateAll((elements) =>
              elements.map((element) => element.getAttribute('data-tab-id')),
            );
            return {
              retained: originalTabIds.every((id) => currentTabIds.includes(id)),
              added: currentTabIds.filter((id) => !originalTabIds.includes(id)).length,
            };
          })
          .toEqual({ retained: true, added: 1 });
        if (originalTabIds.length === 1) await expect(tabs).toHaveCount(2);
      }

      await expect.poll(() => chatWidth(page)).toBeGreaterThan(250);
      await expect(button).toHaveAttribute('aria-pressed', 'true');
      await expect(threadTab).toBeVisible();
      await threadTab.focus();
      await expect(threadTab).toBeFocused();
    } finally {
      await closeCreatedThreads(fixture, createdThreadIds);
    }
  });
}

async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`the test body took more than ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

test('two agent thread launches sent back to back each open a chat, and each sender hears its outcome once', async ({
  page,
  api,
  workerServer,
}) => {
  const setupBudgetMs = 60_000;
  const bodyBudgetMs = 90_000;
  const outcomeWaitMs = 35_000;
  const closeBudgetMs = 160_000;
  test.setTimeout(setupBudgetMs + bodyBudgetMs + outcomeWaitMs + closeBudgetMs);
  const documentPath = `launch-queue-${randomUUID()}`;
  await api.seedDocs([{ name: documentPath, markdown: '# Launch queue fixture\n' }]);
  const fixture = await startHiddenChatAgent(workerServer);
  const createdThreadIds = collectBrowserThreadIds(page, fixture.threadId);
  const outcomes = () =>
    page.evaluate(() => (window as unknown as { launchOutcomes?: string[] }).launchOutcomes);
  let launchesSent = false;
  let bodyEnded = false;
  const body = async (): Promise<void> => {
    fixture.trackBrowserLaunches(page);
    await registerFixtureAgent(page, fixture.agentId);
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    const tabs = page.locator('[data-agents-panel-mount] [role="tab"][data-tab-id]');
    await expect(page.locator(`[role="tab"][data-tab-id="${fixture.threadId}"]`)).toHaveCount(1);

    launchesSent = true;
    await sendAgentThreadLaunches(page, [
      { sender: 'first', agentId: fixture.agentId, documentPath },
      { sender: 'second', agentId: fixture.agentId, documentPath },
    ]);

    await expect.poll(async () => (await outcomes())?.[0]).toBe('first: true');
    await expect.poll(outcomes).toEqual(['first: true', 'second: true']);
    await expect(tabs).toHaveCount(3);
    expect(createdThreadIds.size).toBe(2);
  };
  await withCleanup(
    () =>
      within(
        bodyBudgetMs,
        body().finally(() => {
          bodyEnded = true;
        }),
      ),
    [
      async () => {
        if (bodyEnded && !launchesSent) return;
        try {
          await expect
            .poll(async () => (await outcomes())?.length ?? 0, { timeout: outcomeWaitMs })
            .toBe(2);
        } catch (error) {
          try {
            await page.close();
          } catch (closeError) {
            throw new AggregateError(
              [error, closeError],
              'the launch outcomes did not come, and the page did not close',
              { cause: error },
            );
          }
          throw error;
        }
      },
      () => closeCreatedThreads(fixture, createdThreadIds),
    ],
  );
});
