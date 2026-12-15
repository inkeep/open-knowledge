import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { brainLocatorFileNames, LOCAL_DIR, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { localBrainsFolder } from '@inkeep/openknowledge-core/brain-discovery';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { ElectronApplication, Page } from '@playwright/test';
import { parseAppState, type SavedWindowTarget } from '../../src/main/state-store.ts';
import {
  smokeBrainStateDir,
  smokeDesktopProductName,
  smokeUserHomeDir,
} from './_helpers/app-product';
import { stopBackgroundHosts } from './_helpers/background-host-cleanup';
import { localBrainShownAt, openFolderInWindow } from './_helpers/brain-window';
import { reapDetachedServers } from './_helpers/electron-cleanup';
import { resolveDesktopTarget } from './_helpers/launch-desktop';
import { readBootLog, waitForWindowByMode } from './_helpers/launch-readiness';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import {
  closeAppForRelaunch,
  editorBody,
  launchOnSeededProfile,
  openBrainDocument,
  readAppStateFile,
  SEEDED_NOTE,
  type SeededBrainProfile,
  seedBrainProfile,
} from './_helpers/settings-surface';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const CLOUD_PRODUCT = smokeDesktopProductName(TARGET) === 'cloud';

const SEEDED_PROSE = 'Prose for the checker to look at.';

function brainDatabases(tmpHome: string): string[] {
  return readdirSync(tmpHome)
    .filter((name) => name.startsWith('.openknowledge'))
    .flatMap((name) => {
      const brainsDir = localBrainsFolder(join(tmpHome, name));
      if (!existsSync(brainsDir)) return [];
      return readdirSync(brainsDir)
        .map((id) => join(brainsDir, id, 'project.sqlite'))
        .filter((path) => existsSync(path));
    });
}

async function recentDeviceBrains(page: Page): Promise<string[]> {
  const entries = await page.evaluate(async () => {
    const landing = window.okDesktop?.landing;
    if (landing === undefined) throw new Error('This page has no landing bridge');
    return landing.recentBrains();
  });
  return entries.flatMap(({ brain }) => (brain.host === 'device' ? [brain.brainId] : []));
}

function savedMainWindowTargets(
  profile: SeededBrainProfile,
  rawState: unknown,
): (SavedWindowTarget | null)[] {
  const state = parseAppState(rawState);
  if (state === null) throw new Error(`${profile.userDataDir}/state.json is not an app state`);
  return (state.savedWindows ?? []).flatMap((saved) =>
    saved.kind === 'main' ? [saved.target] : [],
  );
}

async function showBrainThenQuit(
  app: ElectronApplication,
  profile: SeededBrainProfile,
): Promise<DeviceBrainId> {
  const page = await waitForWindowByMode(app, 'main');
  const { brainId } = await openFolderInWindow(page, profile.projectDir, SEEDED_NOTE);
  await expect(editorBody(page)).toContainText(SEEDED_PROSE, { timeout: 30_000 });
  await expect
    .poll(() => recentDeviceBrains(page), {
      timeout: 30_000,
      message: 'main never listed the brain this window shows among its recent brains',
    })
    .toContain(brainId);
  const child = app.process();
  await closeAppForRelaunch(app);
  const stateJson = readFileSync(join(profile.userDataDir, 'state.json'), 'utf8');
  const rawState: unknown = JSON.parse(stateJson);
  const targets = savedMainWindowTargets(profile, rawState);
  try {
    expect(targets).toEqual([{ kind: 'brain', brain: { host: 'device', brainId } }]);
  } catch (failure) {
    try {
      const savedWindows =
        typeof rawState === 'object' && rawState !== null && 'savedWindows' in rawState
          ? rawState.savedWindows
          : undefined;
      const { lines, exists, unreadableReason, unreadableFiles } = readBootLog(
        profile.tmpHome,
        'desktop.',
        TARGET,
      );
      const mainEvents = lines.filter(
        (line) =>
          line.includes(`"pid":${child.pid},`) &&
          (line.includes('"event":"desktop.window-restore.') ||
            line.includes('"event":"desktop-process-observability.window-lifecycle"') ||
            line.includes('"event":"lifecycle.all-windows-closed"') ||
            line.includes('"msg":"before-quit"') ||
            line.includes('"msg":"will-quit"') ||
            line.includes('"msg":"project focus tracking ')),
      );
      await test.info().attach('window-restore-quit', {
        contentType: 'application/json',
        body: JSON.stringify({
          userDataDir: profile.userDataDir,
          stateJson,
          savedWindows,
          child: { pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode },
          mainEvents,
          logExists: exists,
          unreadableReason,
          unreadableFiles,
        }),
      });
    } catch (diagnosticError) {
      console.warn('Could not attach window restore quit evidence', diagnosticError);
    }
    throw failure;
  }
  return brainId;
}

async function relaunchOnRestoredWindow(
  profile: SeededBrainProfile,
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  brainId: DeviceBrainId,
): Promise<Page> {
  const app = await launchOnSeededProfile(profile, {
    onLaunch: (launched) =>
      captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs }),
  });
  const restored = await waitForWindowByMode(app, 'main');
  await expect
    .poll(() => localBrainShownAt(restored.url()), {
      timeout: 30_000,
      message: 'the restored window never went to the brain it showed when the app quit',
    })
    .toBe(brainId);
  return restored;
}

function launchForFirstOpen(
  profile: SeededBrainProfile,
  captureStderrFor: SmokeFixtures['captureStderrFor'],
): Promise<ElectronApplication> {
  return launchOnSeededProfile(profile, {
    onLaunch: (launched) => captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: [] }),
  });
}

function markerPaths(profile: SeededBrainProfile) {
  const stateRoot = smokeBrainStateDir(profile.projectDir, profile.tmpHome, TARGET);
  const [currentName, earlierName] = brainLocatorFileNames(smokeDesktopProductName(TARGET));
  return {
    stateRoot,
    current: join(stateRoot, OPENKNOWLEDGE_DIR, LOCAL_DIR, currentName),
    earlier: join(profile.projectDir, OPENKNOWLEDGE_DIR, LOCAL_DIR, earlierName),
  };
}

function writeEarlierMarker(path: string, marker: Record<string, unknown>) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(marker)}\n`);
}

function forgetSavedWindows(profile: SeededBrainProfile) {
  writeFileSync(
    join(profile.userDataDir, 'state.json'),
    JSON.stringify({ ...readAppStateFile(profile), savedWindows: null }),
  );
}

function leaveAnEarlierReleaseState(
  profile: SeededBrainProfile,
  importRecord: 'removed' | 'kept',
  marker: Record<string, unknown> = { formatVersion: 1 },
) {
  const { stateRoot, current, earlier } = markerPaths(profile);
  const { projectId: brainId, generation } = JSON.parse(readFileSync(current, 'utf8')) as {
    projectId: string;
    generation: string;
  };
  writeEarlierMarker(earlier, { ...marker, projectId: brainId, generation });
  rmSync(stateRoot, { recursive: true });
  if (importRecord === 'removed')
    rmSync(join(smokeUserHomeDir(profile.tmpHome, TARGET), 'imports'), {
      recursive: true,
      force: true,
    });
  forgetSavedWindows(profile);
  return { projectId: brainId, generation };
}

async function relaunchAfterUpdate(
  profile: SeededBrainProfile,
  captureStderrFor: SmokeFixtures['captureStderrFor'],
): Promise<Page> {
  const app = await launchOnSeededProfile(profile, {
    onLaunch: (launched) =>
      captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: profile.cleanupDirs }),
  });
  return waitForWindowByMode(app, 'main');
}

async function expectBrainShownWithItsMarkerMoved(
  page: Page,
  profile: SeededBrainProfile,
  identity: { readonly projectId: string; readonly generation: string },
) {
  await openBrainDocument(page, SEEDED_NOTE);
  await expect(editorBody(page)).toContainText(SEEDED_PROSE, { timeout: 30_000 });
  const { current, earlier } = markerPaths(profile);
  const marker: unknown = JSON.parse(readFileSync(current, 'utf8'));
  expect(marker).toMatchObject(identity);
  expect(marker).not.toHaveProperty('conversion');
  expect(existsSync(earlier)).toBe(false);
}

test.describe('Restoring a brain’s window at start', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('a brain’s window open at quit comes back on that brain at the next start', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const profile = seedBrainProfile('restore-brain');
    const first = await launchOnSeededProfile(profile, {
      onLaunch: (launched) =>
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: [] }),
    });
    const brainId = await showBrainThenQuit(first, profile);

    const restored = await relaunchOnRestoredWindow(profile, captureStderrFor, brainId);
    await openBrainDocument(restored, SEEDED_NOTE);
    await expect(editorBody(restored)).toContainText(SEEDED_PROSE, { timeout: 30_000 });
  });

  test('a restored window whose brain’s database is gone says the brain isn’t on this computer and drops it from recent brains', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const profile = seedBrainProfile('restore-missing-db');
    const first = await launchOnSeededProfile(profile, {
      onLaunch: (launched) =>
        captureStderrFor(launched, { home: profile.tmpHome, cleanupDirs: [] }),
    });
    const brainId = await showBrainThenQuit(first, profile);
    expect(await stopBackgroundHosts([profile.tmpHome], 'quit')).toEqual([]);
    expect(await reapDetachedServers([profile.projectDir, profile.tmpHome])).toEqual([]);

    const databases = brainDatabases(profile.tmpHome);
    expect(databases).toEqual([expect.stringContaining(brainId)]);
    for (const database of databases) rmSync(database);
    expect(brainDatabases(profile.tmpHome)).toEqual([]);

    const restored = await relaunchOnRestoredWindow(profile, captureStderrFor, brainId);
    await expect(
      restored.getByRole('heading', { name: "This brain isn't on this computer" }),
    ).toBeVisible({ timeout: 60_000 });
    await expect(restored.getByRole('button', { name: 'Go to Home' })).toBeVisible();
    expect(await recentDeviceBrains(restored)).not.toContain(brainId);
    expect(brainDatabases(profile.tmpHome)).toEqual([]);
  });

  test.describe('after an update from an earlier Cloud release', () => {
    test.skip(!CLOUD_PRODUCT, 'Only the Cloud app keeps a brain’s marker outside its folder.');

    test('a brain opens on its page at the next start', async ({ captureStderrFor }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const profile = seedBrainProfile('earlier-marker-start');
      const first = await launchForFirstOpen(profile, captureStderrFor);
      const brainId = await showBrainThenQuit(first, profile);
      expect(await stopBackgroundHosts([profile.tmpHome], 'quit')).toEqual([]);
      expect(await reapDetachedServers([profile.projectDir, profile.tmpHome])).toEqual([]);
      const identity = leaveAnEarlierReleaseState(profile, 'removed');

      const page = await relaunchAfterUpdate(profile, captureStderrFor);
      await expect.poll(() => localBrainShownAt(page.url()), { timeout: 30_000 }).toBe(brainId);
      await expectBrainShownWithItsMarkerMoved(page, profile, identity);
    });

    test('opening a brain’s folder shows the same brain', async ({ captureStderrFor }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const profile = seedBrainProfile('earlier-marker-folder');
      const first = await launchForFirstOpen(profile, captureStderrFor);
      const brainId = await showBrainThenQuit(first, profile);
      expect(await stopBackgroundHosts([profile.tmpHome], 'quit')).toEqual([]);
      expect(await reapDetachedServers([profile.projectDir, profile.tmpHome])).toEqual([]);
      const identity = leaveAnEarlierReleaseState(profile, 'removed');

      const page = await relaunchAfterUpdate(profile, captureStderrFor);
      const opened = await openFolderInWindow(page, profile.projectDir, SEEDED_NOTE);
      expect(opened.brainId).toBe(brainId);
      await expectBrainShownWithItsMarkerMoved(page, profile, identity);
    });

    test('opening a brain’s folder that still has its import record shows the same brain', async ({
      captureStderrFor,
    }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const profile = seedBrainProfile('earlier-marker-record');
      const first = await launchForFirstOpen(profile, captureStderrFor);
      const brainId = await showBrainThenQuit(first, profile);
      expect(await stopBackgroundHosts([profile.tmpHome], 'quit')).toEqual([]);
      expect(await reapDetachedServers([profile.projectDir, profile.tmpHome])).toEqual([]);
      const identity = leaveAnEarlierReleaseState(profile, 'kept');

      const page = await relaunchAfterUpdate(profile, captureStderrFor);
      const opened = await openFolderInWindow(page, profile.projectDir, SEEDED_NOTE);
      expect(opened.brainId).toBe(brainId);
      await expectBrainShownWithItsMarkerMoved(page, profile, identity);
    });

    test('a Cloud link in a folder’s earlier marker is ignored, and the brain opens', async ({
      captureStderrFor,
    }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const profile = seedBrainProfile('earlier-marker-link');
      const first = await launchForFirstOpen(profile, captureStderrFor);
      const brainId = await showBrainThenQuit(first, profile);
      expect(await stopBackgroundHosts([profile.tmpHome], 'quit')).toEqual([]);
      expect(await reapDetachedServers([profile.projectDir, profile.tmpHome])).toEqual([]);
      const identity = leaveAnEarlierReleaseState(profile, 'removed', {
        formatVersion: 2,
        conversion: {
          state: 'converted',
          projectUrl: 'https://cloud.example.test/brains/from-the-folder',
          cloudProjectId: randomUUID(),
          attemptId: 'attempt-from-the-folder',
          at: '2026-11-01T00:00:00.000Z',
        },
      });

      const page = await relaunchAfterUpdate(profile, captureStderrFor);
      const opened = await openFolderInWindow(page, profile.projectDir, SEEDED_NOTE);
      expect(opened.brainId).toBe(brainId);
      await expectBrainShownWithItsMarkerMoved(page, profile, identity);
    });

    test('an earlier marker for another brain is set aside, and the folder’s brain opens', async ({
      captureStderrFor,
    }) => {
      test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
      const profile = seedBrainProfile('earlier-marker-other');
      const first = await launchForFirstOpen(profile, captureStderrFor);
      const brainId = await showBrainThenQuit(first, profile);
      expect(await stopBackgroundHosts([profile.tmpHome], 'quit')).toEqual([]);
      expect(await reapDetachedServers([profile.projectDir, profile.tmpHome])).toEqual([]);
      const { earlier } = markerPaths(profile);
      const other = { formatVersion: 1, projectId: randomUUID(), generation: randomUUID() };
      writeEarlierMarker(earlier, other);
      forgetSavedWindows(profile);

      const page = await relaunchAfterUpdate(profile, captureStderrFor);
      const opened = await openFolderInWindow(page, profile.projectDir, SEEDED_NOTE);
      expect(opened.brainId).toBe(brainId);
      expect(existsSync(earlier)).toBe(false);
      const setAside = earlier.replace(/\.json$/, `.orphaned-${other.projectId}.json`);
      expect(JSON.parse(readFileSync(setAside, 'utf8'))).toEqual(other);
    });
  });
});
