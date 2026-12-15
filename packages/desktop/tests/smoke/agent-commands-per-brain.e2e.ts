import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import type { Page } from '@playwright/test';
import { CLOUD_VARIANT_BUILD, smokeUserHomeDir } from './_helpers/app-product.ts';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import {
  localBrainShownAt,
  type OpenedBrain,
  openBrainOfFolder,
  openFolderInWindow,
} from './_helpers/brain-window';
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
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const AGENT_ID = 'command-echo';
const AGENT_NAME = 'Command Echo';
const REPLY = 'commands-announced';
const unregisteredSeeds = new Set<{ root: string; home: string }>();

interface CommandAgent {
  readonly agentsFile: string;
  readonly prompted: string;
  readonly go: string;
  readonly announced: string;
}

function seedCommandAgent(agentDefinitionsDir: string, scriptDir: string): CommandAgent {
  mkdirSync(agentDefinitionsDir, { recursive: true });
  writeFileSync(join(agentDefinitionsDir, LOCAL_HOST_SANDBOX_MARKER), '');
  mkdirSync(scriptDir, { recursive: true });
  const script = join(scriptDir, 'command-echo.mjs');
  const prompted = join(scriptDir, 'prompted');
  const go = join(scriptDir, 'go');
  const announced = join(scriptDir, 'announced');
  writeFileSync(
    script,
    `import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const write = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const untilGo = () => new Promise((resolve) => {
  const check = setInterval(() => {
    if (!existsSync(${JSON.stringify(go)})) return;
    clearInterval(check);
    resolve();
  }, 100);
});
let sessionId = 'command-session';
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  const reply = (result) => write({ jsonrpc: '2.0', id: message.id, result });
  const update = (body) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: body } });
  if (message.method === 'initialize') {
    reply({ protocolVersion: 1, agentCapabilities: { promptCapabilities: {} } });
  } else if (message.method === 'session/new') {
    reply({ sessionId });
  } else if (message.method === 'session/prompt') {
    writeFileSync(${JSON.stringify(prompted)}, '');
    await untilGo();
    update({
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'review', description: 'Review the current page' }]
    });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ${JSON.stringify(REPLY)} } });
    writeFileSync(${JSON.stringify(announced)}, '');
    reply({ stopReason: 'end_turn' });
  } else if (message.id !== undefined) reply({});
}
`,
  );
  const agentsFile = join(agentDefinitionsDir, 'acp-agents.json');
  writeFileSync(
    agentsFile,
    JSON.stringify([{ id: AGENT_ID, name: AGENT_NAME, command: process.execPath, args: [script] }]),
  );
  return { agentsFile, prompted, go, announced };
}

function seed() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-agent-commands-')));
  const home = join(root, 'home');
  const brainA = join(root, 'commands-brain-a');
  const brainB = join(root, 'commands-brain-b');
  for (const folder of [home, brainA, brainB]) mkdirSync(folder);
  writeFileSync(join(brainA, 'start.md'), '# Brain A\n');
  writeFileSync(join(brainB, 'start.md'), '# Brain B\n');
  const agentDefinitionsDir = CLOUD_VARIANT_BUILD
    ? join(smokeUserHomeDir(home), 'agents')
    : join(root, 'agents');
  const agent = seedCommandAgent(agentDefinitionsDir, join(root, 'outside'));
  seedMcpConsentComplete(home);
  return { root, home, brainA, brainB, agent };
}

async function registerCommandAgent(page: Page): Promise<void> {
  await page.evaluate(
    (agent) => {
      const key = 'ok-acp-registered-agents-v1';
      localStorage.setItem(
        key,
        JSON.stringify({ agents: [agent], defaultKey: `${agent.source}:${agent.id}` }),
      );
      window.dispatchEvent(new StorageEvent('storage', { key }));
    },
    { source: 'custom', id: AGENT_ID, name: AGENT_NAME },
  );
}

async function showBrainInApp(page: Page, name: string, brain: OpenedBrain): Promise<void> {
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  await page.getByRole('treeitem', { name: new RegExp(`^${name}\\b`) }).click();
  await expect.poll(() => localBrainShownAt(page.url())).toBe(brain.brainId);
}

async function openNewTabMenu(page: Page, name: string): Promise<void> {
  await page.getByRole('main').getByTestId('editor-new-tab-button').click();
  const card = page.getByTestId('create-prompt-card');
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(
    page.getByRole('heading', { name: `What would you like to build in ${name}?`, exact: true }),
  ).toBeVisible();
  await card.getByTestId('create-add-to-prompt').click();
  await expect(page.getByRole('menuitem', { name: 'Mention a page', exact: true })).toBeVisible();
}

test.describe('Agent commands per brain', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const seeds = [...unregisteredSeeds];
    unregisteredSeeds.clear();
    await stopBackgroundHostsBeforeRemoving(seeds.map((seeded) => seeded.home));
    for (const seeded of seeds) rmSync(seeded.root, { recursive: true, force: true });
  });

  test('commands an agent announces in one brain while another brain is shown are offered only in the brain of its chat', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const seeded = seed();
    unregisteredSeeds.add(seeded);
    const app = await launchDesktopInHome(
      seeded.home,
      desktopLaunchOptions({
        target: TARGET,
        args: [`--user-data-dir=${userDataDirFor(seeded.home)}`],
        env: {
          OK_TEST_ACP_AGENTS_FILE: seeded.agent.agentsFile,
          ...pickedFoldersEnv(seeded.brainB, seeded.brainA),
        },
        timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
      }),
    );
    captureStderrFor(app, { home: seeded.home, cleanupDirs: [seeded.root] });
    unregisteredSeeds.delete(seeded);
    const page = await waitForWindowByMode(app, 'main');
    const brainB = await openBrainOfFolder(page, seeded.brainB);
    const brainA = await openFolderInWindow(page, seeded.brainA, storedDocumentPath('start.md'));
    await registerCommandAgent(page);
    await page.evaluate(() => Reflect.set(window, 'commandsSpecWindow', true));

    await page.keyboard.press('ControlOrMeta+Shift+L');
    await page.getByTestId('ask-ai-agent-trigger').click();
    await page.getByTestId(`ask-ai-agent-option-thread-custom:${AGENT_ID}`).click();
    await page.getByRole('textbox', { name: 'Ask AI', exact: true }).fill('Announce your commands');
    await page.getByTestId('ask-ai-send').click();
    await expect.poll(() => existsSync(seeded.agent.prompted), { timeout: 120_000 }).toBe(true);

    await showBrainInApp(page, 'commands-brain-b', brainB);
    writeFileSync(seeded.agent.go, '');
    await expect.poll(() => existsSync(seeded.agent.announced), { timeout: 30_000 }).toBe(true);
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            Object.keys(localStorage).some(
              (key) =>
                key.includes('acp-agent-commands') &&
                (localStorage.getItem(key) ?? '').includes('review'),
            ),
          ),
        { timeout: 30_000 },
      )
      .toBe(true);

    await showBrainInApp(page, 'commands-brain-a', brainA);
    await openNewTabMenu(page, 'commands-brain-a');
    await expect(page.getByRole('menuitem', { name: 'Commands', exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await page.keyboard.press('Escape');

    await showBrainInApp(page, 'commands-brain-b', brainB);
    await openNewTabMenu(page, 'commands-brain-b');
    await expect(page.getByRole('menuitem', { name: 'Commands', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => Reflect.get(window, 'commandsSpecWindow'))).toBe(true);
  });
});
