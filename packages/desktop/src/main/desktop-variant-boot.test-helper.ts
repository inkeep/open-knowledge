import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DesktopProductName, InstalledDesktopProductName } from '@inkeep/openknowledge-core';
import { startAtLoginArgument } from './background/login/start-at-login.ts';
import type { runBootstrap } from './bootstrap.ts';
import {
  createRecursiveProxy,
  parseMainImports,
  registerMainImportFacades,
} from './main-facade-loader.test-helper.ts';

declare global {
  var __OK_DESKTOP_VARIANT__: import('../shared/desktop-variant.ts').DesktopVariantName | undefined;
}

export interface VariantBootObservation {
  readonly variant: InstalledDesktopProductName;
  readonly agentHostCreated: boolean;
  readonly personalSettingsHasDeviceAuthority: boolean | null;
  readonly backgroundHostChannel: DesktopProductName | null;
  readonly receiveIconQuitsCalled: boolean;
  readonly protocolScheme: string | null;
  readonly protocolCloudProjects: boolean | null;
  readonly shellWindowMainInstalled: boolean;
  readonly landingInstalled: boolean;
}

export async function runDesktopVariantBoot(
  variant: InstalledDesktopProductName,
  home: string,
): Promise<VariantBootObservation> {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  globalThis.__OK_DESKTOP_VARIANT__ = variant;
  if (variant === 'oss') {
    const { compile } = await import('@inkeep/openknowledge-core/desktop-build');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const build = compile('self', {
      command: 'build',
      purpose: 'local',
      sourceVersion: '1.0.0',
      buildId: 'a'.repeat(64),
    });
    if (build.kind !== 'checked') throw new Error(build.message);
    mkdirSync(join(home, 'resources'));
    writeFileSync(join(home, 'resources', 'desktop-build.json'), build.bytes);
    Object.assign(globalThis, { __OK_UPDATE_ELIGIBILITY__: build.manifest.updates });
    process.env.OPENKNOWLEDGE_CHANNEL = 'oss';
  }
  const indexPath = join(root, 'packages/desktop/src/main/index.ts');
  globalThis.__dirname = dirname(indexPath);
  Object.assign(process, { resourcesPath: join(home, 'resources') });
  const { DESKTOP_PRODUCTS } = await import('../../../core/src/constants/product.ts');
  const coreServer = await import('../../../core/src/server.ts');
  const stageRoots = await import('../../../daemon/src/bindings/staging-roots.ts');
  const { appHostLaunchFor, hostEnvWithCloudOrigin } = await import(
    './background/client/app-host.ts'
  );
  const bootstrap = Promise.withResolvers<Parameters<typeof runBootstrap>[0]>();
  const scheduled: Promise<unknown>[] = [];

  let agentHostCreated = false;
  let personalSettingsHasDeviceAuthority: boolean | null = null;
  let backgroundHostChannel: DesktopProductName | null = null;
  let receiveIconQuitsCalled = false;
  let protocolScheme: string | null = null;
  let protocolCloudBrains: boolean | null = null;
  let shellWindowMainInstalled = false;
  let landingInstalled = false;

  const proxy = createRecursiveProxy();

  const app = new EventEmitter();
  Object.assign(app, {
    isPackaged: true,
    commandLine: { hasSwitch: () => false, appendSwitch() {} },
    getPath: (n: string) => (n === 'exe' ? process.execPath : join(home, 'app-paths', n)),
    getVersion: () => '1.0.0',
    getName: () => DESKTOP_PRODUCTS[variant].productName,
    getLocale: () => 'en-US',
    requestSingleInstanceLock: () => true,
    whenReady: () =>
      new Proxy(Promise.resolve(), {
        get(target, property) {
          if (property === 'then')
            return (...args: Parameters<typeof target.then>) => {
              const work = target.then(...args);
              scheduled.push(work);
              return work;
            };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    setName() {},
    quit() {},
    setAboutPanelOptions() {},
    setPath() {},
    setAppLogsPath() {},
    isAccessibilitySupportEnabled: () => false,
    getGPUFeatureStatus: () => ({}),
    getAppMetrics: () => [],
    enableSandbox() {},
    disableHardwareAcceleration() {},
    setDesktopName() {},
    getLoginItemSettings: () => ({ openAtLogin: false }),
  });
  const appProxy = new Proxy(app, {
    get(t, p) {
      const v = Reflect.get(t, p);
      return v === undefined ? proxy : typeof v === 'function' ? v.bind(t) : v;
    },
  });
  class BrowserWindow extends EventEmitter {
    static getAllWindows() {
      return [];
    }
    static getFocusedWindow() {
      return null;
    }
    static fromWebContents() {
      return null;
    }
    static fromId() {
      return null;
    }
  }
  const ipcMain = {
    handle() {},
    removeHandler() {},
    on() {},
  };
  const electron = { app: appProxy, BrowserWindow, ipcMain, nativeTheme: new EventEmitter() };

  const importFacades = new Map<string, Record<string, unknown>>();
  const keep = new Set([
    '../shared/ipc-handler.ts',
    './ipc-handlers.ts',
    '../shared/desktop-variant.ts',
    './dev-channel.ts',
    './state-store.ts',
    './resolve-detached-spawn-args.ts',
    './app-windows/renderer-dev-url.ts',
  ]);
  for (const { spec, names } of await parseMainImports(indexPath)) {
    if (spec.startsWith('node:')) continue;
    if (keep.has(spec)) continue;
    const values: Record<string, unknown> = Object.fromEntries(
      names.map(([name]) => [name, proxy]),
    );
    if (spec === 'electron')
      for (const [name] of names)
        values[name] = (electron as Record<string, unknown>)[name] ?? proxy;
    if (spec === '@inkeep/openknowledge-daemon/bindings')
      values.STAGING_ROOTS_DIR = stageRoots.STAGING_ROOTS_DIR;
    if (spec === './local-dev.ts') values.localDesktopIsolation = () => ({ isolated: false });
    if (spec === './instance-isolation.ts')
      Object.assign(values, {
        deriveInstanceUserDataDir: () => null,
        updaterFeedOverrideUserDataDir: () => null,
      });
    if (spec === './instance-identity.ts')
      Object.assign(values, {
        resolveInstanceLabel: () => null,
        resolveWindowInstanceLabels: () => ({ title: null }),
      });
    if (spec === './auto-instance.ts')
      values.resolveEffectiveInstanceName = () => ({ name: null, source: null });
    if (spec === './driver-boot-smoke.ts') values.isDriverBootSmokeMode = () => false;
    if (spec === './agents/agent-host.ts')
      values.createAgentHost = () => {
        agentHostCreated = true;
        return proxy;
      };
    if (spec === './desktop-personal-settings.ts')
      values.createDesktopPersonalSettings = (deps: { readonly hasDeviceAuthority: boolean }) => {
        personalSettingsHasDeviceAuthority = deps.hasDeviceAuthority;
        return proxy;
      };
    if (spec === './background/client/app-host.ts')
      Object.assign(values, {
        appHostLaunchFor,
        hostEnvWithCloudOrigin,
        reopenBackgroundUiOnAppFocus() {},
        startCloudBackgroundHost: (deps: {
          readonly launch: { readonly channel: DesktopProductName };
        }) => {
          backgroundHostChannel = deps.launch.channel;
          return {
            attached: Promise.resolve({
              kind: 'service',
              service: variant === 'oss' ? { kind: 'device' } : undefined,
            }),
            activeService: () => (variant === 'oss' ? { kind: 'device' } : undefined),
            frontDoor: {
              ensure: async () => false,
              accountStatus: async () => ({ status: 'signed-out' }),
              close: async () => undefined,
            },
            folderBindings: proxy,
            stagingRoots: proxy,
            stagingBase: join(home, 'staging'),
            ensureUi: async () => undefined,
            showIcon: () => false,
            onStatus: () => () => undefined,
            onPersonalSettingsChanged: () => () => undefined,
            status: () => 'running',
            ask: async () => null,
            close() {},
          };
        },
      });
    if (spec === './background/login/start-at-login.ts')
      values.startAtLoginArgument = startAtLoginArgument;
    if (spec === './background/tray/tray-mode.ts')
      Object.assign(values, {
        isBackgroundTrayMode: () => false,
      });
    if (spec === './background/client/icon-quit.ts')
      Object.assign(values, {
        iconAskedToQuit: () => false,
        receiveIconQuits: () => {
          receiveIconQuitsCalled = true;
        },
      });
    if (spec === './url-scheme.ts')
      values.registerProtocolHandler = (deps: {
        readonly protocolScheme?: string;
        readonly cloudProjects?: boolean;
      }) => {
        protocolScheme = deps.protocolScheme ?? null;
        protocolCloudBrains = deps.cloudProjects ?? null;
        return proxy;
      };
    if (spec === './window-states/install.ts')
      values.installShellWindowMain = () => {
        shellWindowMainInstalled = true;
        return {
          states: {
            onChange: () => () => undefined,
            onBrainShown: () => () => undefined,
            window: () => undefined,
            windows: () => [],
            showing: () => [],
          },
          mainEndpoint: {
            current: () => null,
            subscribe: () => () => undefined,
          },
          statusForWindows: () => 'running',
          onStatusForWindows: () => () => undefined,
          locateBrainFolder: async () => null,
          startBrainByFolder() {},
          shownBrainFolder: () => null,
          brainFolder: () => null,
          dispose() {},
        };
      };
    if (spec === './landing/install.ts')
      values.installLanding = () => {
        landingInstalled = true;
        return proxy;
      };
    if (spec === './endpoint-client/account-read.ts')
      values.createAccountRead = () => ({
        current: () => ({ status: 'unknown' }),
        onChange: () => () => undefined,
        accountChanged() {},
      });
    if (spec === './bootstrap.ts')
      values.runBootstrap = async (options: Parameters<typeof runBootstrap>[0]) => {
        bootstrap.resolve(options);
        await new Promise(() => {});
      };
    if (spec === '@inkeep/openknowledge-core/server')
      for (const [name] of names)
        if ((coreServer as Record<string, unknown>)[name] !== undefined)
          values[name] = (coreServer as Record<string, unknown>)[name];
    if (spec === './cloud/agent-sign-in.ts')
      Object.assign(values, {
        configuredCloudOrigin: () =>
          variant === 'oss' ? undefined : 'https://app.openknowledge.example',
        createAgentSignIn: () => proxy,
        hostedCloudRelease: async () => null,
        launcherAccountOrigin: () => 'https://app.openknowledge.example',
      });
    if (spec === './main-i18n.ts')
      values.createMenuTranslator = () => ({ t: (s: string) => s, locale: 'en' });
    if (spec === '@inkeep/openknowledge-core')
      Object.assign(values, {
        AGENTS_SKILLS_ROOT: '.agents/skills',
        DESKTOP_PRODUCTS,
        TERMINAL_CLIS: [],
        USER_SKILL_HOSTS: [],
        RETIRED_DESKTOP_ENV_VARS: [],
        findSetRetiredEnvVars: () => [],
      });
    if (spec === './cloud/slidev-toolchain.ts')
      values.slidevPluginFiles = () => ({
        manifest: join(home, 'manifest'),
        verifyScript: join(home, 'verify'),
      });
    importFacades.set(spec, values);
  }

  const hook = registerMainImportFacades({
    indexPath,
    scheme: 'variant-boot-facade',
    globalKey: '__variantBootFacades',
    facades: importFacades,
  });

  try {
    await import('./index.ts');
    const options = await Promise.race([
      bootstrap.promise,
      ...scheduled.map((work) =>
        work.then(() => {
          throw new Error('Main boot completed without the bootstrap seam');
        }),
      ),
    ]);
    options.publishAppState(options.loadAppState());
    await options.registerIpcHandlers();
    return {
      variant,
      agentHostCreated,
      personalSettingsHasDeviceAuthority,
      backgroundHostChannel,
      receiveIconQuitsCalled,
      protocolScheme,
      protocolCloudProjects: protocolCloudBrains,
      shellWindowMainInstalled,
      landingInstalled,
    };
  } finally {
    hook.deregister();
  }
}
