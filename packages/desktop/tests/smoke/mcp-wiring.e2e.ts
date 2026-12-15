import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyMcpLauncherEntry } from '@inkeep/openknowledge-core/constants/mcp-launcher';
import type { ElectronApplication, Page } from '@playwright/test';
import { smokeDesktopProduct } from './_helpers/app-product.ts';
import { openFolderInWindow } from './_helpers/brain-window';
import { desktopLaunchOptions, resolveDesktopTarget } from './_helpers/launch-desktop';
import { launchDesktopInHome } from './_helpers/launch-in-home';
import { waitForWindowByMode } from './_helpers/launch-readiness';
import { pickedFoldersEnv } from './_helpers/local-brains';
import { mcpStatusMarkerPath as markerPath } from './_helpers/mcp-consent.ts';
import { sumOfDeclaredBoundsMs } from './_helpers/parse-timeouts';
import {
  homeEnv,
  PLATFORM_SKIP_REASON,
  PLATFORM_SUPPORTED,
  SMOKE_ENABLED,
} from './_helpers/platform-gate';
import { expect, type SmokeFixtures, test } from './_helpers/smoke-test';

const TARGET = resolveDesktopTarget();
const PRODUCT = smokeDesktopProduct(TARGET);

const WINDOWS = process.platform === 'win32';

const EXPECTED_COMMAND = WINDOWS ? 'powershell' : '/bin/sh';
const EXPECTED_FAMILY = WINDOWS ? 'windows-chain' : 'unix-chain';

function userDataDirFor(tmpHome: string): string {
  return join(tmpHome, 'electron-userdata');
}

function createTmpHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `ok-m6b-${prefix}-`));
}

function seedEditorDetectionDirs(tmpHome: string, editorHints: readonly string[]): void {
  for (const rel of editorHints) {
    mkdirSync(join(tmpHome, rel), { recursive: true });
  }
}

function readMarker(tmpHome: string): Record<string, unknown> | null {
  const p = markerPath(tmpHome);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
}

interface FirstRun {
  readonly app: ElectronApplication;
  readonly window: Page;
}

async function firstRunInWindow(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  tmpHome: string,
  brainDir?: string,
): Promise<FirstRun> {
  const app = await launchDesktopInHome(
    tmpHome,
    desktopLaunchOptions({
      target: TARGET,
      args: [`--user-data-dir=${userDataDirFor(tmpHome)}`],
      timeout: 30_000,
      mcpConsentMarker: 'spec-owned',
      env: {
        ...homeEnv(tmpHome),
        OK_M6B_FORCE: '1',
        ...(brainDir === undefined ? {} : pickedFoldersEnv(brainDir)),
      },
    }),
  );
  captureStderrFor(app, {
    home: tmpHome,
    cleanupDirs: brainDir === undefined ? [tmpHome] : [brainDir, tmpHome],
  });
  const window = await waitForWindowByMode(app, 'main');
  return { app, window };
}

async function firstRunInBrainWindow(
  captureStderrFor: SmokeFixtures['captureStderrFor'],
  tmpHome: string,
): Promise<FirstRun> {
  const brainDir = mkdtempSync(join(tmpdir(), 'ok-m6b-brain-'));
  writeFileSync(join(brainDir, 'doc.md'), '# First run\n');
  const { app, window } = await firstRunInWindow(captureStderrFor, tmpHome, brainDir);
  await openFolderInWindow(window, brainDir);
  await expect(window.getByTestId('mcp-consent-add')).toBeVisible({ timeout: 30_000 });
  return { app, window };
}

async function leaveTheTerminalCommandOut(window: Page): Promise<void> {
  const command = window.getByTestId('mcp-consent-path-checkbox');
  if (!(await command.isEnabled())) return;
  if ((await command.getAttribute('aria-checked')) === 'true') await command.click();
  await expect(command).toHaveAttribute('aria-checked', 'false');
}

async function tickConnectRow(window: Page): Promise<void> {
  const checkbox = window.getByTestId('mcp-consent-connect-checkbox');
  await checkbox.click();
  await expect(checkbox).toHaveAttribute('aria-checked', 'true');
}

test.describe('M6b first-launch MCP-wiring smoke (US-010)', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);
  test.skip(!TARGET.exists, TARGET.missingReason);

  test('Finish with the AI tools row ticked writes the first-run marker and a chain MCP entry in the Claude config', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = createTmpHome('happy');
    seedEditorDetectionDirs(tmpHome, ['.claude']);
    const { window } = await firstRunInBrainWindow(captureStderrFor, tmpHome);

    await leaveTheTerminalCommandOut(window);
    await tickConnectRow(window);
    await window.getByTestId('mcp-consent-add').click();

    await expect
      .poll(() => readMarker(tmpHome), {
        timeout: 15_000,
        message: 'marker not written within 15s of Finish',
      })
      .not.toBeNull();

    const marker = readMarker(tmpHome);
    expect(marker).toMatchObject({ configured: true });
    expect(marker).toHaveProperty('configuredAt');
    expect((marker as { editors: string[] }).editors).toContain('claude');

    const claudeConfigPath = join(tmpHome, '.claude.json');
    expect(existsSync(claudeConfigPath)).toBe(true);
    const claudeConfig = JSON.parse(readFileSync(claudeConfigPath, 'utf8')) as {
      mcpServers?: Record<string, { command?: string; args?: string[] }>;
    };
    const okEntry = claudeConfig.mcpServers?.[PRODUCT.mcpServerName];
    expect(okEntry).toBeDefined();
    expect(okEntry?.command).toBe(EXPECTED_COMMAND);
    expect(classifyMcpLauncherEntry(okEntry, undefined, PRODUCT.mcpChainTag)).toMatchObject({
      kind: 'recognized',
      disposition: 'keep',
      descriptor: { envelope: 'split-command-args', family: EXPECTED_FAMILY, knowledge: 'known' },
    });
  });

  test('a startup PATH toast in the notification tray leaves Finish on the first-run dialog clickable', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = createTmpHome('toast-position');
    seedEditorDetectionDirs(tmpHome, ['.claude']);
    const { app, window } = await firstRunInBrainWindow(captureStderrFor, tmpHome);
    await leaveTheTerminalCommandOut(window);

    await app.evaluate(
      ({ BrowserWindow }, payload) => {
        for (const w of BrowserWindow.getAllWindows()) {
          w.webContents.send('ok:onboarding:toast', payload);
        }
      },
      {
        kind: 'startup-reclaim',
        path: { status: 'installed', summary: 'Added openknowledge to your PATH' },
      },
    );

    await expect(
      window
        .getByRole('region', { name: 'Notifications', exact: true })
        .getByRole('dialog', { name: 'Added openknowledge to your PATH' }),
    ).toBeVisible();

    await window.getByTestId('mcp-consent-add').click();
    await expect
      .poll(() => readMarker(tmpHome), {
        timeout: 15_000,
        message: 'marker not written after Finish with the startup toast present',
      })
      .not.toBeNull();
  });

  test('Escape on the first-run dialog on Home records the skip and writes no editor config', async ({
    captureStderrFor,
  }) => {
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = createTmpHome('skip');
    seedEditorDetectionDirs(tmpHome, ['.claude']);
    const { window } = await firstRunInWindow(captureStderrFor, tmpHome);
    await expect
      .poll(() => new URL(window.url()).pathname, { timeout: 30_000 })
      .toMatch(/^\/this-device\/?$/);
    await expect(window.getByTestId('mcp-consent-add')).toBeVisible({ timeout: 30_000 });

    await window.keyboard.press('Escape');

    await expect
      .poll(() => readMarker(tmpHome), {
        timeout: 15_000,
        message: 'skip marker not written within 15s of dismissing the dialog',
      })
      .not.toBeNull();

    const marker = readMarker(tmpHome);
    expect(marker).toMatchObject({ configured: false });
    expect(marker).toHaveProperty('skippedAt');

    expect(existsSync(join(tmpHome, '.claude.json'))).toBe(false);
    expect(existsSync(join(tmpHome, '.cursor', 'mcp.json'))).toBe(false);
  });

  test('a Finish whose Cursor config cannot be written keeps the Claude config and leaves no marker', async ({
    captureStderrFor,
  }) => {
    test.skip(WINDOWS, 'chmod-based read-only-directory injection is POSIX-only.');
    test.setTimeout(sumOfDeclaredBoundsMs(test.info()));
    const tmpHome = createTmpHome('partial');
    seedEditorDetectionDirs(tmpHome, ['.claude', '.cursor']);
    const cursorDir = join(tmpHome, '.cursor');
    chmodSync(cursorDir, 0o444);
    try {
      const { window } = await firstRunInBrainWindow(captureStderrFor, tmpHome);
      await leaveTheTerminalCommandOut(window);
      await tickConnectRow(window);
      await window.getByTestId('mcp-consent-add').click();

      await expect
        .poll(() => existsSync(join(tmpHome, '.claude.json')), {
          timeout: 15_000,
          message: 'expected write to .claude.json after Finish (partial-failure branch)',
        })
        .toBe(true);

      expect(readMarker(tmpHome)).toBeNull();
      expect(existsSync(join(tmpHome, '.cursor', 'mcp.json'))).toBe(false);
    } finally {
      chmodSync(cursorDir, 0o755);
    }
  });
});
