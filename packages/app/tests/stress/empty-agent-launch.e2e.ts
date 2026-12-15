import type { Locator, Page } from '@playwright/test';
import {
  acpCatalogBody,
  expect,
  setHeaderPane,
  settleFrames,
  stubAgentCatalog,
  test,
} from './_helpers';

test.use({
  workerServerEnv: {
    OK_TEST_PRODUCTION_SHELL: '1',
    OPENKNOWLEDGE_RECLAIM_DISABLE: '1',
  },
});

test.beforeEach(async ({ api, page }) => {
  const note = 'agent-launch';
  await api.seedDocs([{ name: note, markdown: '# Agent launch' }]);
  await stubAgentCatalog(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/${note}.md`);
  await expect(page.getByRole('heading', { name: 'Agent launch', exact: true })).toBeVisible();
  await setHeaderPane(page, 'agents', true);
  await expect(page.getByTestId('sessions-dock-no-agents')).toBeVisible();
});

async function expectLaunchUnavailable(surface: Locator) {
  const primary = surface.getByTestId('terminal-new-chat');
  const chooser = surface.getByTestId('terminal-new-chat-menu');
  await expect(primary.or(chooser)).toHaveCount(0);
}

async function openHistoryCover(page: Page) {
  await page.getByRole('button', { name: 'Chat history', exact: true }).click();
  const history = page.getByRole('complementary', { name: 'Chat history' });
  await expect(history.getByRole('button', { name: 'Back', disabled: false })).toBeVisible();
  await expect(history.getByText('No chats yet.', { exact: true })).toBeVisible();
  return history;
}

async function recordNextWindowEvent(page: Page, eventName: string, attribute: string) {
  await page.evaluate(
    ({ eventName, attribute }) => {
      window.addEventListener(
        eventName,
        (event) => {
          document.documentElement.setAttribute(
            attribute,
            event.defaultPrevented ? 'claimed' : 'dispatched',
          );
        },
        { once: true },
      );
    },
    { eventName, attribute },
  );
}

async function expectHistoryStillOpen(page: Page, history: Locator) {
  await settleFrames(page);
  await expect(history.getByRole('button', { name: 'Back', disabled: false })).toBeVisible();
  await expect(history.getByText('No chats yet.', { exact: true })).toBeVisible();
}

test('Agents toolbar offers no launch or chooser without a destination', async ({ page }) => {
  const surface = page.getByTestId('agent-panel-session-surface');
  await expect(
    surface.getByRole('button', { name: 'Chat history', disabled: false }),
  ).toBeVisible();
  await expectLaunchUnavailable(surface);
});

test('Chat history cover offers no launch or chooser without a destination', async ({ page }) => {
  await expectLaunchUnavailable(await openHistoryCover(page));
});

test('New session shortcut leaves Chat history open without a destination', async ({ page }) => {
  const history = await openHistoryCover(page);
  await recordNextWindowEvent(
    page,
    'openknowledge:new-preferred-session',
    'data-preferred-session-event',
  );

  await page.keyboard.press('ControlOrMeta+Shift+KeyJ');

  await expect(page.locator('html')).toHaveAttribute('data-preferred-session-event', 'claimed');
  await expectHistoryStillOpen(page, history);
});

test('New session shortcut with a text selection leaves Chat history open without a destination', async ({
  page,
}) => {
  const history = await openHistoryCover(page);
  await page.locator('.ProseMirror:not(.composer-prosemirror) h1').selectText();
  await expect(page.getByTestId('editor-footer-selected-label')).toBeVisible();
  await expect(history.getByRole('button', { name: 'Back', disabled: false })).toBeVisible();
  await recordNextWindowEvent(
    page,
    'openknowledge:active-terminal-input',
    'data-selection-handoff-event',
  );

  await page.keyboard.press('ControlOrMeta+Shift+KeyJ');

  await expect(page.locator('html')).toHaveAttribute('data-selection-handoff-event', 'dispatched');
  await expectHistoryStillOpen(page, history);
});

for (const availability of ['unknown', 'not_found'] as const) {
  test(`Agents explains how to set up a supported agent when availability is ${availability}`, async ({
    page,
  }) => {
    await page.route('**/v1/local/agents/catalog', (route) =>
      route.fulfill({
        json: acpCatalogBody([
          { id: 'claude-acp', harness: { cli: 'claude', availability, credentials: 'unknown' } },
        ]),
      }),
    );
    await page.reload();
    await setHeaderPane(page, 'agents', true);
    const emptyPanel = page.getByTestId('sessions-dock-no-agents');
    await expect(emptyPanel).toContainText('installed and on the PATH used by OpenKnowledge');
  });
}
