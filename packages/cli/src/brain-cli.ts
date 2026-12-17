import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  exportReleaseVersion,
  findCloudFolderBinding,
  selectedCloudServer,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  DESKTOP_PRODUCTS,
  type DesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { toolError } from '@inkeep/openknowledge-server/brain-forwarding';
import { trustSystemCertificates } from '@inkeep/openknowledge-server/trust-system-ca';
import pkg from '../package.json' with { type: 'json' };
import type { GatewayStart } from './background-host/host/gateway-client.ts';
import type { OssAdmission } from './brain/cli-install-kind.ts';
import { blockedConnectionMessage } from './brain/connection-errors.ts';
import { installDeviceSettings } from './brain/device-settings-route.ts';
import { runLocalCommand } from './brain/folder.ts';
import { cliInstallKind } from './brain/gateway-route.ts';
import { EXIT, exitWith } from './brain/generator/exit-codes.ts';
import { createBrainCommand } from './brain/generator/index.ts';
import { cloudUploadCommand } from './brain/generator/upload.ts';
import { type BrainIo, printBrainResult } from './brain/output.ts';
import {
  createBrainDispatcher,
  gatewayStartToolError,
  retiredPinRefusal,
} from './brain/routing.ts';
import {
  brainCliProductName,
  DEVICE_ADVICE,
  earlierBackgroundProcessAdvice,
  removalAppName,
} from './brain/running-product.ts';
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
import { outputFormat } from './output-format.ts';

function mainCliCommands(appName: string): string {
  return `Also available:
  start          Start the OpenKnowledge server (UI + API + MCP + collab on one port)
  mcp            Start the MCP stdio server for your OpenKnowledge brains
  diagnose       Diagnostic utilities for openknowledge processes
  bug-report     Generate a diagnostic bundle for bug reporting
  migrate        Migrate content from other tools into OpenKnowledge
  preview        Show what content the watcher will track (read-only)
  uninstall      Remove ${appName} from your machine
Add --help to any of these for its options and what it changes or keeps.`;
}

const LOG_LEVELS: readonly string[] = ['silent', 'error', 'warn', 'info', 'debug', 'trace'];

const CLOUD_FOLDER_OPERATIONS: readonly unknown[] = [
  'create_from_folder',
  'bind_folder',
  'sync_folder',
  'unbind_folder',
];

const CLOUD_ONLY_COMMANDS: readonly string[] = ['login', 'logout', 'status', 'folder-sync'];
const FOLDER_SYNC_LAUNCH_SUBCOMMANDS: readonly string[] = ['status', 'off'];
const SERVICE_AWARE_COMMANDS: readonly string[] = ['open', 'version', 'upload'];

type ResolvedHost =
  | { readonly kind: 'resolved'; readonly device: boolean }
  | {
      readonly kind: 'unavailable';
      readonly cliCode: string;
      readonly failure: Extract<GatewayStart, { kind: 'failed' }>;
      readonly retryable: boolean;
    };

function asksUploadJson(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json' || arg === '--format=json') return true;
    if (arg === '--format' && args[i + 1] === 'json') return true;
  }
  return false;
}

interface BrainCliOptions {
  readonly cwd?: string;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly io?: BrainIo;
  readonly gateway?: boolean;
  readonly admission?: OssAdmission;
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
  let unresolved = options.admission === 'unresolved' && Boolean(options.gateway);
  let device = !unresolved && selectedCloudServer(env) === null;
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
  const ossCliEntry = () =>
    productName === 'oss' && process.argv[1] ? process.argv[1] : undefined;
  const startHost = async () => {
    const { loadGatewayClient } = await import('./brain/gateway-route.ts');
    const cliEntry = ossCliEntry();
    const { client } = await loadGatewayClient({
      home,
      version: pkg.version,
      brainEntry: fileURLToPath(import.meta.url),
      ...(cliEntry === undefined ? {} : { cliEntry }),
      env: launchEnv,
    });
    return client.start();
  };
  const start = options.gateway ? startHost : undefined;
  let resolvedHost: Promise<ResolvedHost> | undefined;
  const resolveHost = (allowLaunch: boolean): Promise<ResolvedHost> => {
    if (!unresolved) return Promise.resolve({ kind: 'resolved', device });
    resolvedHost ??= (async (): Promise<ResolvedHost> => {
      const { applyOssServiceToEnv, ossBuildFor, ossColdService, ossHostOrigin } = await import(
        './brain/cli-install-kind.ts'
      );
      const adopt = (service: Parameters<typeof applyOssServiceToEnv>[1]): ResolvedHost => {
        applyOssServiceToEnv(env, service);
        applyOssServiceToEnv(launchEnv, service);
        device = service.kind === 'device';
        unresolved = false;
        return { kind: 'resolved', device };
      };
      const unavailable = (
        cliCode: string,
        failure: Extract<GatewayStart, { kind: 'failed' }>,
        retryable: boolean,
      ): ResolvedHost => {
        resolvedHost = undefined;
        return { kind: 'unavailable', cliCode, failure, retryable };
      };
      if (allowLaunch) {
        const [started, { GATEWAY_CONFLICT }] = await Promise.all([
          startHost(),
          import('@inkeep/openknowledge-core/server'),
        ]);
        if (started.kind === 'live') {
          const service = started.gateway.owner?.service;
          if (!service)
            return unavailable(
              'host-unverified',
              { kind: 'failed', code: 'refused', cause: GATEWAY_CONFLICT },
              false,
            );
          return adopt(service);
        }
        switch (started.code) {
          case 'blocked':
            return unavailable(
              'local-connection-blocked',
              { kind: 'failed', code: 'blocked', cause: blockedConnectionMessage(env) },
              false,
            );
          case 'older':
            return unavailable('host-too-old', started, false);
          case 'too-new':
            return unavailable('host-too-new', started, false);
          case 'refused':
            return unavailable(
              started.cause.startsWith(GATEWAY_CONFLICT) ? 'host-unverified' : 'host-not-running',
              started,
              false,
            );
          case 'still-ending':
            return unavailable('host-stopping', started, true);
          case 'update-installing':
          case 'not-started':
            return unavailable('host-not-running', started, true);
          default:
            return started.code satisfies never;
        }
      }
      const [
        {
          backgroundHostPaths,
          desktopGatewayExpectation,
          GATEWAY_CONFLICT,
          GATEWAY_DISCOVERY_VERSION,
          inspectLiveGateway,
        },
        { assessLockHolder, verdictHoldsLock },
        { gatewayConflictRefusal },
      ] = await Promise.all([
        import('@inkeep/openknowledge-core/server'),
        import('@inkeep/openknowledge-server'),
        import('./background-host/host/gateway-client.ts'),
      ]);
      const entry = process.argv[1] ?? '';
      const state = await inspectLiveGateway(backgroundHostPaths(product, home), {
        client: 'cli',
        expectation: desktopGatewayExpectation(ossBuildFor(entry), ossHostOrigin(launchEnv)),
        version: pkg.version,
        timeoutMs: 1_000,
        lock: { assess: assessLockHolder, holds: verdictHoldsLock },
      });
      switch (state.kind) {
        case 'live':
          return state.owner
            ? adopt(state.owner.service)
            : unavailable(
                'host-unverified',
                { kind: 'failed', code: 'refused', cause: GATEWAY_CONFLICT },
                false,
              );
        case 'none':
          return adopt(await ossColdService(entry, launchEnv));
        case 'stopping':
          return unavailable(
            'host-stopping',
            {
              kind: 'failed',
              code: 'still-ending',
              cause: `The ${product.productName} background process (pid ${state.pid}) is stopping.`,
            },
            true,
          );
        case 'unverified':
          return unavailable('host-unverified', gatewayConflictRefusal(state.error), false);
        case 'conflict':
          return unavailable(
            'host-unverified',
            { kind: 'failed', code: 'refused', cause: GATEWAY_CONFLICT },
            false,
          );
        case 'older':
          return unavailable(
            'host-too-old',
            {
              kind: 'failed',
              code: 'older',
              cause: `The ${product.productName} background process (pid ${state.pid}) is older than this CLI, so nothing ran. ${earlierBackgroundProcessAdvice()}`,
            },
            false,
          );
        case 'too-new':
          return unavailable(
            'host-too-new',
            {
              kind: 'failed',
              code: 'too-new',
              cause:
                state.version === undefined
                  ? `A newer ${product.productName} background process (pid ${state.pid}) is running and cannot be controlled from this build. Update ${product.productName}, then try again.`
                  : `A newer background process (pid ${state.pid}) is running and writes discovery format ${state.version}; this agent session reads format ${GATEWAY_DISCOVERY_VERSION}. Restart the agent session to use it.`,
            },
            false,
          );
        case 'blocked':
          return unavailable(
            'local-connection-blocked',
            { kind: 'failed', code: 'blocked', cause: blockedConnectionMessage(env) },
            false,
          );
        default:
          return state satisfies never;
      }
    })();
    return resolvedHost;
  };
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
      const [{ watchFolderSync }, { folderSyncHostConnector }] = await Promise.all([
        import('./commands/folder-sync-watch.ts'),
        import('./commands/host-control.ts'),
      ]);
      return watchFolderSync({
        folder,
        cliCommand: product.cliCommandName,
        connect: folderSyncHostConnector(home, pkg.version, startHost, launchEnv),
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
      const host = await resolveHost(true);
      if (host.kind === 'unavailable')
        return gatewayStartToolError(
          host.failure,
          prepared.tool === 'settings' && deviceSettings?.handles(prepared.arguments) === true,
          env,
        );
      const { op } = prepared.arguments;
      if (
        prepared.tool === 'brains' &&
        typeof op === 'object' &&
        op !== null &&
        'kind' in op &&
        CLOUD_FOLDER_OPERATIONS.includes(op.kind) &&
        host.device
      )
        return toolError('cloud-unavailable', DEVICE_ADVICE, false);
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
                const cliEntry = ossCliEntry();
                return loadGatewayRoute({
                  startupCwd: resolve(cwd, context.cwd),
                  home,
                  version: pkg.version,
                  brainEntry: fileURLToPath(import.meta.url),
                  ...(cliEntry === undefined ? {} : { cliEntry }),
                  ...(deviceSettings ? { deviceSettings } : {}),
                  env: launchEnv,
                });
              },
            }
          : {}),
      })(prepared);
      await recordOutdatedRefusal(home, releaseVersion, result, env);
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
      return loadHostControl(home, pkg.version, startHost, launchEnv);
    },
  });
  cli.command.addCommand(running.ps.copyInheritedSettings(cli.command));
  cli.command.addCommand(running.stop.copyInheritedSettings(cli.command));
  cli.command.addCommand(running.rotateToken.copyInheritedSettings(cli.command));
  const folderSyncCommands = cloudFolderSyncCommands({
    env,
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
      return loadFolderSyncControl(home, pkg.version, startHost, launchEnv);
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
        return loadStartAtLoginControl(home, pkg.version, startHost, launchEnv);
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
  const versionDeps = {
    home,
    version: pkg.version,
    releaseVersion,
    out: io.out,
    signInAdvice,
    env,
  };
  for (const signIn of cloudSignInCommands(
    io,
    home,
    async (format, signIn) => (await reportCloudVersion(versionDeps, format, signIn)).exit,
    installKind === 'app' ? start : undefined,
    signInAdvice,
    env,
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
  cli.command.addHelpText('after', mainCliCommands(removalAppName(product)));
  cli.command.addHelpText('beforeAll', ({ command }) => {
    const npmLogin = command.name() === 'login' && installKind === 'cli';
    return cloudCompatibilityHelpWarning(
      home,
      releaseVersion,
      npmLogin ? signInAdvice.command : undefined,
      env,
    );
  });
  cli.command.addHelpText('afterAll', ({ command }) =>
    cloudVersionHelpFooter(
      home,
      releaseVersion,
      pkg.version,
      command.name() === 'login' ? signInAdvice.command : undefined,
      env,
    ),
  );
  cli.command.hook('preAction', async (root, command) => {
    let top = command;
    while (top.parent && top.parent !== root) top = top.parent;
    const opts = command.optsWithGlobals();
    const refuseService: (code: string, message: string, json: boolean) => never = (
      code,
      message,
      json,
    ) => {
      if (json) io.out(`${JSON.stringify({ error: { code, message } })}\n`);
      else io.err(`${message}\n`);
      throw exitWith(EXIT.service, message);
    };
    if (top.name() === 'brains' && CLOUD_FOLDER_OPERATIONS.includes(command.name())) {
      if (!opts.schema && !opts.outputSchema) {
        const host = await resolveHost(true);
        if (host.kind === 'unavailable')
          throw exitWith(
            printBrainResult(
              command.name(),
              gatewayStartToolError(host.failure, false, env),
              outputFormat(opts),
              io,
            ),
            host.failure.cause,
          );
        if (host.device)
          throw exitWith(
            printBrainResult(
              command.name(),
              toolError('cloud-unavailable', DEVICE_ADVICE, false),
              outputFormat(opts),
              io,
            ),
            DEVICE_ADVICE,
          );
      }
    } else if (CLOUD_ONLY_COMMANDS.includes(top.name())) {
      const allowLaunch =
        top.name() === 'folder-sync' && FOLDER_SYNC_LAUNCH_SUBCOMMANDS.includes(command.name());
      const host = await resolveHost(allowLaunch);
      const json = Boolean(opts.json || opts.format === 'json');
      if (host.kind === 'unavailable') refuseService(host.cliCode, host.failure.cause, json);
      else if (host.device) refuseService('cloud-unavailable', DEVICE_ADVICE, json);
    } else if (
      SERVICE_AWARE_COMMANDS.includes(top.name()) &&
      !(top.name() === 'upload' && (command.args.includes('--help') || command.args.includes('-h')))
    ) {
      const host = await resolveHost(false);
      if (host.kind === 'unavailable') {
        if (top.name() === 'upload') {
          if (asksUploadJson(command.args))
            io.out(
              `${JSON.stringify({ error: { code: host.cliCode, message: host.failure.cause, retryable: host.retryable } })}\n`,
            );
          else io.err(`${host.failure.cause}\n`);
          throw exitWith(EXIT.service, host.failure.cause);
        }
        refuseService(
          host.cliCode,
          host.failure.cause,
          Boolean(opts.json || opts.format === 'json'),
        );
      }
    }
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
  const { admitOssProcess } = await import('./brain/cli-install-kind.ts');
  const admission = await admitOssProcess();
  const { settleRetiredHomesAtStart } = await import('./retired-homes-at-start.ts');
  const delegated = (await settleRetiredHomesAtStart(argv)) ? await delegateToMainCli(argv) : 1;
  if (delegated === null) {
    trustSystemCertificates();
    registerWindowsProcessStartReader();
    const reachesApp = brainCliProductName() === 'oss' || process.env.OK_NO_BACKGROUND_HOST !== '1';
    process.exitCode = await runBrainCli(argv, {
      gateway: reachesApp,
      admission,
      ...(reachesApp
        ? {
            openSignIn: async (launchEnv) =>
              (await import('./brain/app-sign-in.ts')).openCloudAppSignIn(launchEnv),
          }
        : {}),
    });
  } else process.exitCode = delegated;
}
