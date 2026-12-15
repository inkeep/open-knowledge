import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  exportReleaseVersion,
  findCloudFolderBinding,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  DESKTOP_PRODUCTS,
  type DesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { trustSystemCertificates } from '@inkeep/openknowledge-server/trust-system-ca';
import pkg from '../package.json' with { type: 'json' };
import { installDeviceSettings } from './brain/device-settings-route.ts';
import { runLocalCommand } from './brain/folder.ts';
import { cliInstallKind } from './brain/gateway-route.ts';
import { createBrainCommand } from './brain/generator/index.ts';
import { cloudUploadCommand } from './brain/generator/upload.ts';
import type { BrainIo } from './brain/output.ts';
import { createBrainDispatcher, retiredPinRefusal } from './brain/routing.ts';
import { brainCliProductName } from './brain/running-product.ts';
import { UsageError } from './brain/schema.ts';
import { terminalSignInAdvice } from './brain/sign-in-advice.ts';
import { assertRequestSize, prepareExecStdin } from './brain/stdin.ts';
import { delegateToMainCli } from './commands/brain-delegate.ts';
import { cloudFolderSyncCommands } from './commands/folder-sync.ts';
import { cloudBackgroundCommands } from './commands/host.ts';
import { cloudOpenCommand } from './commands/open-in-app.ts';
import { cloudSignInCommands } from './commands/sign-in.ts';
import { startAtLoginCommand } from './commands/start-at-login.ts';
import { cloudUpdateCommand } from './commands/update.ts';
import {
  cloudCompatibilityHelpWarning,
  cloudVersionCommand,
  cloudVersionHelpFooter,
  recordOutdatedRefusal,
  reportCloudVersion,
} from './commands/version.ts';
import { registerWindowsProcessStartReader } from './commands/windows-process-start-reader.ts';
import { formatLaunchExamples } from './launch-examples.ts';

const MAIN_CLI_COMMANDS = `Also available:
  start          Start the OpenKnowledge server (UI + API + MCP + collab on one port)
  mcp            Start the MCP stdio server for your OpenKnowledge brains
  diagnose       Diagnostic utilities for openknowledge processes
  bug-report     Generate a diagnostic bundle for bug reporting
  migrate        Migrate content from other tools into OpenKnowledge
  preview        Show what content the watcher will track (read-only)
  deinit         Remove OpenKnowledge from this brain
  uninstall      Remove OpenKnowledge from your machine
Add --help to any of these for its options and what it changes or keeps.`;

const CLOUD_MAIN_CLI_COMMANDS = `Also available:
  mcp            Start the MCP stdio server for your OpenKnowledge brains
  migrate        Migrate content from other tools into OpenKnowledge
  uninstall      Remove OpenKnowledge from your machine
Add --help to any of these for its options and what it changes or keeps.`;

const LOG_LEVELS: readonly string[] = ['silent', 'error', 'warn', 'info', 'debug', 'trace'];

interface BrainCliOptions {
  readonly cwd?: string;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly io?: BrainIo;
  readonly gateway?: boolean;
  readonly product?: DesktopProductName;
  readonly installKind?: 'app' | 'cli';
  readonly startAtLoginPlatform?: NodeJS.Platform;
  readonly openSignIn?: (launchEnv: NodeJS.ProcessEnv) => Promise<boolean>;
}

export async function runBrainCli(argv: string[], options: BrainCliOptions = {}): Promise<number> {
  return (await buildBrainCli(options)).run(argv);
}

export async function buildBrainCli(options: BrainCliOptions = {}) {
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? homedir();
  const env = options.env === undefined ? process.env : { ...options.env };
  const launchEnv = { ...env };
  const productName = options.product ?? brainCliProductName();
  const product = DESKTOP_PRODUCTS[productName];
  if (options.io === undefined)
    process.stdout.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') throw error;
    });
  const io = options.io ?? {
    out: (text) => {
      process.stdout.write(text);
    },
    err: (text) => {
      process.stderr.write(text);
    },
  };
  const installKind = options.installKind ?? (await cliInstallKind(fileURLToPath(import.meta.url)));
  const deviceSettings = await installDeviceSettings(installKind);
  const releaseVersion = env.OK_RELEASE_VERSION?.trim() || undefined;
  const start = options.gateway
    ? async () => {
        const { loadGatewayClient } = await import('./brain/gateway-route.ts');
        const { client } = await loadGatewayClient({
          home,
          version: pkg.version,
          brainEntry: fileURLToPath(import.meta.url),
          env: launchEnv,
        });
        return client.start();
      }
    : undefined;
  const routing = (context: { readonly cwd: string }) => ({
    startupCwd: resolve(cwd, context.cwd),
    home,
    env,
    launchEnv,
    openSignIn: options.openSignIn?.bind(undefined, launchEnv),
  });
  const cli = createBrainCommand({
    name: product.cliCommandName,
    version: pkg.version,
    cwd,
    io,
    env,
    ...(deviceSettings ? { deviceSettings } : {}),
    ...(process.stdin.isTTY && process.stderr.isTTY
      ? {
          confirm: async (question: string) =>
            (await import('./ui/confirm.ts')).confirmDestructive(question),
        }
      : {}),
    watchFolder: async (folder) => {
      const [{ watchFolderSync }, { connectFolderSyncHost }, { loadGatewayClient }] =
        await Promise.all([
          import('./commands/folder-sync-watch.ts'),
          import('./commands/host-control.ts'),
          import('./brain/gateway-route.ts'),
        ]);
      return watchFolderSync({
        folder,
        cliCommand: product.cliCommandName,
        connect: (start) =>
          connectFolderSyncHost(
            home,
            pkg.version,
            start
              ? async () => {
                  const { client } = await loadGatewayClient({
                    home,
                    version: pkg.version,
                    brainEntry: fileURLToPath(import.meta.url),
                    env: launchEnv,
                  });
                  return client.start();
                }
              : undefined,
          ),
        out: io.out,
        err: io.err,
        onSignal: (listener) => {
          const interrupted = () => listener('SIGINT');
          const terminated = () => listener('SIGTERM');
          process.on('SIGINT', interrupted);
          process.on('SIGTERM', terminated);
          return () => {
            process.off('SIGINT', interrupted);
            process.off('SIGTERM', terminated);
          };
        },
        exit: (code) => process.exit(code),
      });
    },
    local: (call) =>
      runLocalCommand(
        { ...call, context: { ...call.context, cwd: resolve(cwd, call.context.cwd) } },
        routing(call.context),
        io,
      ),
    dispatch: async (call, context) => {
      const refused = retiredPinRefusal(call, {
        env,
        brain: context.brain,
        ...(deviceSettings ? { deviceSettings } : {}),
      });
      if (refused) return refused;
      const prepared = await prepareExecStdin(call, context.stdin, process.stdin);
      assertRequestSize(prepared);
      const result = await createBrainDispatcher({
        ...routing(context),
        brain: context.brain,
        ...(deviceSettings ? { deviceSettings } : {}),
        ...(context.out === undefined ? {} : { saveTo: context.out }),
        beforeForward: assertRequestSize,
        ...(options.gateway
          ? {
              gateway: async () => {
                const { loadGatewayRoute } = await import('./brain/gateway-route.ts');
                return loadGatewayRoute({
                  startupCwd: resolve(cwd, context.cwd),
                  home,
                  version: pkg.version,
                  brainEntry: fileURLToPath(import.meta.url),
                  ...(deviceSettings ? { deviceSettings } : {}),
                  env: launchEnv,
                });
              },
            }
          : {}),
      })(prepared);
      await recordOutdatedRefusal(home, releaseVersion, result);
      return result;
    },
  });
  const running = cloudBackgroundCommands({
    out: io.out,
    err: io.err,
    ...(deviceSettings
      ? {
          startAtLoginAsked: async () => {
            const { backgroundHostPaths, readStartAtLoginChoice } = await import(
              '@inkeep/openknowledge-core/server'
            );
            return readStartAtLoginChoice(backgroundHostPaths(product, home));
          },
        }
      : {}),
    control: async () => {
      const { loadHostControl } = await import('./commands/host-control.ts');
      const { loadGatewayClient } = await import('./brain/gateway-route.ts');
      return loadHostControl(home, pkg.version, async () => {
        const { client } = await loadGatewayClient({
          home,
          version: pkg.version,
          brainEntry: fileURLToPath(import.meta.url),
          env: launchEnv,
        });
        return client.start();
      });
    },
  });
  cli.command.addCommand(running.ps.copyInheritedSettings(cli.command));
  cli.command.addCommand(running.stop.copyInheritedSettings(cli.command));
  cli.command.addCommand(running.rotateToken.copyInheritedSettings(cli.command));
  const folderSyncCommands = cloudFolderSyncCommands({
    out: io.out,
    err: io.err,
    cwd,
    lookupName: async (selector) => {
      const { lookupFolderSyncName } = await import('./commands/folder-sync-name.ts');
      return lookupFolderSyncName(selector, { home, env });
    },
    bindingAt: (dir) =>
      findCloudFolderBinding(dir, join(home, product.userHomeDirName))?.projectUrl ?? null,
    appOwnsSync: async () => {
      if (installKind !== 'cli') return false;
      const { appAccountOwnsSync } = await import('./background-host/sync/cli-sync-front-door.ts');
      return appAccountOwnsSync(home);
    },
    control: async () => {
      const { loadFolderSyncControl } = await import('./commands/host-control.ts');
      return loadFolderSyncControl(home, pkg.version, async () => {
        const { loadGatewayClient } = await import('./brain/gateway-route.ts');
        const { client } = await loadGatewayClient({
          home,
          version: pkg.version,
          brainEntry: fileURLToPath(import.meta.url),
          env: launchEnv,
        });
        return client.start();
      });
    },
  });
  cli.command.addCommand(folderSyncCommands.folderSync.copyInheritedSettings(cli.command));
  cli.command.addCommand(
    startAtLoginCommand({
      out: io.out,
      err: io.err,
      platform: options.startAtLoginPlatform,
      control: async () => {
        const { loadStartAtLoginControl } = await import('./commands/host-control.ts');
        return loadStartAtLoginControl(home, pkg.version, async () => {
          const { loadGatewayClient } = await import('./brain/gateway-route.ts');
          const { client } = await loadGatewayClient({
            home,
            version: pkg.version,
            brainEntry: fileURLToPath(import.meta.url),
            env: launchEnv,
          });
          return client.start();
        });
      },
    }).copyInheritedSettings(cli.command),
  );
  cli.command.addCommand(
    cloudOpenCommand({
      cwd,
      home,
      env,
      launchEnv,
      out: io.out,
      err: io.err,
      ...(start === undefined ? {} : { start }),
    }).copyInheritedSettings(cli.command),
  );
  const signInAdvice = terminalSignInAdvice(productName, installKind);
  const versionDeps = { home, version: pkg.version, releaseVersion, out: io.out, signInAdvice };
  for (const signIn of cloudSignInCommands(
    io,
    home,
    async (format, signIn) => (await reportCloudVersion(versionDeps, format, signIn)).exit,
    installKind === 'app' ? start : undefined,
    signInAdvice,
  )) {
    signIn.copyInheritedSettings(cli.command);
    if (signIn.name() === 'login' && installKind === 'cli') {
      signIn.configureHelp({
        ...signIn.configureHelp(),
        commandUsage: (cmd) => `${signInAdvice.command} ${cmd.name()} ${cmd.usage()}`,
      });
      if (signInAdvice.selection) signIn.addHelpText('after', signInAdvice.selection);
    }
    cli.command.addCommand(signIn);
  }
  cli.command.addCommand(
    cloudUploadCommand({ home, cwd, io, env, ...(start === undefined ? {} : { start }) })
      .copyInheritedSettings(cli.command)
      .helpOption(false),
  );
  cli.command.addCommand(
    cloudUpdateCommand({
      home,
      out: io.out,
      err: io.err,
      installKind: async () => installKind,
      version: pkg.version,
    }).copyInheritedSettings(cli.command),
  );
  cli.command.addCommand(cloudVersionCommand(versionDeps).copyInheritedSettings(cli.command), {
    hidden: true,
  });
  cli.command.addHelpText('after', ({ error }) =>
    installKind === 'cli' && !error ? formatLaunchExamples(product.cliCommandName) : '',
  );
  cli.command.addHelpText(
    'after',
    productName === 'cloud' ? CLOUD_MAIN_CLI_COMMANDS : MAIN_CLI_COMMANDS,
  );
  cli.command.addHelpText('beforeAll', ({ command }) => {
    const npmLogin = command.name() === 'login' && installKind === 'cli';
    return cloudCompatibilityHelpWarning(
      home,
      releaseVersion,
      npmLogin ? signInAdvice.command : undefined,
    );
  });
  cli.command.addHelpText('afterAll', ({ command }) =>
    cloudVersionHelpFooter(
      home,
      releaseVersion,
      pkg.version,
      command.name() === 'login' ? signInAdvice.command : undefined,
    ),
  );
  cli.command.hook('preAction', async (root) => {
    if (root.getOptionValueSource('logLevel') !== 'cli') return;
    const level = String(root.opts().logLevel);
    if (!LOG_LEVELS.includes(level))
      throw new UsageError(
        `Unsupported --log-level value: ${level}. Use one of: ${LOG_LEVELS.join(', ')}.`,
      );
    if (options.env !== undefined) return;
    process.env.LOG_LEVEL = level;
    process.env.OK_CONSOLE_LEVEL = level;
    const { loggerFactory } = await import('@inkeep/openknowledge-server');
    loggerFactory.configure({ pinoConfig: { options: { level }, consoleDestination: 2 } });
  });
  return cli;
}

if (
  process.argv[1] &&
  pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url
) {
  excludeWorkingDirectoryFromProgramLookup();
  exportReleaseVersion(process.env, fileURLToPath(import.meta.url));
  const argv = process.argv.slice(2);
  const { settleRetiredHomesAtStart } = await import('./retired-homes-at-start.ts');
  const delegated = (await settleRetiredHomesAtStart(argv)) ? await delegateToMainCli(argv) : 1;
  if (delegated === null) {
    trustSystemCertificates();
    registerWindowsProcessStartReader();
    const reachesApp = process.env.OK_NO_BACKGROUND_HOST !== '1';
    process.exitCode = await runBrainCli(argv, {
      gateway: reachesApp,
      ...(reachesApp
        ? {
            openSignIn: async (launchEnv) =>
              (await import('./brain/app-sign-in.ts')).openCloudAppSignIn(launchEnv),
          }
        : {}),
    });
  } else process.exitCode = delegated;
}
