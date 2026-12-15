import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { configureTestGitRepository } from '../../../../test-support/configure-git-fixture.test-helper.ts';
import { openBrainOfFolder, waitForLocalBrainRoute } from './_helpers/brain-window';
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
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();

function newHome(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `ok-create-new-${prefix}-`)));
}

function launchInHome(
  home: string,
  firstPick: string,
  ...laterPicks: readonly string[]
): Promise<ElectronApplication> {
  return launchDesktopInHome(
    home,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(home)}`],
      timeout: 30_000,
      env: { OK_DESKTOP_E2E_SMOKE: '1', ...pickedFoldersEnv(firstPick, ...laterPicks) },
    }),
  );
}

async function showNewBrainDialog(page: Page): Promise<void> {
  await page.goto(THIS_MAC_HOME_ADDRESS, { timeout: 30_000 });
  await homeNewBrainButton(page).click({ timeout: 30_000 });
  await expect(page.getByTestId('create-project-dialog')).toBeVisible({ timeout: 15_000 });
}

async function writeNewDocument(page: Page, name: string, text: string): Promise<void> {
  await page
    .getByTestId('sidebar-toolbar')
    .getByRole('button', { name: 'New file', exact: true })
    .click({ timeout: 30_000 });
  const rename = page.getByRole('textbox', { name: 'Rename Untitled.md' });
  await rename.fill(name);
  await rename.press('Enter');
  await page
    .locator('.ProseMirror[contenteditable="true"]:not(.composer-prosemirror)')
    .first()
    .fill(text);
}

function fileText(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

test.describe('Create-new-project smoke', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('creates a new project at the named location when target is free', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('free');
    const parent = join(home, 'projects-free');
    mkdirSync(parent, { recursive: true });
    const brainName = 'MySmokeProject';
    const expectedTarget = join(parent, brainName);

    const app = await launchInHome(home, parent);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');

    await showNewBrainDialog(page);
    await page.getByTestId('create-browse').click();
    await expect(page.getByTestId('create-location-display')).toContainText(parent, {
      timeout: 15_000,
    });
    await typeBrainName(page, brainName);
    await expect(page.getByTestId('create-target-caption')).toContainText(expectedTarget, {
      timeout: 15_000,
    });

    const submit = page.getByTestId('create-submit');
    await expect(submit).toBeEnabled({ timeout: 15_000 });
    await submit.click();
    await waitForLocalBrainRoute(page);

    await writeNewDocument(page, 'folder-check', 'Saved in the selected project folder.');
    await expect
      .poll(() => fileText(join(expectedTarget, 'folder-check.md')), { timeout: 15_000 })
      .toContain('Saved in the selected project folder.');
  });

  test('blocks creation when chosen Location is inside an existing OK project', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('nested');
    const rootPath = join(home, 'existing-project');
    const subFolder = join(rootPath, 'sub');
    mkdirSync(subFolder, { recursive: true });

    const app = await launchInHome(home, rootPath, subFolder);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');
    await openBrainOfFolder(page, rootPath);

    await showNewBrainDialog(page);
    await page.getByTestId('create-browse').click();
    await expect(page.getByTestId('create-location-display')).toContainText(subFolder, {
      timeout: 15_000,
    });
    await typeBrainName(page, 'Nested');

    const nestedBanner = page.getByTestId('create-banner-nested');
    await expect(nestedBanner).toBeVisible({ timeout: 15_000 });
    await expect(nestedBanner).toContainText('This location is inside existing-project');
    await expect(page.getByTestId('create-banner-nested-open')).toBeVisible();
    await expect(page.getByTestId('create-submit')).toBeDisabled();
  });

  test('creates the named project inside a Git repository without widening its folder', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('git-subfolder');
    const repoRoot = join(home, 'website');
    mkdirSync(repoRoot, { recursive: true });
    execSync('git init -q', { cwd: repoRoot });
    configureTestGitRepository(repoRoot);
    const pickedParent = join(repoRoot, 'notes');
    mkdirSync(pickedParent, { recursive: true });
    const target = join(pickedParent, 'MyProj');

    const app = await launchInHome(home, pickedParent);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');

    await showNewBrainDialog(page);
    await page.getByTestId('create-browse').click();
    await expect(page.getByTestId('create-location-display')).toContainText(pickedParent, {
      timeout: 15_000,
    });
    await typeBrainName(page, 'MyProj');
    await expect(page.getByTestId('create-target-caption')).toContainText(target, {
      timeout: 15_000,
    });

    const submit = page.getByTestId('create-submit');
    await expect(submit).toBeEnabled({ timeout: 15_000 });
    await submit.click();
    await waitForLocalBrainRoute(page);

    await writeNewDocument(page, 'scope-check', 'Saved in the named folder.');
    await expect
      .poll(() => fileText(join(target, 'scope-check.md')), { timeout: 15_000 })
      .toContain('Saved in the named folder.');
    expect(existsSync(join(repoRoot, 'scope-check.md'))).toBe(false);
    expect(existsSync(join(pickedParent, 'scope-check.md'))).toBe(false);
    expect(existsSync(join(target, '.git'))).toBe(false);
    expect(existsSync(join(repoRoot, '.git'))).toBe(true);
  });

  test('PRD-6649: cascade banner DOM node survives a verdict-content change of the same kind (no flicker, real Electron renderer)', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const home = newHome('prd6649-noflicker');
    const proj1Root = join(home, 'existing-project-1');
    const sub1 = join(proj1Root, 'sub');
    mkdirSync(sub1, { recursive: true });
    const proj2Root = join(home, 'existing-project-2');
    const sub2 = join(proj2Root, 'sub');
    mkdirSync(sub2, { recursive: true });

    const app = await launchInHome(home, proj1Root, proj2Root, sub1, sub2);
    captureStderrFor(app, { home, cleanupDirs: [home] });
    const page = await waitForWindowByMode(app, 'main');
    await openBrainOfFolder(page, proj1Root);
    await openBrainOfFolder(page, proj2Root);

    await showNewBrainDialog(page);
    await typeBrainName(page, 'NestedX');

    await page.getByTestId('create-browse').click();
    const nestedBanner = page.getByTestId('create-banner-nested');
    await expect(nestedBanner).toBeVisible({ timeout: 15_000 });
    await expect(nestedBanner).toContainText('existing-project-1');

    await page.evaluate(() => {
      const banner = document.querySelector('[data-testid="create-banner-nested"]');
      if (banner === null || banner.parentElement === null) {
        throw new Error('banner or its parent not found at observer install');
      }
      banner.setAttribute('data-prd6649-marker', 'initial');
      const state: {
        bannerWasRemoved: boolean;
        initialBanner: Element;
        observer: MutationObserver;
      } = {
        bannerWasRemoved: false,
        initialBanner: banner,
        observer: new MutationObserver((mutations) => {
          for (const m of mutations) {
            for (const removed of Array.from(m.removedNodes)) {
              if (
                removed === state.initialBanner ||
                (removed instanceof Element && removed.contains(state.initialBanner))
              ) {
                state.bannerWasRemoved = true;
              }
            }
          }
        }),
      };
      state.observer.observe(banner.parentElement, { childList: true, subtree: true });
      (window as unknown as { __prd6649: typeof state }).__prd6649 = state;
    });

    await page.getByTestId('create-browse').click();

    await expect(nestedBanner).toContainText('existing-project-2', { timeout: 15_000 });
    await expect(nestedBanner).not.toContainText('existing-project-1');

    const result = await page.evaluate(() => {
      const s = (
        window as unknown as {
          __prd6649: {
            bannerWasRemoved: boolean;
            initialBanner: Element;
            observer: MutationObserver;
          };
        }
      ).__prd6649;
      s.observer.disconnect();
      const current = document.querySelector('[data-testid="create-banner-nested"]');
      return {
        bannerWasRemoved: s.bannerWasRemoved,
        stillConnected: s.initialBanner.isConnected,
        sameNode: current === s.initialBanner,
        markerSurvived: s.initialBanner.getAttribute('data-prd6649-marker') === 'initial',
      };
    });

    expect(result.bannerWasRemoved).toBe(false);
    expect(result.stillConnected).toBe(true);
    expect(result.sameNode).toBe(true);
    expect(result.markerSurvived).toBe(true);
  });
});
