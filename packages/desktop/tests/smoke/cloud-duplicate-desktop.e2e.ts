import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALL_FILE_OPS_CAPABILITIES } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication } from '@playwright/test';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import { userDataDirFor } from './_helpers/platform-gate';
import { expect, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const SMOKE_ENABLED = process.env.OK_DESKTOP_E2E_SMOKE === '1';

function launchInHome(tmpHome: string, brainDir: string): Promise<ElectronApplication> {
  return launchDesktopInHome(
    tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
      timeout: 30_000,
      env: pickedFoldersEnv(brainDir),
    }),
  );
}

interface NativeMenuItemShape {
  label: string;
  enabled: boolean;
}

async function readNativeDuplicate(app: ElectronApplication): Promise<NativeMenuItemShape | null> {
  return app.evaluate(({ Menu }) => {
    interface Walkable {
      label?: string;
      enabled?: boolean;
      submenu?: { items: Walkable[] };
    }
    const walk = (items: Walkable[]): NativeMenuItemShape | null => {
      for (const item of items) {
        if (typeof item.label === 'string' && /duplicate/i.test(item.label)) {
          return { label: item.label, enabled: item.enabled === true };
        }
        if (item.submenu) {
          const found = walk(item.submenu.items);
          if (found) return found;
        }
      }
      return null;
    };
    const menu = Menu.getApplicationMenu() as unknown as { items: Walkable[] } | null;
    return menu ? walk(menu.items) : null;
  });
}

async function clickNativeDuplicate(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ Menu }) => {
    interface Clickable {
      label?: string;
      click?: () => void;
      submenu?: { items: Clickable[] };
    }
    const find = (items: Clickable[]): Clickable | null => {
      for (const item of items) {
        if (item.label === 'Duplicate') return item;
        const found = item.submenu ? find(item.submenu.items) : null;
        if (found) return found;
      }
      return null;
    };
    const menu = Menu.getApplicationMenu() as unknown as { items: Clickable[] } | null;
    const duplicate = menu ? find(menu.items) : null;
    if (!duplicate?.click) throw new Error('native Duplicate leaf is missing');
    duplicate.click();
  });
}

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

test.describe.configure({ lock: '-exclusive-' });

test.describe('FR11 Duplicate retirement — desktop-only surfaces', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('the native menu Duplicate leaf greys when the renderer pushes store-owned identity, and un-greys when it is withdrawn', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));

    const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-dup-home-')));
    const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-cloud-dup-')));
    writeFileSync(join(brainDir, 'doc.md'), '# Duplicate capability probe\n\nBody.\n');

    const app = await launchInHome(tmpHome, brainDir);
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [brainDir, tmpHome] });

    const page = await waitForWindowByMode(app, 'main');
    await openFolderInWindow(page, brainDir, storedDocumentPath('doc.md'));
    await page.locator('.ProseMirror').first().waitFor({ state: 'visible', timeout: 60_000 });
    await (await app.browserWindow(page)).evaluate((win) => (win as { focus(): void }).focus());

    const nativeBefore = await readNativeDuplicate(app);
    expect(nativeBefore, 'Duplicate leaf must exist in the native menu').not.toBeNull();
    expect(nativeBefore?.enabled, 'disk-backed desktop must offer Duplicate').toBe(true);

    await page.evaluate((capabilities) => {
      window.okDesktop?.editor?.notifyServerCapabilitiesChanged?.({
        storeOwnsDocIdentity: true,
        fileOps: { ...capabilities, duplicate: false },
      });
    }, ALL_FILE_OPS_CAPABILITIES);

    await expect
      .poll(async () => (await readNativeDuplicate(app))?.enabled, { timeout: 30_000 })
      .toBe(false);

    await page.evaluate((capabilities) => {
      window.okDesktop?.editor?.notifyServerCapabilitiesChanged?.({
        storeOwnsDocIdentity: false,
        fileOps: capabilities,
      });
    }, ALL_FILE_OPS_CAPABILITIES);
    await expect
      .poll(async () => (await readNativeDuplicate(app))?.enabled, { timeout: 30_000 })
      .toBe(true);
  });

  test('File then Duplicate copies a targeted image', async ({ captureStderrFor }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));

    const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-dup-home-')));
    const brainDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-dup-')));
    writeFileSync(join(brainDir, 'doc.md'), '# Asset duplicate probe\n\nBody.\n');
    writeFileSync(join(brainDir, 'image.png'), PNG_BYTES);

    const app = await launchInHome(tmpHome, brainDir);
    captureStderrFor(app, { home: tmpHome, cleanupDirs: [brainDir, tmpHome] });

    const page = await waitForWindowByMode(app, 'main');
    await openFolderInWindow(page, brainDir);
    const sidebar = page.locator('[data-slot="sidebar-container"]');
    await sidebar.waitFor({ state: 'visible', timeout: 60_000 });
    const row = (name: string) => sidebar.getByRole('treeitem', { name, exact: true });
    await row('image.png').waitFor({ state: 'visible', timeout: 45_000 });
    await (await app.browserWindow(page)).evaluate((win) => (win as { focus(): void }).focus());

    await row('image.png').click();
    await expect.poll(() => page.evaluate(() => window.location.hash)).toContain('__asset__');
    await expect.poll(async () => (await readNativeDuplicate(app))?.enabled).toBe(true);
    await clickNativeDuplicate(app);

    await expect(row('image copy.png')).toBeVisible({ timeout: 30_000 });
    expect(readFileSync(join(brainDir, 'image copy.png'))).toEqual(PNG_BYTES);
  });
});
