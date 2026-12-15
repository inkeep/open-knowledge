import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Page } from '@playwright/test';
import { CLOUD_VARIANT_BUILD, smokeUserHomeDir } from './_helpers/app-product.ts';
import { stopBackgroundHostsBeforeRemoving } from './_helpers/background-host-cleanup';
import {
  localBrainShownAt,
  openFolderInWindow,
  waitForLocalBrainRoute,
} from './_helpers/brain-window';
import {
  attachmentReceipts,
  firstPromptAndItsSession,
  keepAttachmentAgentAfterReturn,
  putAgentsBack,
  registerAttachmentAgent,
  seedAttachmentAgent,
  sessionAttachmentDirectory,
  stagedCopyOf,
  type WithdrawnAgents,
  withdrawAgents,
} from './_helpers/chat-attachments.test-helper';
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
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const BRAIN_NAME = 'home-ask-brain';
const ATTACHMENT_READER_START_MS = 10_000;
const ATTACHMENT_STAGED_MS = ATTACHMENT_READER_START_MS + 10_000;
const unregisteredSeeds = new Set<{ root: string; home: string }>();

function stagedCopiesNamed(uploads: string, name: string): string[] {
  return readdirSync(uploads, { recursive: true, encoding: 'utf8' }).filter(
    (path) => basename(path) === name && /^[0-9a-f]{64}$/.test(basename(dirname(path))),
  );
}

function seed() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-home-composer-attach-')));
  const home = join(root, 'home');
  const brain = join(root, BRAIN_NAME);
  const outside = join(root, 'outside');
  mkdirSync(home);
  mkdirSync(brain);
  mkdirSync(outside);
  writeFileSync(join(brain, 'start.md'), '# Home ask\n');
  const agentDefinitionsDir = CLOUD_VARIANT_BUILD
    ? join(smokeUserHomeDir(home), 'agents')
    : join(root, 'agents');
  const receiptPath = seedAttachmentAgent(agentDefinitionsDir, outside);
  const notes = join(outside, 'home-notes.txt');
  writeFileSync(notes, 'Notes picked on Home\n');
  const plan = join(outside, 'home-plan.txt');
  writeFileSync(plan, 'Plan picked on Home\n');
  seedMcpConsentComplete(home);
  return {
    root,
    home,
    brain,
    notes,
    plan,
    receiptPath,
    agentsFile: join(agentDefinitionsDir, 'acp-agents.json'),
  };
}

type Seeded = ReturnType<typeof seed>;

async function launchWithBrain(captureStderrFor: SmokeFixtures['captureStderrFor']) {
  const seeded = seed();
  unregisteredSeeds.add(seeded);
  const app = await launchDesktopInHome(
    seeded.home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(seeded.home)}`],
      env: { OK_TEST_ACP_AGENTS_FILE: seeded.agentsFile, ...pickedFoldersEnv(seeded.brain) },
      timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
    }),
  );
  captureStderrFor(app, { home: seeded.home, cleanupDirs: [seeded.root] });
  unregisteredSeeds.delete(seeded);
  const page = await waitForWindowByMode(app, 'main');
  const { brainId } = await openFolderInWindow(page, seeded.brain, storedDocumentPath('start.md'));
  return { seeded, page, brainId, app };
}

async function chooseTheBrainOnHome(page: Page) {
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  const composer = page.getByTestId('home-composer');
  await expect(composer).toBeVisible({ timeout: 60_000 });
  await registerAttachmentAgent(page);
  await composer.getByTestId('home-brain-picker').click();
  await page.getByRole('menuitemradio', { name: BRAIN_NAME, exact: true }).click();
  await expect(composer.getByTestId('home-brain-picker')).toHaveAccessibleName(
    `Brain: ${BRAIN_NAME}`,
  );
  return composer.getByRole('textbox');
}

const removeFile = (path: string) => `Remove ${basename(path)}`;

async function attachOnHome(page: Page, files: readonly string[]): Promise<void> {
  const composer = page.getByTestId('home-composer');
  await page.evaluate(() => {
    const pendingFileInputs = new Set<HTMLInputElement>();
    const click = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function (this: HTMLInputElement) {
      if (this.type === 'file') pendingFileInputs.add(this);
      click.call(this);
    };
  });
  try {
    const chooser = page.waitForEvent('filechooser');
    await composer.getByTestId('create-add-to-prompt').press('Enter');
    await page.getByRole('menuitem', { name: 'Attach files', exact: true }).click();
    const picker = await chooser;
    await picker.setFiles([...files]).finally(() => picker.element().dispose());
  } finally {
    await page.evaluate(() => Reflect.deleteProperty(HTMLInputElement.prototype, 'click'));
  }
  for (const file of files)
    await expect(composer.getByRole('button', { name: removeFile(file) })).toBeVisible({
      timeout: ATTACHMENT_STAGED_MS,
    });
}

async function sendWhileTheAgentIsGone(
  page: Page,
  seeded: Seeded,
  brainId: string,
): Promise<WithdrawnAgents> {
  const withdrawn = withdrawAgents(page, seeded.agentsFile);
  await page.getByTestId('home-composer').getByRole('textbox').press('Enter');
  expect(await waitForLocalBrainRoute(page)).toBe(brainId);
  await expect(page.getByTestId('create-prompt-card').getByRole('alert')).toBeVisible({
    timeout: 60_000,
  });
  await putAgentsBack(page, withdrawn);
  return withdrawn;
}

const onHome = (pathname: string) => pathname === '/this-device/';
const inTheBrain = (brainId: string) => (pathname: string) => pathname.includes(brainId);

async function waitForTheAgentPrompt(seeded: Seeded) {
  await expect
    .poll(
      () => attachmentReceipts(seeded.receiptPath).some((row) => row.method === 'session/prompt'),
      { timeout: 120_000 },
    )
    .toBe(true);
  return firstPromptAndItsSession(seeded.receiptPath);
}

async function chooseOnHome(page: Page, name: string): Promise<void> {
  const picker = page.getByTestId('home-composer').getByTestId('home-brain-picker');
  await picker.press('Enter');
  await page.getByRole('menuitemradio', { name, exact: true }).press('Enter');
}

async function backToHome(page: Page, withdrawn: WithdrawnAgents) {
  const emptyListReapplied = withdrawn.lastListReadWasEmpty(onHome);
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  const composer = page.getByTestId('home-composer');
  await expect(composer).toBeVisible({ timeout: 60_000 });
  await keepAttachmentAgentAfterReturn(page, emptyListReapplied);
  return composer;
}

async function visitTheBrainAndComeHome(page: Page, brainId: string, withdrawn: WithdrawnAgents) {
  const emptyListReapplied =
    withdrawn.lastListReadWasEmpty(inTheBrain(brainId)) || withdrawn.lastListReadWasEmpty(onHome);
  await page.goBack();
  expect(await waitForLocalBrainRoute(page)).toBe(brainId);
  await page.getByRole('link', { name: 'Home', exact: true }).click();
  const composer = page.getByTestId('home-composer');
  await expect(composer).toBeVisible({ timeout: 60_000 });
  await keepAttachmentAgentAfterReturn(page, emptyListReapplied);
  return composer;
}

test.describe('Attachments picked on Home', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);
  test.afterEach(async () => {
    const seeds = [...unregisteredSeeds];
    unregisteredSeeds.clear();
    await stopBackgroundHostsBeforeRemoving(seeds.map((seeded) => seeded.home));
    for (const seeded of seeds) rmSync(seeded.root, { recursive: true, force: true });
  });

  test('a file attached on Home with a brain chosen reaches the chat that brain starts, and Home keeps no copy of it', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { seeded, page, brainId } = await launchWithBrain(captureStderrFor);
    const ask = await chooseTheBrainOnHome(page);
    await attachOnHome(page, [seeded.notes]);

    await ask.fill('Summarize the attached notes');
    await ask.press('Enter');
    expect(await waitForLocalBrainRoute(page)).toBe(brainId);

    await expect(page.getByTestId('agent-thread-transcript').first()).toContainText(
      'attachment-received',
      { timeout: 120_000 },
    );
    const prompt = attachmentReceipts(seeded.receiptPath).find(
      (row) => row.method === 'session/prompt',
    )?.params.prompt;
    const sessionDirectory = sessionAttachmentDirectory(seeded.receiptPath);
    stagedCopyOf(sessionDirectory, prompt, seeded.notes);
    await expect
      .poll(() => stagedCopiesNamed(dirname(sessionDirectory), basename(seeded.notes)))
      .toHaveLength(1);
  });

  test('an ask the brain could not send comes back to Home with its files each time Home opens, and goes with the files left in the box', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { seeded, page, brainId } = await launchWithBrain(captureStderrFor);
    const ask = await chooseTheBrainOnHome(page);
    await attachOnHome(page, [seeded.notes, seeded.plan]);
    await ask.fill('Compare the notes and the plan');
    const withdrawn = await sendWhileTheAgentIsGone(page, seeded, brainId);

    let composer = await backToHome(page, withdrawn);
    await expect(composer.getByRole('textbox')).toHaveText('Compare the notes and the plan');
    await expect(composer.getByRole('button', { name: removeFile(seeded.notes) })).toBeVisible({
      timeout: ATTACHMENT_STAGED_MS,
    });
    await expect(composer.getByRole('button', { name: removeFile(seeded.plan) })).toBeVisible({
      timeout: ATTACHMENT_STAGED_MS,
    });

    composer = await visitTheBrainAndComeHome(page, brainId, withdrawn);
    await expect(composer.getByRole('textbox')).toHaveText('Compare the notes and the plan');
    await expect(composer.getByRole('button', { name: removeFile(seeded.notes) })).toBeVisible({
      timeout: ATTACHMENT_STAGED_MS,
    });
    await expect(composer.getByRole('button', { name: removeFile(seeded.plan) })).toBeVisible({
      timeout: ATTACHMENT_STAGED_MS,
    });

    await composer.getByRole('button', { name: removeFile(seeded.plan) }).press('Enter');
    await expect(composer.getByRole('button', { name: /^Remove / })).toHaveCount(1);
    await composer.getByRole('textbox').press('End');
    await composer.getByRole('textbox').pressSequentially(' today');
    composer = await visitTheBrainAndComeHome(page, brainId, withdrawn);
    await expect(composer.getByRole('textbox')).toHaveText('Compare the notes and the plan today');
    await expect(composer.getByRole('button', { name: /^Remove / })).toHaveCount(0);
    await attachOnHome(page, [seeded.notes]);
    await composer.getByRole('textbox').press('Enter');
    expect(await waitForLocalBrainRoute(page)).toBe(brainId);
    const { prompt, directory } = await waitForTheAgentPrompt(seeded);
    stagedCopyOf(directory, prompt, seeded.notes);
    expect(JSON.stringify(prompt)).not.toContain(basename(seeded.plan));
  });

  test('emptying an ask the brain could not send lets it go with its files, and an ask whose files a reload dropped asks for them again', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { seeded, page, brainId } = await launchWithBrain(captureStderrFor);
    const ask = await chooseTheBrainOnHome(page);
    await attachOnHome(page, [seeded.notes]);
    await ask.fill('Summarize the notes');
    const withdrawn = await sendWhileTheAgentIsGone(page, seeded, brainId);

    let composer = await backToHome(page, withdrawn);
    const notesChip = composer.getByRole('button', { name: removeFile(seeded.notes) });
    await expect(notesChip).toBeVisible({ timeout: ATTACHMENT_STAGED_MS });
    await composer.getByRole('textbox').fill('');
    await expect(composer.getByRole('button', { name: /^Remove / })).toHaveCount(0);
    await chooseOnHome(page, 'None');
    await expect(composer.getByTestId('home-brain-picker')).not.toHaveAccessibleName(
      `Brain: ${BRAIN_NAME}`,
    );
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await expect(composer.getByRole('textbox')).toHaveText('');
    await chooseOnHome(page, BRAIN_NAME);
    await expect(composer.getByTestId('home-brain-picker')).toHaveAccessibleName(
      `Brain: ${BRAIN_NAME}`,
    );
    await expect(composer.getByRole('textbox')).toHaveText('');
    composer = await visitTheBrainAndComeHome(page, brainId, withdrawn);
    await expect(composer.getByRole('textbox')).toHaveText('');
    await expect(composer.getByRole('button', { name: /^Remove / })).toHaveCount(0);

    await chooseOnHome(page, BRAIN_NAME);
    await expect(composer.getByTestId('home-brain-picker')).toHaveAccessibleName(
      `Brain: ${BRAIN_NAME}`,
    );
    await attachOnHome(page, [seeded.notes]);
    await composer.getByRole('textbox').fill('Summarize the notes again');
    const withdrawnAgain = await sendWhileTheAgentIsGone(page, seeded, brainId);
    composer = await backToHome(page, withdrawnAgain);
    await page.reload();
    await expect(composer).toBeVisible({ timeout: 60_000 });
    await expect(composer.getByTestId('home-brain-picker')).toHaveAccessibleName(
      `Brain: ${BRAIN_NAME}`,
    );
    await expect(composer.getByRole('textbox')).toHaveText('Summarize the notes again');
    await expect(composer.getByRole('button', { name: /^Remove / })).toHaveCount(0);
    await attachOnHome(page, [seeded.plan]);
    await composer.getByRole('textbox').press('Enter');
    expect(await waitForLocalBrainRoute(page)).toBe(brainId);
    await expect(page.getByTestId('create-prompt-card').getByRole('alert')).toContainText(
      "the files you picked on Home didn't come through",
      { timeout: 60_000 },
    );

    composer = await backToHome(page, withdrawnAgain);
    await expect(composer.getByRole('textbox')).toHaveText('Summarize the notes again');
    await expect(composer.getByRole('button', { name: removeFile(seeded.plan) })).toBeVisible({
      timeout: ATTACHMENT_STAGED_MS,
    });
    await attachOnHome(page, [seeded.notes]);
    await composer.getByRole('textbox').press('Enter');
    expect(await waitForLocalBrainRoute(page)).toBe(brainId);
    const prompt = JSON.stringify((await waitForTheAgentPrompt(seeded)).prompt);
    expect(prompt).toContain(basename(seeded.notes));
    expect(prompt).toContain(basename(seeded.plan));
  });

  test('an edited ask the brain could not send asks for its files again once it left Home', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { seeded, page, brainId } = await launchWithBrain(captureStderrFor);
    const ask = await chooseTheBrainOnHome(page);
    await attachOnHome(page, [seeded.notes]);
    await ask.fill('Summarize the notes');
    const withdrawn = await sendWhileTheAgentIsGone(page, seeded, brainId);

    let composer = await backToHome(page, withdrawn);
    await expect(composer.getByRole('button', { name: removeFile(seeded.notes) })).toBeVisible({
      timeout: ATTACHMENT_STAGED_MS,
    });
    await composer.getByRole('textbox').press('End');
    await composer.getByRole('textbox').pressSequentially(' in three bullets');
    composer = await visitTheBrainAndComeHome(page, brainId, withdrawn);
    await expect(composer.getByRole('textbox')).toHaveText('Summarize the notes in three bullets');
    await expect(composer.getByRole('button', { name: /^Remove / })).toHaveCount(0);

    await composer.getByRole('textbox').press('Enter');
    expect(await waitForLocalBrainRoute(page)).toBe(brainId);
    await expect(page.getByTestId('create-prompt-card').getByRole('alert')).toContainText(
      "the files you picked on Home didn't come through",
      { timeout: 60_000 },
    );
  });

  test('files on Home are refused for an outside app before the brain opens', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const { seeded, page, app } = await launchWithBrain(captureStderrFor);
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('ok:shell:detect-protocol');
      ipcMain.handle('ok:shell:detect-protocol', (_event, scheme) =>
        scheme === 'cursor' ? { installed: true, displayName: 'Cursor' } : { installed: false },
      );
    });
    await page.reload();
    const ask = await chooseTheBrainOnHome(page);
    await attachOnHome(page, [seeded.notes]);
    await ask.fill('Open the notes in Cursor');
    await page.getByTestId('create-with-agent-menu').click();
    await page.getByTestId('create-agent-option-cursor').click();
    await page.getByRole('button', { name: 'Open Cursor Desktop' }).click();

    await expect(
      page.getByText(
        "This agent doesn't accept attachments — remove them or choose an in-app agent.",
      ),
    ).toBeVisible({ timeout: 30_000 });
    expect(localBrainShownAt(page.url())).toBeUndefined();
    await expect(
      page.getByTestId('home-composer').getByRole('button', { name: removeFile(seeded.notes) }),
    ).toBeVisible();
  });
});
