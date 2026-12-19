import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { backgroundHostPaths } from '@inkeep/openknowledge-core/server';
import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { bootAutoUpdater } from '../../src/main/auto-updater.ts';
import {
  type CloudBackgroundHost,
  startCloudBackgroundHost,
} from '../../src/main/background/client/app-host.ts';
import type { DetachedLaunchRequest } from '../../src/main/background/client/detached-launch.ts';
import { runBootstrap } from '../../src/main/bootstrap.ts';
import { createDesktopPersonalSettings } from '../../src/main/desktop-personal-settings.ts';
import { buildMenuTemplate, type MenuDeps } from '../../src/main/menu.ts';
import { emptyState } from '../../src/main/state-store.ts';
import { FakeUpdater } from '../integration/update-settings.test-helper.ts';

interface CallTrace {
  step: string;
  args?: unknown;
}

function makeTracingDeps(overrides?: {
  appStateOverride?: Partial<ReturnType<typeof emptyState>>;
  schemaCompatStatus?: 'ok' | 'incompatible';
}) {
  const calls: CallTrace[] = [];
  const warns: Array<{ msg: string; obj?: unknown }> = [];
  const baseState = { ...emptyState(), ...overrides?.appStateOverride };

  return {
    calls,
    warns,
    deps: {
      loadAppState: () => {
        calls.push({ step: 'loadAppState' });
        return baseState;
      },
      evaluateSchemaCompatibility: (
        state: typeof baseState,
        maxSupported: number,
        currentBuild: string,
      ) => {
        calls.push({
          step: 'evaluateSchemaCompatibility',
          args: { schemaVersion: state.schemaVersion, maxSupported, currentBuild },
        });
        if (overrides?.schemaCompatStatus === 'incompatible') {
          return {
            status: 'incompatible' as const,
            diagnostic: {
              currentBuild,
              persistedSchemaVersion: state.schemaVersion,
              maxSupported,
            },
          };
        }
        return { status: 'ok' as const };
      },
      publishAppState: (state: typeof baseState) => {
        calls.push({ step: 'publishAppState', args: { appState: state } });
      },
      registerIpcHandlers: () => {
        calls.push({ step: 'registerIpcHandlers' });
      },
      startPersonalSettings: () => {
        calls.push({ step: 'startPersonalSettings' });
      },
      refreshApplicationMenu: () => {
        calls.push({ step: 'refreshApplicationMenu' });
      },
      installDockIcon: () => {
        calls.push({ step: 'installDockIcon' });
      },
      log: {
        warn: (msg: string, obj?: unknown) => {
          warns.push({ msg, obj });
        },
      },
      appVersion: '0.99.0',
      maxSupportedSchemaVersion: 1,
    },
    loadedState: baseState,
  };
}

describe('runBootstrap order-of-operations', () => {
  test('publishes loaded appState before IPC handlers register', async () => {
    const { calls, deps, loadedState } = makeTracingDeps({
      appStateOverride: { relaunchedForUpdate: true },
    });
    expect(loadedState).not.toEqual(emptyState());
    await runBootstrap(deps);

    const publication = calls.find((c) => c.step === 'publishAppState');
    const publicationIdx = calls.findIndex((c) => c.step === 'publishAppState');
    const ipcIdx = calls.findIndex((c) => c.step === 'registerIpcHandlers');
    expect(publicationIdx).toBeGreaterThanOrEqual(0);
    expect(ipcIdx).toBeGreaterThanOrEqual(0);
    expect(publicationIdx).toBeLessThan(ipcIdx);
    expect(publication?.args).toEqual({ appState: loadedState });
  });

  test('IPC handlers register before personal settings are applied', async () => {
    const { calls, deps } = makeTracingDeps();
    await runBootstrap(deps);

    const ipcIdx = calls.findIndex((c) => c.step === 'registerIpcHandlers');
    const themeIdx = calls.findIndex((c) => c.step === 'startPersonalSettings');
    expect(ipcIdx).toBeGreaterThanOrEqual(0);
    expect(themeIdx).toBeGreaterThanOrEqual(0);
    expect(ipcIdx).toBeLessThan(themeIdx);
  });

  test('personal settings apply exactly once, before the menu is built', async () => {
    const { calls, deps } = makeTracingDeps();
    const home = mkdtempSync(join(tmpdir(), 'ok-boot-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    mkdirSync(paths.stateRoot, { recursive: true });
    writeFileSync(
      join(paths.stateRoot, 'settings.yml'),
      'appearance:\n  theme: dark\n  language: fr\nspelling:\n  checkWhileTyping: false\n  languages: [vi, en-US]\nupdates:\n  mode: manual\n',
    );
    const menuReadings: unknown[] = [];
    const buildMenu = () => {
      const menu = buildMenuTemplate({
        appName: 'OpenKnowledge',
        showDevToolsMenu: false,
        terminalCapable: false,
        dialog: {} as MenuDeps['dialog'],
        errorDialogParent: () => null,
        openExternalUrl() {},
        onZoom() {},
        spellCheckEnabled: settings.read('spelling.checkWhileTyping').value,
      });
      const edit = menu.find((item) => item.label === 'Edit');
      const rows = edit?.submenu as MenuItemConstructorOptions[];
      const check = rows.find((item) => item.label === 'Check spelling while typing');
      menuReadings.push({
        checked: check?.checked,
        updateMode: settings.read('updates.mode').answeredEntry?.value,
        languages: settings.read('spelling.languages').value,
      });
    };
    const settings = createDesktopPersonalSettings({
      paths,
      translate: (text) => text,
      hasDeviceAuthority: true,
      applySpelling: (enabled, change) =>
        calls.push({ step: 'spelling', args: { enabled, change } }),
      refreshMenu: deps.refreshApplicationMenu,
      applyTheme: (theme) => calls.push({ step: 'theme', args: theme }),
      applyLanguage: (language) => {
        calls.push({ step: 'language', args: language });
        buildMenu();
      },
    });
    await runBootstrap({ ...deps, startPersonalSettings: () => settings.start() });
    expect(calls.slice(3)).toEqual([
      { step: 'registerIpcHandlers' },
      {
        step: 'spelling',
        args: { enabled: false, change: { kind: 'set', languages: ['vi', 'en-US'] } },
      },
      { step: 'theme', args: 'dark' },
      { step: 'language', args: 'fr' },
      { step: 'refreshApplicationMenu' },
      { step: 'installDockIcon' },
    ]);
    expect(menuReadings[0]).toEqual({
      checked: false,
      languages: ['vi', 'en-US'],
      updateMode: 'manual',
    });
    writeFileSync(join(paths.stateRoot, 'settings.yml'), 'updates: {mode: automatic}');
    const updater = new FakeUpdater();
    const handle = await bootAutoUpdater(async () => ({ autoUpdater: updater }), {
      personalSettings: settings,
      ipcMain: { handle() {}, removeHandler() {} },
      readState: () => deps.loadAppState(),
      writeState() {},
      getPrimaryWindow: () => null,
      getAppVersion: () => deps.appVersion,
      isPackaged: true,
      platform: 'win32',
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    });
    expect(handle).not.toBeNull();
    onTestFinished(() => handle?.destroy());
    expect(updater.autoInstallOnAppQuit).toBe(false);
    expect(updater.checkForUpdates).not.toHaveBeenCalled();
    expect(settings.current()).toEqual({ theme: 'dark', language: 'fr' });
  });

  test('runBootstrap does not invoke any window-creation surface', async () => {
    const { calls, deps } = makeTracingDeps();
    await runBootstrap(deps);

    const allowedSteps = new Set([
      'loadAppState',
      'evaluateSchemaCompatibility',
      'publishAppState',
      'registerIpcHandlers',
      'startPersonalSettings',
      'refreshApplicationMenu',
      'installDockIcon',
    ]);
    for (const c of calls) {
      expect(allowedSteps.has(c.step)).toBe(true);
    }
  });

  test('full call sequence matches documented boot-order contract', async () => {
    const { calls, deps } = makeTracingDeps();
    await runBootstrap(deps);

    expect(calls.map((c) => c.step)).toEqual([
      'loadAppState',
      'evaluateSchemaCompatibility',
      'publishAppState',
      'registerIpcHandlers',
      'startPersonalSettings',
      'refreshApplicationMenu',
      'installDockIcon',
    ]);
  });

  test('publishes the loaded state with its persisted cloudFolders before IPC handlers register', async () => {
    const cloudFolders = [{ projectUrl: 'https://cloud.example/projects/p', folder: '/tmp/wine' }];
    const { calls, deps } = makeTracingDeps({ appStateOverride: { cloudFolders } });
    await runBootstrap(deps);

    const steps = calls.map((c) => c.step);
    const ipcIdx = steps.indexOf('registerIpcHandlers');
    const published = calls.slice(0, ipcIdx).filter((c) => c.step === 'publishAppState');
    expect(ipcIdx).toBeGreaterThanOrEqual(0);
    expect(published.at(-1)?.args).toMatchObject({ appState: { cloudFolders } });
  });
});

describe('runBootstrap return shape', () => {
  test('returns a null diagnostic on the happy path', async () => {
    const { deps } = makeTracingDeps();
    const result = await runBootstrap(deps);
    expect(result.pendingSchemaIncompatibility).toBeNull();
  });

  test('returns the schema diagnostic when persisted schema is too new', async () => {
    const { warns, deps } = makeTracingDeps({
      appStateOverride: { schemaVersion: 99 },
      schemaCompatStatus: 'incompatible',
    });
    const result = await runBootstrap(deps);
    expect(result.pendingSchemaIncompatibility).toEqual({
      currentBuild: '0.99.0',
      persistedSchemaVersion: 99,
      maxSupported: 1,
    });
    expect(warns.some((w) => w.msg.includes('schemaVersion'))).toBe(true);
  });
});

describe('the Cloud background host the boot starts', () => {
  test.each([true, false])(
    'with the icon setting stored as %s and nothing serving, the app started on Linux opens no tray and checks no icon while its retry finds no background process',
    async (on) => {
      const { deps } = makeTracingDeps();
      const home = mkdtempSync(join(tmpdir(), 'ok-boot-icon-'));
      const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
      mkdirSync(paths.stateRoot, { recursive: true });
      writeFileSync(join(paths.stateRoot, 'settings.yml'), `background:\n  showIcon: ${on}\n`);
      const settings = createDesktopPersonalSettings({
        paths,
        translate: (text) => text,
        hasDeviceAuthority: true,
        applySpelling: () => undefined,
        refreshMenu: () => undefined,
        applyTheme: () => undefined,
        applyLanguage: () => undefined,
      });
      const execPath = join(home, 'OpenKnowledge Cloud');
      const requests: DetachedLaunchRequest[] = [];
      const atStart: unknown[] = [];
      let host: CloudBackgroundHost | undefined;
      onTestFinished(() => {
        host?.close();
        rmSync(home, { recursive: true, force: true });
      });
      await runBootstrap({
        ...deps,
        registerIpcHandlers: () => {
          host = startCloudBackgroundHost({
            home,
            version: 'test',
            launch: {
              platform: 'linux',
              isPackaged: true,
              channel: 'cloud',
              execPath,
              cliMjsPath: '/x/cli.mjs',
              env: { PATH: '/usr/bin' },
            },
            forkDetachedLauncher: () => ({
              once: () => undefined,
              postMessage: (request) => requests.push(request),
              kill: () => true,
            }),
            showItemInFolder: () => undefined,
            iconSetting: settings.iconSetting,
            answers: {
              promptFolder: async () => null,
              confirmSeedFolder: async () => false,
              updateFromCli: async () => null,
            },
            appBindings: () => [],
            mirrorBindings: () => undefined,
            currentPrincipal: () => null,
            logger: {
              info: (fields: unknown, message: string) => {
                if (message === 'the app checked the menu bar app or tray at its start')
                  atStart.push(fields);
              },
              warn: () => undefined,
              error: () => undefined,
            },
            startWaitMs: 0,
            reconnectMs: 50,
          });
        },
        startPersonalSettings: () => settings.start(),
      });
      await expect.poll(() => settings.iconSetting.read()).toBe(on);
      await expect
        .poll(() => requests.filter((request) => request.args.includes('host')).length)
        .toBeGreaterThan(1);
      expect(atStart).toEqual([]);
      expect(
        requests.filter(
          (request) => request.file === execPath && request.args.includes('--background'),
        ),
      ).toEqual([]);
    },
  );
});
