import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const MARKER_PREFIX = 'rename-divergence-PROBE';
const YDOC_REHYDRATE_BUDGET_MS = 15_000;
const YDOC_POLL_INTERVAL_MS = 250;
const DISK_PROJECTION_BUDGET_MS = 5_000;

interface ProbeOutcome {
  variant: 'with-ext' | 'no-ext';
  typedName: string;
  expectedPath: string;
  diskExists: boolean;
  diskBytes: number;
  diskHasMarker: boolean;
  yDocLen: number;
  yDocHasMarker: boolean;
  oldFileExists: boolean;
  raceFired: boolean;
}

async function runProbe(
  variant: 'with-ext' | 'no-ext',
  captureStderrFor: SmokeFixtures['captureStderrFor'],
): Promise<ProbeOutcome> {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  const contentDir = mkdtempSync(join(tmpdir(), `ok-rename-probe-${variant}-`));
  const userDataDir = mkdtempSync(join(tmpdir(), `ok-pw-userdata-${variant}-`));
  const tmpHome = mkdtempSync(join(tmpdir(), `ok-rename-probe-home-${variant}-`));
  const sourceDocumentPath = `probe-${variant}-${randomUUID().slice(0, 8)}`;
  const sourcePath = storedDocumentPath(`${sourceDocumentPath}.md`);
  const marker = `${MARKER_PREFIX}-${variant}-${randomUUID().slice(0, 8)}`;
  const sourceContent = `# Probe doc\n\nMarker: ${marker}.\n\nParagraph two — non-trivial content for rename.\n\nParagraph three.\n`;

  writeFileSync(join(contentDir, sourcePath), sourceContent);

  const app = await launchDesktopInHome(
    tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDir}`],
      env: { NODE_ENV: 'production', ...pickedFoldersEnv(contentDir) },
      timeout: 30_000,
    }),
  );
  captureStderrFor(app, { home: tmpHome, cleanupDirs: [tmpHome] });

  try {
    const page = await waitForWindowByMode(app, 'main');
    const { origin } = await openFolderInWindow(page, contentDir, sourcePath);
    await expect(
      page.locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)'),
    ).toContainText(marker, { timeout: 30_000 });
    console.log(`[PROBE ${variant}] server origin: ${origin}`);

    const r = await fetch(
      `${origin}/v1/brains/local/documents/content?path=${sourceDocumentPath}.md`,
      {
        headers: { 'openknowledge-connection-type': 'cli' },
      },
    );
    const j = (await r.json()) as { content?: string };
    const len = j.content?.length ?? 0;
    console.log(`[PROBE ${variant}] BEFORE rename — server Y.Doc len=${len}`);
    expect(len).toBeGreaterThan(0);

    const typedName = variant === 'with-ext' ? 'renamed-target.md' : 'renamed-target';
    const expectedPath = 'renamed-target';
    const sourceItem = page.getByRole('treeitem', {
      name: new RegExp(`${sourceDocumentPath}\\.md`),
    });
    await sourceItem.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /rename/i }).click({ timeout: 5_000 });
    const renameInput = page.getByRole('textbox', {
      name: new RegExp(`rename ${sourceDocumentPath}\\.md`, 'i'),
    });
    await renameInput.fill(typedName);
    await renameInput.press('Enter');

    let yDocLen = -1;
    let yDocHasMarker = false;
    const deadline = Date.now() + YDOC_REHYDRATE_BUDGET_MS;
    while (Date.now() < deadline) {
      const r = await fetch(`${origin}/v1/brains/local/documents/content?path=${expectedPath}.md`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }).catch(() => null);
      if (r) {
        const j = (await r.json().catch(() => ({}))) as { content?: string };
        yDocLen = j.content?.length ?? 0;
        yDocHasMarker = (j.content ?? '').includes(marker);
        if (yDocHasMarker) break;
      }
      await wait(YDOC_POLL_INTERVAL_MS);
    }

    const newDiskPath = join(contentDir, `${expectedPath}.md`);
    const oldDiskPath = join(contentDir, `${sourceDocumentPath}.md`);
    const readDisk = () => {
      const exists = existsSync(newDiskPath);
      const content = exists ? readFileSync(newDiskPath, 'utf-8') : '';
      return { exists, content, oldExists: existsSync(oldDiskPath) };
    };
    let disk = readDisk();
    const diskDeadline = Date.now() + DISK_PROJECTION_BUDGET_MS;
    while ((!disk.content.includes(marker) || disk.oldExists) && Date.now() < diskDeadline) {
      await wait(YDOC_POLL_INTERVAL_MS);
      disk = readDisk();
    }
    const diskExists = disk.exists;
    const diskBytes = disk.content.length;
    const diskHasMarker = disk.content.includes(marker);
    const oldFileExists = disk.oldExists;

    const raceFired = diskHasMarker && !yDocHasMarker;

    const outcome: ProbeOutcome = {
      variant,
      typedName,
      expectedPath,
      diskExists,
      diskBytes,
      diskHasMarker,
      yDocLen,
      yDocHasMarker,
      oldFileExists,
      raceFired,
    };
    console.log(`[PROBE ${variant}] OUTCOME:`, outcome);

    return outcome;
  } finally {
    for (const dir of [contentDir, userDataDir]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }
}

test.describe('Production-built Electron — rename divergence probe', () => {
  test('with .md extension typed', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const outcome = await runProbe('with-ext', captureStderrFor);
    expect(outcome.diskHasMarker).toBe(true);
    expect(outcome.oldFileExists).toBe(false);
    expect(outcome.yDocHasMarker).toBe(true);
    expect(outcome.raceFired).toBe(false);
  });

  test('without .md extension typed (user gesture)', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const outcome = await runProbe('no-ext', captureStderrFor);
    expect(outcome.diskHasMarker).toBe(true);
    expect(outcome.oldFileExists).toBe(false);
    expect(outcome.yDocHasMarker).toBe(true);
    expect(outcome.raceFired).toBe(false);
  });
});
