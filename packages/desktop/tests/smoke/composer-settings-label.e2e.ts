import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Locator, Page } from '@playwright/test';
import { parse, stringify } from 'yaml';
import { CLOUD_VARIANT_BUILD, smokeUserHomeDir } from './_helpers/app-product.ts';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import { openFolderInWindow } from './_helpers/brain-window';
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  desktopLaunchOptions,
  resolveDesktopTarget,
} from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { seedMcpConsentComplete } from './_helpers/mcp-consent';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { personalSettingsPath } from './_helpers/personal-settings.test-helper';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import {
  registerSettingsAgent,
  SETTINGS_AGENT_ID,
  SETTINGS_AGENT_NAME,
  type SettingsAgentSession,
  seedSettingsAgent,
  settingsAgentPromptCount,
  settingsLabelName,
} from './_helpers/settings-agent.test-helper';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const unregisteredSeeds = new Set<{ root: string; home: string }>();

function seed(session: SettingsAgentSession) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-composer-settings-label-')));
  const home = join(root, 'home');
  const brain = join(root, 'settings-label-brain');
  for (const folder of [home, brain]) mkdirSync(folder);
  writeFileSync(join(brain, 'start.md'), '# Settings label\n');
  const agentDefinitionsDir = CLOUD_VARIANT_BUILD
    ? join(smokeUserHomeDir(home), 'agents')
    : join(root, 'agents');
  const agent = seedSettingsAgent(agentDefinitionsDir, join(root, 'outside'), session);
  seedMcpConsentComplete(home);
  return { root, home, brain, agent };
}

type Seeded = ReturnType<typeof seed>;

function promptCount(seeded: Seeded): number {
  return settingsAgentPromptCount(seeded.agent);
}

async function launchWithSettingsAgent(
  session: SettingsAgentSession,
  captureStderrFor: SmokeFixtures['captureStderrFor'],
): Promise<{ readonly page: Page; readonly seeded: Seeded }> {
  const seeded = seed(session);
  unregisteredSeeds.add(seeded);
  const app = await launchDesktopInHome(
    seeded.home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(seeded.home)}`],
      env: {
        OK_TEST_ACP_AGENTS_FILE: seeded.agent.agentsFile,
        ...pickedFoldersEnv(seeded.brain),
      },
      timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
    }),
  );
  captureStderrFor(app, { home: seeded.home, cleanupDirs: [seeded.root] });
  unregisteredSeeds.delete(seeded);
  const page = await waitForWindowByMode(app, 'main');
  await openFolderInWindow(page, seeded.brain, storedDocumentPath('start.md'));
  await registerSettingsAgent(page);
  return { page, seeded };
}

async function chatFromAskAi(page: Page, seeded: Seeded): Promise<void> {
  const before = promptCount(seeded);
  await page.keyboard.press('ControlOrMeta+Shift+L');
  await page.getByTestId('ask-ai-agent-trigger').click();
  await page.getByTestId(`ask-ai-agent-option-thread-custom:${SETTINGS_AGENT_ID}`).click();
  await page.getByRole('textbox', { name: 'Ask AI', exact: true }).fill('Offer your settings');
  await page.getByTestId('ask-ai-send').click();
  await expect.poll(() => promptCount(seeded), { timeout: 120_000 }).toBe(before + 1);
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          Object.keys(localStorage).some(
            (key) =>
              key.includes('acp-agent-offers') &&
              (localStorage.getItem(key) ?? '').includes('thought_level'),
          ),
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden({
    timeout: 30_000,
  });
}

async function openNewTab(
  page: Page,
): Promise<{ readonly card: Locator; readonly label: Locator }> {
  await page.getByRole('main').getByTestId('editor-new-tab-button').click();
  const card = page.getByTestId('create-prompt-card');
  await expect(card).toBeVisible({ timeout: 60_000 });
  return { card, label: card.getByTestId('create-chat-settings') };
}

function settingsMenu(page: Page): Locator {
  return page.getByTestId('create-chat-settings-menu');
}

async function pickInMenu(page: Page, label: Locator, row: RegExp, choice: string) {
  await label.click();
  await settingsMenu(page).getByRole('menuitem', { name: row }).click();
  await page.getByRole('menuitemradio', { name: choice, exact: true }).click();
  await expect(settingsMenu(page)).toBeHidden();
}

async function chatFromNewTab(page: Page, card: Locator, seeded: Seeded): Promise<void> {
  const before = promptCount(seeded);
  await card.getByRole('textbox').fill('Offer your settings again');
  await card.getByTestId('create-with-agent').click();
  await expect.poll(() => promptCount(seeded), { timeout: 120_000 }).toBe(before + 1);
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden({
    timeout: 30_000,
  });
}

test.describe('Composer settings label', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const seeds = [...unregisteredSeeds];
    unregisteredSeeds.clear();
    await stopBackgroundHostsBeforeRemoving(seeds.map((seeded) => seeded.home));
    for (const seeded of seeds) rmSync(seeded.root, { recursive: true, force: true });
  });

  test("the new chat label names the agent's default model, and shows an effort only once one off the default is picked", async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, seeded } = await launchWithSettingsAgent({}, captureStderrFor);
    await chatFromAskAi(page, seeded);

    const { card, label } = await openNewTab(page);
    const effort = card.getByTestId('create-chat-settings-effort');
    await expect(label).toHaveText('Opus', { timeout: 30_000 });
    await expect(effort).toHaveCount(0);
    await expect(label).toHaveAccessibleName(settingsLabelName('Opus'));

    await pickInMenu(page, label, /^Effort\b/, 'High');
    await expect(effort).toHaveText('High', { timeout: 30_000 });
    await expect(label).toHaveAccessibleName(settingsLabelName('Opus, High'));

    await pickInMenu(page, label, /^Effort\b/, `Default (${SETTINGS_AGENT_NAME})`);
    await expect(effort).toHaveCount(0, { timeout: 30_000 });
    await expect(label).toHaveAccessibleName(settingsLabelName('Opus'));
  });

  test("with nothing saved, the label shows the latest chat's values, and Default or Reset forget them until a chat started afterwards reports", async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, seeded } = await launchWithSettingsAgent(
      { values: { model: 'haiku', effort: 'high' } },
      captureStderrFor,
    );
    await chatFromAskAi(page, seeded);

    const { card, label } = await openNewTab(page);
    await expect(label).toHaveAccessibleName(settingsLabelName('Haiku, High'), { timeout: 30_000 });
    await label.click();
    await expect(settingsMenu(page).getByTestId('agent-thread-config-model')).toContainText(
      'Haiku',
    );
    await expect(settingsMenu(page).getByTestId('agent-thread-config-effort')).toContainText(
      'High',
    );
    await expect(settingsMenu(page).getByTestId('agent-thread-new-chats-reset')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(settingsMenu(page)).toBeHidden();

    await pickInMenu(page, label, /^Effort\b/, 'Default');
    await expect(label).toHaveAccessibleName(settingsLabelName('Haiku'), { timeout: 30_000 });

    await test.step('the chat that started before Default runs again and keeps it forgotten', async () => {
      const before = promptCount(seeded);
      const composer = page.getByTestId('agent-thread-composer');
      await composer.click();
      await page.keyboard.type('Offer them again');
      await composer.press('Enter');
      await expect.poll(() => promptCount(seeded), { timeout: 60_000 }).toBe(before + 1);
      await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden({
        timeout: 30_000,
      });
      await expect(label).toHaveAccessibleName(settingsLabelName('Haiku'));
    });

    await pickInMenu(page, label, /^Effort\b/, 'High');
    await expect(label).toHaveAccessibleName(settingsLabelName('Haiku, High'), { timeout: 30_000 });
    await label.click();
    await settingsMenu(page)
      .getByRole('menuitem', { name: `Reset to ${SETTINGS_AGENT_NAME}'s defaults` })
      .click();
    await expect(label).toHaveAccessibleName(settingsLabelName('Opus'), { timeout: 30_000 });

    await test.step('a chat started after Reset shows its values again', async () => {
      await chatFromNewTab(page, card, seeded);
      await expect(label).toHaveAccessibleName(settingsLabelName('Haiku, High'), {
        timeout: 30_000,
      });
    });
  });

  test("a pick that fails to save leaves the latest chat's values on the label", async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, seeded } = await launchWithSettingsAgent(
      { values: { model: 'haiku', effort: 'high' } },
      captureStderrFor,
    );
    await chatFromAskAi(page, seeded);
    const { label } = await openNewTab(page);
    await expect(label).toHaveAccessibleName(settingsLabelName('Haiku, High'), { timeout: 30_000 });

    let refused = 0;
    await page.route('**/v1/local/me/settings', async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      refused += 1;
      return route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ defined: false, code: 'FORBIDDEN', message: 'Refused' }),
      });
    });
    await pickInMenu(page, label, /^Effort\b/, 'Medium');
    await expect.poll(() => refused, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect(label).toHaveAccessibleName(settingsLabelName('Haiku, High'), { timeout: 30_000 });
  });

  test('a choice removed from the settings file stops showing the value a chat started with', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, seeded } = await launchWithSettingsAgent({}, captureStderrFor);
    await chatFromAskAi(page, seeded);
    const { card, label } = await openNewTab(page);
    await expect(label).toHaveAccessibleName(settingsLabelName('Opus'), { timeout: 30_000 });

    await pickInMenu(page, label, /^Effort\b/, 'High');
    await expect(label).toHaveAccessibleName(settingsLabelName('Opus, High'), { timeout: 30_000 });
    const settingsFile = personalSettingsPath(seeded.home);
    await expect
      .poll(() => (existsSync(settingsFile) ? readFileSync(settingsFile, 'utf8') : ''), {
        timeout: 30_000,
      })
      .toContain('newChats');
    await chatFromNewTab(page, card, seeded);

    const settings = parse(readFileSync(settingsFile, 'utf8')) as {
      agents?: Record<string, unknown>;
    };
    delete settings.agents?.newChats;
    writeFileSync(settingsFile, stringify(settings));
    await expect(label).toHaveAccessibleName(settingsLabelName('Opus'), { timeout: 30_000 });
  });

  test("the agent mode row shows the latest chat's session mode, saves a pick and clears it with Default", async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { page, seeded } = await launchWithSettingsAgent(
      {
        modes: {
          currentModeId: 'plan',
          availableModes: [
            { id: 'default', name: 'Manual' },
            { id: 'plan', name: 'Plan' },
            { id: 'yolo', name: 'Yolo' },
          ],
        },
      },
      captureStderrFor,
    );
    await chatFromAskAi(page, seeded);
    const { label } = await openNewTab(page);
    await expect(label).toHaveAccessibleName(settingsLabelName('Opus'), { timeout: 30_000 });

    const modeRow = settingsMenu(page).getByTestId('agent-thread-config-legacy-mode');
    await label.click();
    await expect(modeRow).toContainText('Plan', { timeout: 30_000 });
    await modeRow.click();
    await expect(page.getByRole('menuitemradio', { name: 'Manual', exact: true })).toBeVisible();
    await expect(page.getByRole('menuitemradio', { name: 'Default', exact: true })).toHaveCount(1);
    await page.getByRole('menuitemradio', { name: 'Manual', exact: true }).click();
    await expect(settingsMenu(page)).toBeHidden();

    await label.click();
    await expect(modeRow).toContainText('Manual', { timeout: 30_000 });
    await expect(
      settingsMenu(page).getByRole('menuitem', {
        name: `Reset to ${SETTINGS_AGENT_NAME}'s defaults`,
      }),
    ).toBeVisible();
    await modeRow.click();
    await page.getByRole('menuitemradio', { name: 'Default', exact: true }).click();
    await expect(settingsMenu(page)).toBeHidden();

    await label.click();
    await expect(modeRow).toContainText('Default', { timeout: 30_000 });
    await expect(settingsMenu(page).getByTestId('agent-thread-new-chats-reset')).toHaveCount(0);
  });
});
