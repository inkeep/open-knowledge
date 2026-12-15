import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { TERMINAL_CLIS } from '@inkeep/openknowledge-core';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { ElectronApplication, Page } from '@playwright/test';
import { windowsPathKey } from '../../src/shared/windows-env.ts';
import {
  localBrainShownAt,
  openBrainOfFolder,
  waitForLocalBrainRoute,
} from './_helpers/brain-window';
import {
  homeNewBrainButton,
  THIS_MAC_HOME_ADDRESS,
  typeBrainName,
} from './_helpers/create-new-dialog';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
  userDataDirFor,
} from './_helpers/platform-gate';
import { closeAppForRelaunch } from './_helpers/settings-surface';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

const CLI_BINS = Object.values(TERMINAL_CLIS).map((cli) => cli.bin);
const CLI_SUFFIXES = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1'] : [''];

function holdsDetectableCli(dir: string): boolean {
  return CLI_BINS.some((bin) => CLI_SUFFIXES.some((suffix) => existsSync(join(dir, bin + suffix))));
}

function hermeticPath(home: string): string {
  const hostDirs = (process.env[windowsPathKey(process.env)] ?? '')
    .split(delimiter)
    .filter((dir) => dir.length > 0 && !holdsDetectableCli(dir));
  return [join(home, 'bin'), ...hostDirs].join(delimiter);
}

function seedShellProfiles(home: string): void {
  if (process.platform === 'win32') return;
  const escaped = hermeticPath(home).replace(/["\\$`]/g, '\\$&');
  for (const rc of ['.zprofile', '.zshrc', '.bash_profile', '.profile']) {
    writeFileSync(join(home, rc), `export PATH="${escaped}"\n`);
  }
}

function seedCliOnPath(home: string, bin: string): void {
  const binDir = join(home, 'bin');
  mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, `${bin}.cmd`), '@exit /b 0\r\n');
  } else {
    writeFileSync(join(binDir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
}

function newHome(prefix: string): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), `ok-qa-${prefix}-`)));
  seedShellProfiles(home);
  return home;
}

function launchInHome(home: string, ...picked: readonly string[]): Promise<ElectronApplication> {
  const [firstPick, ...laterPicks] = picked;
  return launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      timeout: 30_000,
      env: {
        [windowsPathKey(process.env)]: hermeticPath(home),
        OK_DESKTOP_E2E_SMOKE: '1',
        OK_DESKTOP_TEST_SCHEME_HANDLERS: '',
        ...(firstPick === undefined ? {} : pickedFoldersEnv(firstPick, ...laterPicks)),
      },
    }),
  );
}

async function showNewBrainDialog(page: Page): Promise<void> {
  const navigationDeadline = Date.now() + 30_000;
  await expect(page.locator('[data-slot="shell-content"]')).toBeVisible({ timeout: 30_000 });
  const remainingNavigationMs = navigationDeadline - Date.now();
  if (remainingNavigationMs <= 0)
    throw new Error('The initial shell did not settle before navigation');
  await page.goto(THIS_MAC_HOME_ADDRESS, { timeout: remainingNavigationMs });
  await homeNewBrainButton(page).click({ timeout: 30_000 });
  await expect(page.getByTestId('create-project-dialog')).toBeVisible({ timeout: 15_000 });
}

async function brainsListedOnHome(page: Page): Promise<DeviceBrainId[]> {
  const addresses = await page
    .getByRole('main')
    .locator('a[href]')
    .evaluateAll((links) => links.map((link) => (link as HTMLAnchorElement).href));
  const listed = new Set<DeviceBrainId>();
  for (const address of addresses) {
    const brainId = localBrainShownAt(address);
    if (brainId !== undefined) listed.add(brainId);
  }
  return [...listed];
}

test.describe('QA extended create-new-project', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('QA-005 a new brain gets no per-brain AI-tool settings, whatever tools are detected', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('editors');
    seedCliOnPath(home, 'cursor-agent');
    const parent = join(home, 'projects');
    mkdirSync(parent, { recursive: true });
    const brainName = 'Customized';
    const expected = join(parent, brainName);

    const app = await launchInHome(home, parent);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');
    await showNewBrainDialog(page);

    await page.getByTestId('create-browse').click();
    await expect(page.getByTestId('create-location-display')).toContainText(parent, {
      timeout: 15_000,
    });
    await typeBrainName(page, brainName);
    await expect(page.getByTestId('create-target-caption')).toContainText(expected, {
      timeout: 15_000,
    });

    await expect
      .poll(
        () =>
          page.evaluate(
            async () => (await window.okDesktop?.integrations.status())?.detectedEditorIds ?? [],
          ),
        { timeout: 15_000 },
      )
      .toContain('cursor');
    await expect(page.getByTestId('create-editors-checkbox')).toHaveCount(0);

    const submit = page.getByTestId('create-submit');
    await expect(submit).toBeEnabled({ timeout: 15_000 });
    await submit.click();
    await waitForLocalBrainRoute(page);

    expect(existsSync(expected)).toBe(true);
    expect(existsSync(join(expected, '.cursor'))).toBe(false);
    expect(existsSync(join(expected, '.codex'))).toBe(false);
    expect(existsSync(join(expected, '.claude'))).toBe(false);
    expect(existsSync(join(expected, '.mcp.json'))).toBe(false);
  });

  test('QA-010 dialog UX: focus, location, and ARIA', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('uxshape');
    seedCliOnPath(home, 'codex');
    const parent = join(home, 'projects');
    mkdirSync(parent, { recursive: true });
    const brainName = 'Live Preview';
    const expectedTarget = join(parent, brainName);

    const app = await launchInHome(home, parent);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');
    await showNewBrainDialog(page);

    await expect(page.getByTestId('create-name')).toBeFocused();
    await expect(page.getByTestId('create-location-display')).toBeVisible();
    const caption = page.getByTestId('create-target-caption');
    await expect(page.getByRole('status').filter({ has: caption })).toHaveCount(1);

    await typeBrainName(page, brainName);
    await page.getByTestId('create-browse').click();
    await expect(caption).toContainText(expectedTarget, { timeout: 15_000 });
  });

  test('QA-011 + QA-016 a relaunch offers the parent folder the last brain was made in, and reopening the dialog clears the typed name', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('persist');
    const parent = join(home, 'projects-persist');
    mkdirSync(parent, { recursive: true });
    const firstBrain = join(parent, 'First');

    const first = await launchInHome(home, parent);
    captureStderrFor(first, { home, cleanupDirs: [home] });
    const firstPage = await waitForWindowByMode(first, 'main');
    await showNewBrainDialog(firstPage);
    await typeBrainName(firstPage, 'First');
    await firstPage.getByTestId('create-browse').click();
    await expect(firstPage.getByTestId('create-location-display')).toContainText(parent, {
      timeout: 15_000,
    });
    const submit = firstPage.getByTestId('create-submit');
    await expect(submit).toBeEnabled({ timeout: 15_000 });
    await submit.click();
    await waitForLocalBrainRoute(firstPage);
    expect(existsSync(firstBrain)).toBe(true);
    expect(existsSync(join(firstBrain, '.cursor'))).toBe(false);
    expect(existsSync(join(firstBrain, '.mcp.json'))).toBe(false);

    await closeAppForRelaunch(first);

    const second = await launchInHome(home);
    captureStderrFor(second, { home, cleanupDirs: [] });
    const page = await waitForWindowByMode(second, 'main');
    await showNewBrainDialog(page);
    const nameInput = page.getByTestId('create-name');
    const location = page.getByTestId('create-location-display');
    const caption = page.getByTestId('create-target-caption');
    await expect(nameInput).toHaveValue('');
    await expect(location).toContainText(parent, { timeout: 15_000 });
    await expect(page.getByTestId('create-editors-checkbox')).toHaveCount(0);

    await typeBrainName(page, 'Second');
    await expect(caption).toContainText(join(parent, 'Second'), { timeout: 15_000 });
    await page.getByTestId('create-cancel').click();
    await expect(page.getByTestId('create-project-dialog')).toHaveCount(0, { timeout: 15_000 });

    await homeNewBrainButton(page).click({ timeout: 15_000 });
    await expect(page.getByTestId('create-project-dialog')).toBeVisible({ timeout: 15_000 });
    await expect(nameInput).toHaveValue('');
    await expect(caption).toHaveText('');
    await expect(location).toContainText(parent, { timeout: 15_000 });
  });

  test('submit with no name does not create; typing the name enables creation', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('toast-when-empty');
    const parent = join(home, 'projects-san');
    mkdirSync(parent, { recursive: true });

    const app = await launchInHome(home, parent);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');
    await showNewBrainDialog(page);

    await expect(page.getByTestId('create-name')).toHaveValue('');
    const submit = page.getByTestId('create-submit');
    await expect(submit).toBeEnabled();
    const caption = page.getByTestId('create-target-caption');
    await expect(caption).toHaveText('', { timeout: 5_000 });

    await submit.click();
    await expect(page.getByText('Enter a brain name', { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId('create-project-dialog')).toBeVisible();
    expect(localBrainShownAt(page.url())).toBeUndefined();

    await typeBrainName(page, 'AfterPick');
    await page.getByTestId('create-browse').click();
    await expect(caption).toContainText(join(parent, 'AfterPick'), { timeout: 15_000 });
    await expect(submit).toBeEnabled({ timeout: 15_000 });
  });

  test('QA-019 double-clicking Create makes exactly one brain', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('dblclick');
    const parent = join(home, 'projects-dbl');
    mkdirSync(parent, { recursive: true });
    const brainName = 'Unique';

    const app = await launchInHome(home, parent);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');
    await showNewBrainDialog(page);
    await typeBrainName(page, brainName);
    await page.getByTestId('create-browse').click();
    await expect(page.getByTestId('create-target-caption')).toContainText(join(parent, brainName), {
      timeout: 15_000,
    });

    const submit = page.getByTestId('create-submit');
    await expect(submit).toBeEnabled({ timeout: 15_000 });
    await submit.click();
    await submit.click({ timeout: 1_000, force: true }).catch(() => undefined);

    const brainId = await waitForLocalBrainRoute(page);
    await page.goto(THIS_MAC_HOME_ADDRESS, { timeout: 30_000 });
    await expect.poll(() => brainsListedOnHome(page), { timeout: 30_000 }).toEqual([brainId]);
  });

  test('QA-025: banner ARIA roles per severity', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('aria');
    const rootPath = join(home, 'existing-project');
    const subFolder = join(rootPath, 'sub');
    mkdirSync(subFolder, { recursive: true });

    const app = await launchInHome(home, rootPath, subFolder);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');
    await openBrainOfFolder(page, rootPath);
    await showNewBrainDialog(page);
    await typeBrainName(page, 'Nested');
    await page.getByTestId('create-browse').click();
    await expect(page.getByTestId('create-location-display')).toContainText(subFolder, {
      timeout: 15_000,
    });

    const nestedBanner = page.getByTestId('create-banner-nested');
    await expect(nestedBanner).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('status').filter({ has: nestedBanner })).toHaveCount(1);
  });

  test('Enter on Submit button submits the form', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('kbd');
    const parent = join(home, 'projects-kbd');
    mkdirSync(parent, { recursive: true });
    const brainName = 'KbdSubmit';

    const app = await launchInHome(home, parent);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');
    await showNewBrainDialog(page);
    await typeBrainName(page, brainName);
    await page.getByTestId('create-browse').click();
    await expect(page.getByTestId('create-target-caption')).toContainText(join(parent, brainName), {
      timeout: 15_000,
    });

    const submit = page.getByTestId('create-submit');
    await expect(submit).toBeEnabled({ timeout: 15_000 });
    await submit.focus();
    await submit.press('Enter');

    await waitForLocalBrainRoute(page);
    expect(existsSync(join(parent, brainName))).toBe(true);
  });

  test('QA-002 clicking Open <basename> closes the dialog and moves the window to that brain', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('open-nested');
    const rootPath = join(home, 'NestedTarget');
    const subFolder = join(rootPath, 'sub');
    mkdirSync(subFolder, { recursive: true });

    const app = await launchInHome(home, rootPath, subFolder);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');
    const existing = await openBrainOfFolder(page, rootPath);
    await showNewBrainDialog(page);
    await typeBrainName(page, 'Anything');
    await page.getByTestId('create-browse').click();
    await expect(page.getByTestId('create-location-display')).toContainText(subFolder, {
      timeout: 15_000,
    });

    const openButton = page.getByTestId('create-banner-nested-open');
    await expect(openButton).toBeVisible({ timeout: 15_000 });
    await expect(openButton).toHaveText(/Open NestedTarget/);
    await openButton.click();

    await expect(page.getByTestId('create-project-dialog')).toHaveCount(0, { timeout: 15_000 });
    expect(await waitForLocalBrainRoute(page)).toBe(existing.brainId);
  });

  test('PRD-7129: name resolving to a non-empty folder shows inline name-taken error', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('name-taken');
    const parent = join(home, 'projects-taken');
    const taken = join(parent, 'Notes');
    mkdirSync(taken, { recursive: true });
    writeFileSync(join(taken, 'existing.md'), '# existing\n');

    const app = await launchInHome(home, parent);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');
    await showNewBrainDialog(page);

    await page.getByTestId('create-browse').click();
    await expect(page.getByTestId('create-location-display')).toContainText(parent, {
      timeout: 15_000,
    });

    await typeBrainName(page, 'Notes');
    await expect(page.getByTestId('create-name-error-taken')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('create-submit')).toBeDisabled();

    await typeBrainName(page, 'FreshNotes');
    await expect(page.getByTestId('create-name-error-taken')).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByTestId('create-submit')).toBeEnabled({ timeout: 15_000 });
  });
});
