import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { documentLinkHash } from '@inkeep/openknowledge-core/doc-route';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { PUBLIC_API_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/public-api';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { CLOUD_VARIANT_BUILD, smokeUserHomeDir } from './_helpers/app-product.ts';
import { openFolderInWindow, waitForLocalBrainRoute } from './_helpers/brain-window';
import {
  ATTACHMENT_AGENT_ID,
  attachmentReceipts,
  dropPathFile,
  pasteNativeFile,
  pasteScreenshot,
  preservingClipboard,
  registerAttachmentAgent,
  SCREENSHOT_BYTES,
  seedAttachmentAgent,
  sessionAttachmentDirectory,
  stagedCopyOf,
} from './_helpers/chat-attachments.test-helper';
import { captureAppProcess, closeAppBounded } from './_helpers/electron-cleanup';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { seedMcpConsentComplete } from './_helpers/mcp-consent';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
function seed() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-chat-attachments-')));
  const home = join(root, 'home');
  const brain = join(root, 'project');
  const fixtures = join(root, 'outside');
  mkdirSync(home);
  mkdirSync(brain);
  mkdirSync(fixtures);
  writeFileSync(join(brain, 'start.md'), '# Attachment smoke\n');
  const agentDefinitionsDir = CLOUD_VARIANT_BUILD
    ? join(smokeUserHomeDir(home), 'agents')
    : join(root, 'agents');
  const receiptPath = seedAttachmentAgent(agentDefinitionsDir, fixtures);
  const pdf = join(fixtures, 'outside-report.pdf');
  const png = join(fixtures, 'outside-image.png');
  const txt = join(fixtures, 'outside-notes.txt');
  writeFileSync(pdf, '%PDF-1.4\nattachment smoke\n%%EOF\n');
  writeFileSync(png, SCREENSHOT_BYTES);
  writeFileSync(txt, 'Outside text attachment\n');
  seedMcpConsentComplete(home);
  const agentsFile = join(agentDefinitionsDir, 'acp-agents.json');
  return { root, home, project: brain, receiptPath, agentsFile, pdf, png, txt };
}

type Seed = ReturnType<typeof seed>;

async function launchApp(seed: Seed, capture: SmokeFixtures['captureStderrFor']) {
  const app = await launchDesktopInHome(
    seed.home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(seed.home)}`],
      env: { OK_TEST_ACP_AGENTS_FILE: seed.agentsFile, ...pickedFoldersEnv(seed.project) },
    }),
  );
  capture(app, { home: seed.home, cleanupDirs: [seed.root] });
  return { app, page: await waitForWindowByMode(app, 'main') };
}

async function expectDesktopAgentHost(page: Page) {
  const answer = await page.evaluate(() => window.okDesktop?.agents?.endpoint());
  expect(answer?.endpoint).toMatchObject({
    threadUrl: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\/collab\/thread\?/),
    apiBase: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+/),
  });
  const catalog = await page.evaluate(() => window.okDesktop?.agents?.catalog());
  expect(catalog?.agents).toContainEqual(
    expect.objectContaining({ id: ATTACHMENT_AGENT_ID, source: 'custom' }),
  );
}

async function launch(seed: Seed, capture: SmokeFixtures['captureStderrFor']) {
  const { app, page } = await launchApp(seed, capture);
  const { brainId } = await openFolderInWindow(page, seed.project, storedDocumentPath('start.md'));
  await expectDesktopAgentHost(page);
  return { app, page, brainId };
}

async function relaunch(
  seed: Seed,
  capture: SmokeFixtures['captureStderrFor'],
  brainId: DeviceBrainId,
) {
  const { app, page } = await launchApp(seed, capture);
  expect(await waitForLocalBrainRoute(page)).toBe(brainId);
  return { app, page };
}

async function startChat(page: Page) {
  await registerAttachmentAgent(page);
  await page.keyboard.press('ControlOrMeta+Shift+L');
  await page.getByTestId('ask-ai-agent-trigger').click();
  await page.getByTestId(`ask-ai-agent-option-thread-custom:${ATTACHMENT_AGENT_ID}`).click();
  const composer = page.getByRole('textbox', { name: 'Ask AI', exact: true });
  await composer.fill('Attachment smoke');
  await page.getByTestId('ask-ai-send').click();
  await expect(page.getByTestId('agent-thread-composer')).toBeVisible();
  await expect(page.getByTestId('agent-thread-transcript')).toContainText('attachment-received');
}

async function focusAskAi(page: Page) {
  await registerAttachmentAgent(page);
  await page.keyboard.press('ControlOrMeta+Shift+L');
  const composer = page.getByRole('textbox', { name: 'Ask AI', exact: true });
  await composer.click();
  return composer;
}

function sessionsStarted(receiptPath: string) {
  return attachmentReceipts(receiptPath).filter((row) => row.method === 'session/new');
}

function prompts(receiptPath: string) {
  return attachmentReceipts(receiptPath).filter((row) => row.method === 'session/prompt');
}

async function sendFromAskAi(page: Page, composer: Locator, text: string) {
  await composer.pressSequentially(text);
  await page.getByTestId('ask-ai-send').click();
  await expect(page.getByTestId('agent-thread-transcript')).toContainText('attachment-received');
}

async function send(scope: Page | Locator, receiptPath: string) {
  const before = prompts(receiptPath).length;
  const sendButton = scope.getByTestId('agent-thread-send');
  await expect(sendButton).toBeEnabled();
  await scope.getByTestId('agent-thread-composer').press('Enter');
  await expect.poll(() => prompts(receiptPath)).toHaveLength(before + 1);
  await expect(sendButton).not.toHaveAttribute('aria-busy', 'true');
  await expect(scope.getByRole('button', { name: /^Remove / })).toHaveCount(0);
  await expect(scope.getByTestId('agent-thread-composer')).toBeEmpty();
  return prompts(receiptPath).at(-1);
}

async function quit(app: ElectronApplication) {
  const held = captureAppProcess(app);
  void app.close().catch(() => undefined);
  await closeAppBounded(held);
}

async function waitForRestoredChatPanel(page: Page) {
  const panel = page
    .getByRole('region', { name: 'Agent panel', exact: true })
    .getByRole('tabpanel', { name: /^Attachment smoke\b/ });
  await expect(
    panel,
    "the saved chat did not reopen in the Agent panel within the app's timeout for one agent host request",
  ).not.toHaveAttribute('inert', { timeout: PUBLIC_API_CLIENT_TIMEOUT_MS });
  await expect(panel).toBeVisible();
  return panel;
}

const DAY = 24 * 60 * 60 * 1000;
const AGENT_HOST_WAIT = { timeout: 30_000 };

function rewriteStoredGrant(channelHome: string, from: string, to: string) {
  const threads = join(channelHome, 'threads');
  const metaPaths = readdirSync(threads)
    .filter((name) => name.endsWith('.meta.json'))
    .map((name) => join(threads, name))
    .filter((path) => readFileSync(path, 'utf8').includes(JSON.stringify(from)));
  expect(metaPaths).toHaveLength(1);
  const metaPath = metaPaths[0] ?? 'missing-meta';
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  expect(meta.additionalDirectories).toEqual([from]);
  meta.additionalDirectories = [to];
  writeFileSync(metaPath, JSON.stringify(meta));
}

test.describe.configure({ lock: '-exclusive-' });

test.describe('Desktop chat attachments', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('path-backed drop and pathless screenshot survive relaunch in the same home', async ({
    captureStderrFor,
  }, testInfo) => {
    test.setTimeout(420_000);
    const seeded = seed();
    const { app, page, brainId } = await launch(seeded, captureStderrFor);
    await startChat(page);
    const composer = page.getByTestId('agent-thread-composer');
    await dropPathFile(page, composer, seeded.pdf);
    await expect(
      page.getByRole('button', { name: 'Remove outside-report.pdf', exact: true }),
    ).toBeVisible();
    const dropped = await send(page, seeded.receiptPath);

    const source = await pasteScreenshot(app, page, composer);
    expect(source.path).toBeNull();
    expect(source.bytes.length).toBeGreaterThan(0);
    await expect(
      page.getByRole('button', { name: `Remove ${source.name}`, exact: true }),
    ).toBeVisible();
    const screenshot = await send(page, seeded.receiptPath);
    const session = attachmentReceipts(seeded.receiptPath).find(
      (row) => row.method === 'session/new',
    );
    expect(session?.params.additionalDirectories).toHaveLength(1);
    const directory = session?.params.additionalDirectories?.[0];
    expect(directory).toContain(join(smokeUserHomeDir(seeded.home), 'uploads'));
    if (!directory) throw new Error('The agent session has no attachment directory');
    const text = screenshot?.params.prompt?.[0]?.text;
    expect(text).toContain(directory);
    const names = readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter((name) =>
      name.endsWith('.png'),
    );
    expect(names).toHaveLength(1);
    const staged = join(directory, names[0] ?? 'missing-screenshot');
    expect(text).toContain(staged);
    expect(createHash('sha256').update(readFileSync(staged)).digest('hex')).toBe(
      createHash('sha256').update(Uint8Array.from(source.bytes)).digest('hex'),
    );
    expect(screenshot?.params.prompt?.some((block) => block.type === 'image')).toBe(true);
    stagedCopyOf(directory, dropped?.params.prompt, seeded.pdf);
    await testInfo.attach('attachment-delivery', {
      body: JSON.stringify({ dropped, screenshot, session }),
      contentType: 'application/json',
    });
    await quit(app);
    const reopened = await relaunch(seeded, captureStderrFor, brainId);
    const savedPanel = await waitForRestoredChatPanel(reopened.page);
    const transcript = savedPanel.getByTestId('agent-thread-transcript');
    await expect(transcript).toContainText('outside-report.pdf');
    const thumbnail = transcript.getByRole('img', { name: source.name });
    await expect(thumbnail).toBeVisible();
    await expect
      .poll(() =>
        thumbnail.evaluate(
          (image) => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0,
        ),
      )
      .toBe(true);
    expect(createHash('sha256').update(readFileSync(staged)).digest('hex')).toBe(
      createHash('sha256').update(Uint8Array.from(source.bytes)).digest('hex'),
    );
  });

  for (const origin of ['swept', 'renamed'] as const) {
    test(`a screenshot pasted into a reopened thread whose staging folder Desktop no longer holds lands inside its session grant (${origin})`, async ({
      captureStderrFor,
    }) => {
      test.setTimeout(420_000);
      const seeded = seed();
      const channelHome = smokeUserHomeDir(seeded.home);
      const { app, page, brainId } = await launch(seeded, captureStderrFor);
      await startChat(page);
      const granted = sessionAttachmentDirectory(seeded.receiptPath);
      expect(dirname(granted)).toBe(join(channelHome, 'uploads'));
      const composer = page.getByTestId('agent-thread-composer');
      const earlier = await pasteScreenshot(app, page, composer);
      await expect(
        page.getByRole('button', { name: `Remove ${earlier.name}`, exact: true }),
      ).toBeVisible();
      await send(page, seeded.receiptPath);
      const earlierNames = readdirSync(granted, { recursive: true, encoding: 'utf8' }).filter(
        (name) => name.endsWith('.png'),
      );
      expect(earlierNames).toHaveLength(1);
      await quit(app);

      let earlierFolder = granted;
      if (origin === 'swept') {
        const recordPath = join(granted, '.record.json');
        const record = JSON.parse(readFileSync(recordPath, 'utf8'));
        writeFileSync(recordPath, JSON.stringify({ ...record, touchedAt: Date.now() - 31 * DAY }));
      } else {
        earlierFolder = join(channelHome, 'chat-attachments', basename(granted));
        mkdirSync(dirname(earlierFolder), { mode: 0o700 });
        renameSync(granted, earlierFolder);
        rewriteStoredGrant(channelHome, granted, earlierFolder);
      }
      const receiptsBeforeRelaunch = attachmentReceipts(seeded.receiptPath).length;

      const reopened = await relaunch(seeded, captureStderrFor, brainId);
      if (origin === 'swept') await expect.poll(() => existsSync(granted)).toBe(false);
      const panel = await waitForRestoredChatPanel(reopened.page);
      const source = await pasteScreenshot(
        reopened.app,
        reopened.page,
        panel.getByTestId('agent-thread-composer'),
      );
      await expect(
        panel.getByRole('button', { name: `Remove ${source.name}`, exact: true }),
      ).toBeVisible();
      const delivered = await send(panel, seeded.receiptPath);

      const reestablished = attachmentReceipts(seeded.receiptPath)
        .slice(receiptsBeforeRelaunch)
        .filter((row) => ['session/new', 'session/resume', 'session/load'].includes(row.method));
      expect(reestablished.length).toBeGreaterThan(0);
      const grant = reestablished.at(-1)?.params.additionalDirectories ?? [];
      if (origin === 'renamed') {
        expect(grant).toContain(earlierFolder);
        expect(
          readdirSync(earlierFolder, { recursive: true, encoding: 'utf8' }).filter((name) =>
            name.endsWith('.png'),
          ),
        ).toEqual(earlierNames);
      }
      const text = delivered?.params.prompt?.[0]?.text ?? '';
      const uploads = join(channelHome, 'uploads');
      const stagedNow = readdirSync(uploads, { recursive: true, encoding: 'utf8' })
        .filter((name) => name.endsWith('.png'))
        .map((name) => join(uploads, name))
        .filter((path) => text.includes(path));
      expect(stagedNow).toHaveLength(1);
      const staged = stagedNow[0] ?? 'missing-screenshot';
      expect(createHash('sha256').update(readFileSync(staged)).digest('hex')).toBe(
        createHash('sha256').update(Uint8Array.from(source.bytes)).digest('hex'),
      );
      expect(grant.filter((directory) => staged.startsWith(directory + sep))).toHaveLength(1);
    });
  }

  test('file-manager OS paste delivers PDF, PNG and TXT by staged copies', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(210_000);
    const seeded = seed();
    const { app, page } = await launch(seeded, captureStderrFor);
    await startChat(page);
    const directory = sessionAttachmentDirectory(seeded.receiptPath);
    expect(directory).toContain(join(smokeUserHomeDir(seeded.home), 'uploads'));
    await preservingClipboard(app, async () => {
      for (const path of [seeded.pdf, seeded.png, seeded.txt]) {
        const composer = page.getByTestId('agent-thread-composer');
        await pasteNativeFile(app, page, composer, path);
        await expect(
          page.getByRole('button', { name: `Remove ${basename(path)}`, exact: true }),
        ).toBeVisible();
        await expect(composer).toBeEmpty();
        await expect(composer.locator('img')).toHaveCount(0);
        const delivered = await send(page, seeded.receiptPath);
        stagedCopyOf(directory, delivered?.params.prompt, path);
      }
    });
    await expect(page.getByTestId('agent-thread-transcript')).toContainText('outside-notes.txt');
  });

  test('a file dropped after focus on Ask AI goes to the early agent, and Send uses that agent', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(210_000);
    const seeded = seed();
    const { page } = await launch(seeded, captureStderrFor);
    const composer = await focusAskAi(page);
    await expect.poll(() => sessionsStarted(seeded.receiptPath), AGENT_HOST_WAIT).toHaveLength(1);
    const directory = sessionAttachmentDirectory(seeded.receiptPath);

    await dropPathFile(page, composer, seeded.txt);
    await expect(
      page.getByRole('button', { name: 'Remove outside-notes.txt', exact: true }),
    ).toBeVisible();
    await sendFromAskAi(page, composer, 'Early start with a file');

    expect(sessionsStarted(seeded.receiptPath)).toHaveLength(1);
    const delivered = prompts(seeded.receiptPath);
    expect(delivered).toHaveLength(1);
    stagedCopyOf(directory, delivered[0]?.params.prompt, seeded.txt);
  });

  test('a file dropped in Ask AI before it closes is removed, and the next chat cannot reach it', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(210_000);
    const seeded = seed();
    const { page } = await launch(seeded, captureStderrFor);
    const composer = await focusAskAi(page);
    await expect.poll(() => sessionsStarted(seeded.receiptPath), AGENT_HOST_WAIT).toHaveLength(1);
    const leftBehind = sessionAttachmentDirectory(seeded.receiptPath);
    await dropPathFile(page, composer, seeded.pdf);
    await expect(
      page.getByRole('button', { name: 'Remove outside-report.pdf', exact: true }),
    ).toBeVisible();

    await page.getByRole('main').getByTestId('editor-new-tab-button').click();
    await expect(composer).toHaveCount(0);
    await expect.poll(() => existsSync(leftBehind), AGENT_HOST_WAIT).toBe(false);
    await page.evaluate(
      (hash) => {
        window.location.hash = hash;
      },
      documentLinkHash(storedDocumentPath('start.md')),
    );
    await composer.click();
    await dropPathFile(page, composer, seeded.txt);
    await expect(
      page.getByRole('button', { name: 'Remove outside-notes.txt', exact: true }),
    ).toBeVisible();
    await sendFromAskAi(page, composer, 'After the composer closed');

    const delivered = prompts(seeded.receiptPath);
    expect(delivered).toHaveLength(1);
    const grant = sessionsStarted(seeded.receiptPath).at(-1)?.params.additionalDirectories ?? [];
    expect(grant).toHaveLength(1);
    const directory = grant[0] ?? 'missing-directory';
    expect(directory).not.toBe(leftBehind);
    stagedCopyOf(directory, delivered[0]?.params.prompt, seeded.txt);
    expect(
      readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter((name) =>
        name.endsWith('outside-report.pdf'),
      ),
    ).toEqual([]);
  });
});
