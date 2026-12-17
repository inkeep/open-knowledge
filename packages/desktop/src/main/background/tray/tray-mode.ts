import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS, type InstalledDesktopProductName } from '@inkeep/openknowledge-core';
import {
  BACKGROUND_COPY,
  type BackgroundHostPaths,
  backgroundCopy,
  backgroundHostPaths,
  type ControlClient,
  createUnansweredHostRecovery,
  GATEWAY_CONFLICT,
  type GatewayOwnerFailure,
  HOLD_REQUEST,
  ICON_CLOSE_ASK,
  ICON_QUIT_ARGUMENT,
  inspectGatewayOwner,
  pinnedHostExpectation,
  QUIT_REQUEST,
  QuitReplySchema,
  type QuitRequest,
  registeredStartMs,
  watchControlLiveness,
  writeHostSafetyDiagnostic,
} from '@inkeep/openknowledge-core/server';
import { assessLockHolder, readProcessStart, verdictHoldsLock } from '@inkeep/openknowledge-server';
import {
  app,
  clipboard,
  crashReporter,
  Menu,
  type NativeImage,
  Notification,
  nativeImage,
  nativeTheme,
  powerMonitor,
  shell,
  Tray,
} from 'electron';
import { acceptSecondInstance } from '../../cloud-server-at-start.ts';
import { startLocalCrashReporter } from '../../crash-detection.ts';
import {
  type AppHostLaunch,
  directHostSpawnArgs,
  OPENED_BY_APP_ARGUMENT,
} from '../client/app-host.ts';
import { type HostLog, spawnLoggedProcess } from '../client/logged-spawn.ts';
import { answerStartAtLoginArgument, BACKGROUND_ARG } from '../login/start-at-login.ts';
import {
  createTrayHostConnector,
  parseHostStopReason,
  type TrayLaunchTrigger,
} from './host-connector.ts';
import { loadTrayImage } from './icons/load.ts';
import {
  menuIconFiles,
  menuToneColor,
  recolorBitmap,
  resolveMenuIconDir,
} from './icons/menu-icons.ts';
import { readWindowsDarkTaskbar } from './icons/taskbar-theme.ts';
import { watchStatusNotifierWatcher } from './status-notifier-watch.ts';
import { createTrayController, type TrayHandle } from './tray-controller.ts';
import { createTrayLauncher } from './tray-launcher.ts';
import { unansweredProcessPid } from './unanswered-process.ts';

export function isBackgroundTrayMode(
  argv: readonly string[],
  variant: InstalledDesktopProductName,
  platform: NodeJS.Platform,
): boolean {
  return (
    DESKTOP_PRODUCTS[variant].backgroundHost &&
    platform !== 'darwin' &&
    argv.includes(BACKGROUND_ARG)
  );
}

export function trayLaunchRefusal(facts: {
  readonly newerHost: boolean;
  readonly unverified: boolean;
  readonly stopping: boolean;
}): 'newer-host' | 'unverified' | 'stopping' | null {
  if (facts.newerHost) return 'newer-host';
  if (facts.unverified) return 'unverified';
  if (facts.stopping) return 'stopping';
  return null;
}

const TRAY_START_WAIT_MS = 20_000;

const CRASH_HANDLER_PIPE_ENV = 'CHROME_CRASHPAD_PIPE_NAME';

function startCrashHandler(paths: BackgroundHostPaths, log: HostLog): void {
  const dir = join(paths.dataDir, 'crashpad');
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    log(
      { err, dir },
      'tray could not create its crash dump folder; native crashes of the background process will leave no dump',
    );
    return;
  }
  app.setPath('crashDumps', dir);
  startLocalCrashReporter(crashReporter);
}

function expectedService(
  expected: NonNullable<AppHostLaunch['expectation']>,
): Parameters<typeof acceptSecondInstance>[0] {
  if (expected.explicitOrigin === undefined) return undefined;
  return expected.explicitOrigin === null
    ? { kind: 'device' }
    : { kind: 'configured', server: expected.explicitOrigin };
}

function withTrayCrashHandler(launch: AppHostLaunch): AppHostLaunch {
  return {
    ...launch,
    env: { ...launch.env, [CRASH_HANDLER_PIPE_ENV]: process.env[CRASH_HANDLER_PIPE_ENV] },
  };
}

function notify(title: string, body: string): void {
  if (Notification.isSupported()) new Notification({ title, body }).show();
}

export function runStartAtLoginArgument(variant: InstalledDesktopProductName, value: string): void {
  app.setPath('userData', join(app.getPath('userData'), 'start-at-login'));
  void app.whenReady().then(() => {
    const productName = DESKTOP_PRODUCTS[variant].productName;
    const answer = answerStartAtLoginArgument(value, {
      executable: process.execPath,
      productName,
      loginItems: app,
    });
    process.stdout.write(`${answer.line}\n`, () => app.exit(answer.exitCode));
  });
}

function tinted(image: NativeImage, color: string, failed: (err: unknown) => void): NativeImage {
  try {
    const result = nativeImage.createEmpty();
    for (const scaleFactor of image.getScaleFactors()) {
      const { width, height } = image.getSize(scaleFactor);
      result.addRepresentation({
        scaleFactor,
        width: Math.round(width * scaleFactor),
        height: Math.round(height * scaleFactor),
        buffer: recolorBitmap(image.toBitmap({ scaleFactor }), color),
      });
    }
    if (!result.isEmpty()) return result;
    failed(new Error('recoloring produced an empty image'));
  } catch (err) {
    failed(err);
  }
  return image;
}

function electronTray(image: NativeImage | null): TrayHandle<Menu, NativeImage> {
  const tray = new Tray(image ?? nativeImage.createEmpty());
  return {
    setImage: (next) => tray.setImage(next),
    setToolTip: (text) => tray.setToolTip(text),
    setContextMenu: (menu) => tray.setContextMenu(menu),
    popUpContextMenu: (menu) => tray.popUpContextMenu(menu),
    on: (event, listener) => {
      if (event === 'click') tray.on('click', () => listener());
      else tray.on('right-click', () => listener());
    },
    destroy: () => tray.destroy(),
  };
}

export function runBackgroundTray(options: {
  readonly variant: InstalledDesktopProductName;
  readonly launch: AppHostLaunch;
  readonly home: string;
  readonly version: string;
  readonly iconDir: string;
  readonly argv: readonly string[];
  readonly trayPresent: () => Promise<boolean>;
  readonly log: (fields: Record<string, unknown>, message: string) => void;
}): void {
  const product = DESKTOP_PRODUCTS[options.variant];
  app.setPath('userData', join(app.getPath('userData'), 'background'));
  let expected = options.launch.expectation;
  if (
    !app.requestSingleInstanceLock(
      expected?.explicitOrigin === undefined ? {} : { explicitOrigin: expected.explicitOrigin },
    ) ||
    options.argv.includes(ICON_QUIT_ARGUMENT)
  ) {
    app.quit();
    return;
  }
  app.on('window-all-closed', () => undefined);
  app.on('second-instance', (_event, argv, _cwd, data) => {
    if (
      expected &&
      !acceptSecondInstance(control?.hello.service ?? expectedService(expected), data)
    )
      return;
    if (argv.includes(ICON_QUIT_ARGUMENT)) {
      options.log({}, 'the app answered the tray’s Quit: its windows agreed, so the tray quits');
      app.quit();
      return;
    }
    tray.show();
    void connector.connect('app');
  });
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS[options.launch.channel], options.home);
  if (process.platform === 'win32') startCrashHandler(paths, options.log);
  let darkTaskbar = false;
  let control: ControlClient | null = null;
  let newerHost = false;
  let unverifiedOwner: {
    readonly pid: number;
    readonly cause: string;
    readonly diagnosticSaved: boolean;
  } | null = null;
  let diagnosticWriteFailed = false;
  let exitedHostPid: number | undefined;
  let stoppingHostPid: number | null = null;
  let refusedTrigger: TrayLaunchTrigger | null = null;

  const openApp = (args: string[]) => {
    const { ELECTRON_RUN_AS_NODE: _asNode, ...env } = process.env;
    spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    }).unref();
  };

  const tryAgain = () => {
    void connector.tryAgain();
  };

  const quit = () => {
    const client = control;
    if (client === null) {
      const pid = unansweredProcessPid(paths);
      if (pid !== null) {
        options.log(
          { hostPid: pid },
          'Quit found a background process running but not connected; not quitting',
        );
        notify(
          backgroundCopy('quitFailedTitle', { product: product.productName }),
          BACKGROUND_COPY.quitTryAgain,
        );
        return;
      }
      options.log(
        {},
        'no background process is connected; Quit asks the app, which ends the tray once its windows agree',
      );
      openApp([ICON_QUIT_ARGUMENT]);
      return;
    }
    client.request(QUIT_REQUEST, { by: 'tray' } satisfies QuitRequest).then(
      (reply) => {
        const answered = QuitReplySchema.safeParse(reply);
        if (!answered.success) {
          options.log(
            { reply },
            'the background process answered Quit in a way the tray cannot read',
          );
          return;
        }
        switch (answered.data.outcome) {
          case 'quitting':
            app.quit();
            return;
          case 'stayed':
            options.log({}, 'Quit ended: nothing stopped because the app did not agree to quit');
            return;
          case 'postponed':
            options.log({}, 'Quit postponed: folder sync has an edit it cannot save');
            notify(
              backgroundCopy('quitFailedTitle', { product: product.productName }),
              BACKGROUND_COPY.quitPostponed,
            );
            return;
          default: {
            const unhandled: never = answered.data;
            throw new Error(`unhandled Quit outcome: ${JSON.stringify(unhandled)}`);
          }
        }
      },
      (err: unknown) => {
        options.log({ err }, 'the background process did not accept Quit');
        notify(
          backgroundCopy('quitFailedTitle', { product: product.productName }),
          BACKGROUND_COPY.quitTryAgain,
        );
      },
    );
  };

  const menuIcons = new Map<string, NativeImage | null>();
  const tray = createTrayController<Menu, NativeImage>({
    platform: process.platform === 'win32' ? 'win32' : 'linux',
    productName: product.productName,
    cliCommandName: product.cliCommandName,
    protocolScheme: product.protocolScheme,
    paths,
    electron: {
      createTray: electronTray,
      buildMenu: (template) => Menu.buildFromTemplate(template),
      loadIcon: (files) =>
        loadTrayImage(options.iconDir, files, {
          createFromPath: (path) => nativeImage.createFromPath(path),
          log: options.log,
        }),
      menuIcon: (icon, tone, dark) => {
        const files = menuIconFiles(icon, dark);
        const key = `${files.file}\u0000${tone ?? ''}`;
        const cached = menuIcons.get(key);
        if (cached !== undefined) return cached;
        const plain = loadTrayImage(resolveMenuIconDir(options.iconDir), files, {
          createFromPath: (path) => nativeImage.createFromPath(path),
          log: options.log,
        });
        const image =
          plain === null || tone === null
            ? plain
            : tinted(plain, menuToneColor(tone, dark), (err) =>
                options.log(
                  { err, file: files.file, tone },
                  'tray menu icon could not be recolored; showing the plain icon',
                ),
              );
        menuIcons.set(key, image);
        return image;
      },
    },
    facts: () => ({
      newerHost,
      unverified: unverifiedOwner !== null,
      launchLimit: connector.stoppedTrying(),
    }),
    control: () => control,
    darkTaskbar: () => darkTaskbar,
    darkMenu: () => nativeTheme.shouldUseDarkColors,
    now: () => Date.now(),
    every: (ms, run) => {
      setInterval(run, ms).unref?.();
    },
    openApp,
    copy: (text) => clipboard.writeText(text),
    revealLog: (path) => shell.showItemInFolder(path),
    tryAgain,
    reopen: () => {
      app.relaunch();
      app.exit(0);
    },
    quit,
    log: options.log,
  });

  const followTaskbarTheme = async () => {
    if (process.platform !== 'win32') return;
    const read = await readWindowsDarkTaskbar();
    if ('failure' in read) {
      options.log(
        { ...read },
        'could not read the Windows taskbar theme; keeping the current tray icon',
      );
      return;
    }
    darkTaskbar = read.dark;
    tray.render();
  };

  const launcher = createTrayLauncher({
    paths,
    spawnHost: (trigger) => {
      exitedHostPid = undefined;
      const child = spawnLoggedProcess(
        directHostSpawnArgs(
          withTrayCrashHandler({ ...options.launch, expectation: expected }),
          trigger,
        ),
        paths.logPath,
        options.log,
      );
      child.on('error', (err) => options.log({ err, trigger }, 'tray could not start the host'));
      child.on('exit', (code, signal) => {
        options.log(
          { hostPid: child.pid, code, signal, trigger },
          'the background process the tray started has exited',
        );
        exitedHostPid = child.pid;
        const besideUnverified = unverifiedOwner?.pid === child.pid;
        if (refusedTrigger === null || (!besideUnverified && stoppingHostPid !== child.pid)) return;
        const retry = refusedTrigger;
        refusedTrigger = null;
        options.log(
          { hostPid: child.pid, trigger: retry },
          besideUnverified
            ? 'the background host the tray could not verify was the one it started and has exited; trying the refused start again'
            : 'the background host that was stopping was the one the tray started and has exited; trying the refused start again',
        );
        void connector.connect(retry);
      });
      child.unref();
    },
    now: () => Date.now(),
    log: options.log,
  });

  const adopt = async (client: ControlClient): Promise<void> => {
    expected = pinnedHostExpectation(expected, client.hello.service);
    client.answer((kind) => {
      if (kind !== ICON_CLOSE_ASK) return null;
      options.log({}, 'asked to close, so the tray quits');
      setImmediate(() => app.quit());
      return {};
    });
    client
      .request(HOLD_REQUEST, {})
      .catch((error: unknown) =>
        options.log(
          { err: error instanceof Error ? error : new Error(String(error)) },
          'the background host did not take the tray’s hold',
        ),
      );
    control = client;
    newerHost = false;
    exitedHostPid = undefined;
    unverifiedOwner = null;
    replacementPending = false;
    client.onClose(() => {
      if (control !== client) return;
      control = null;
      tray.disconnected();
      void connector.closed();
    });
    watchControlLiveness(client, (cause) =>
      options.log(
        { hostPid: client.hello.pid, cause },
        'the background host stopped answering the tray; closing its connection',
      ),
    );
    await client.subscribe(
      client.hello.service?.kind === 'device' ? ['menu'] : ['folders', 'menu'],
      (topic, event) => {
        if (topic !== 'menu' || event.kind !== 'stopping') return tray.hostEvent();
        const reason = parseHostStopReason(event.reason);
        if (reason === null)
          options.log(
            { reason: event.reason },
            'tray got an unknown host stop reason; staying down as for a requested stop',
          );
        connector.stopping(reason ?? 'stop');
        if (reason === 'quit') app.quit();
      },
    );
    await tray.refresh(false);
  };

  const unanswered = createUnansweredHostRecovery({
    paths,
    readStart: (pid) => registeredStartMs(readProcessStart(pid)),
  });
  let unansweredRecovery: Promise<void> | null = null;
  let replacementPending = false;

  const endIfUnanswered = async (owner: {
    readonly pid: number;
    readonly category: GatewayOwnerFailure;
  }) => {
    const end = await unanswered.observe(owner);
    if (end === null) return;
    const saved = writeHostSafetyDiagnostic(paths, {
      observer: 'tray',
      pid: owner.pid,
      state: 'unanswered',
      phase: 'unanswered-end',
      cause: 'control-unanswered',
      outcome: end.outcome,
    });
    if (!saved) options.log({}, 'the background process diagnostic could not be saved');
    options.log(
      { hostPid: owner.pid, outcome: end.outcome, cause: end.cause },
      end.outcome === 'ended'
        ? 'tray ended a background host that stopped answering; starting another'
        : 'a background host stopped answering and the tray could not end it',
    );
    if (end.outcome !== 'ended') return;
    unverifiedOwner = null;
    refusedTrigger = null;
    replacementPending = true;
    void connector.connect('menu');
  };

  const connector = createTrayHostConnector<ControlClient>({
    confirm: async () => {
      let inspected = await inspectGatewayOwner(paths, {
        client: 'tray',
        expectation: expected,
        version: options.version,
        lock: { assess: assessLockHolder, holds: verdictHoldsLock },
      });
      if (
        expected &&
        inspected.kind === 'owner' &&
        inspected.control.hello.buildId !== expected.buildId
      ) {
        inspected.control.close();
        inspected = {
          kind: 'unverified',
          pid: inspected.discovery.pid,
          cause: GATEWAY_CONFLICT,
          category: 'different-owner',
        };
      }
      const owner =
        inspected.kind === 'unverified' && inspected.pid === exitedHostPid
          ? ({ kind: 'none' } as const)
          : inspected;
      if (owner.kind === 'too-new' && !newerHost)
        options.log(
          { hostPid: owner.pid },
          'a newer background host is running that the tray cannot use; not starting another',
        );
      newerHost = owner.kind === 'too-new';
      stoppingHostPid = owner.kind === 'stopping' ? owner.pid : null;
      if (owner.kind === 'unverified') {
        if (unverifiedOwner?.pid !== owner.pid || unverifiedOwner.cause !== owner.cause) {
          options.log(
            { hostPid: owner.pid, cause: owner.cause },
            'a background host is running that the tray cannot verify; not starting another',
          );
        }
        const alreadySaved =
          unverifiedOwner?.pid === owner.pid &&
          unverifiedOwner.cause === owner.cause &&
          unverifiedOwner.diagnosticSaved;
        const saved =
          alreadySaved ||
          writeHostSafetyDiagnostic(paths, {
            observer: 'tray',
            pid: owner.pid,
            state: 'unverified',
            phase: 'owner-verification',
            cause: owner.category,
          });
        if (!saved && !diagnosticWriteFailed)
          options.log({}, 'the background process diagnostic could not be saved');
        diagnosticWriteFailed = !saved;
        unverifiedOwner = { pid: owner.pid, cause: owner.cause, diagnosticSaved: saved };
        if (!expected && unansweredRecovery === null)
          unansweredRecovery = endIfUnanswered(owner)
            .catch((error: unknown) =>
              options.log(
                {
                  hostPid: owner.pid,
                  err: error instanceof Error ? error : new Error(String(error)),
                },
                'ending a background host that stopped answering failed',
              ),
            )
            .finally(() => {
              unansweredRecovery = null;
            });
      } else {
        unverifiedOwner = null;
        if (owner.kind !== 'stopping') refusedTrigger = null;
        unanswered.clear();
      }
      return owner.kind === 'owner' ? owner.control : null;
    },
    launch: (trigger) => {
      const refusal = trayLaunchRefusal({
        newerHost,
        unverified: unverifiedOwner !== null,
        stopping: stoppingHostPid !== null,
      });
      const waitsForExit = refusal === 'unverified' || refusal === 'stopping';
      refusedTrigger = waitsForExit ? trigger : null;
      if (waitsForExit) return refusal;
      replacementPending = false;
      return refusal ?? launcher.launch(trigger);
    },
    launchEnded: () => launcher.ended(),
    launchLimitCause: () => launcher.limitCause(),
    resetLaunches: () => launcher.reset(),
    adopt,
    unavailable: (cause) => {
      if (cause !== 'not-running' && cause !== 'unverified' && cause !== 'newer-host')
        options.log({ cause }, 'tray host unavailable');
      tray.disconnected();
    },
    startWaitMs: TRAY_START_WAIT_MS,
    pollMs: 250,
  });

  const holdRestarts = (cause: 'quit' | 'shutdown') => {
    options.log(
      { cause },
      'the tray is quitting or the session is ending, so it starts the background process no more',
    );
    connector.holdRestarts();
  };
  app.on('before-quit', () => holdRestarts('quit'));

  void app.whenReady().then(async () => {
    powerMonitor.on('shutdown', () => holdRestarts('shutdown'));
    darkTaskbar = nativeTheme.shouldUseDarkColorsForSystemIntegratedUI;
    tray.show();
    if (process.platform === 'linux') {
      void options.trayPresent().then((present) => {
        if (present || options.argv.includes(OPENED_BY_APP_ARGUMENT)) return;
        options.log({}, 'no system tray is present, so the tray opens the app window');
        openApp([]);
      });
      const watch = watchStatusNotifierWatcher({
        spawn: (file, args) =>
          spawn(file, [...args], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }),
        appeared: () => {
          options.log({}, 'a StatusNotifier host appeared; recreating the tray icon');
          tray.recreate();
        },
        log: options.log,
      });
      app.on('will-quit', () => watch.close());
    }
    nativeTheme.on('updated', () => {
      tray.render();
      void followTaskbarTheme();
    });
    void followTaskbarTheme();
    await connector
      .connect('login')
      .catch((error: unknown) =>
        options.log(
          { err: error instanceof Error ? error : new Error(String(error)) },
          'the first connection attempt at login failed',
        ),
      );
    const reconnect = setInterval(
      () => void connector.connect(replacementPending ? 'menu' : null),
      5_000,
    );
    reconnect.unref?.();
  });
}
