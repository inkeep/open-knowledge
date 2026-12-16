import { spawn, spawnSync } from 'node:child_process';
import { resolve as resolvePath } from 'node:path';
import { Command } from 'commander';
import { addBrainOption, inheritedBrainOptionValue } from '../brain/brain-option.ts';
import { EXIT, exitWith } from '../brain/generator/exit-codes.ts';
import { brainErrorExitCode } from '../brain/output.ts';
import { resolveBrainOpenTarget } from '../brain/routing.ts';
import { brainCliProduct, brainCliProductName } from '../brain/running-product.ts';
import {
  addOutputFormatOptions,
  type OutputFormatOptions,
  outputFormat,
} from '../output-format.ts';
import { backgroundWorkingDirectory } from '../utils/background-working-directory.ts';
import { withoutOwnRelease } from '../utils/own-release-env.ts';
import type { DetectDeps } from './desktop-dispatch.ts';

export interface CloudOpenDeps {
  readonly cwd: string;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly launchEnv?: NodeJS.ProcessEnv;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly launch?: (url: string, env: NodeJS.ProcessEnv) => LaunchOutcome | Promise<LaunchOutcome>;
  readonly openApp?: () => Promise<boolean>;
  readonly resolve?: typeof resolveBrainOpenTarget;
  readonly start?: Parameters<typeof resolveBrainOpenTarget>[0]['start'];
}

export type CloudAppDeps = Pick<DetectDeps, 'platform' | 'env' | 'execPath' | 'statSync'> & {
  readonly spawn: typeof spawn;
};

export async function openCloudApp(deps: CloudAppDeps): Promise<boolean> {
  const [
    { DESKTOP_PRODUCTS, OK_CHANNEL_ENV },
    { detectDesktop },
    { spawnDetachedScrubbedAndWait },
  ] = await Promise.all([
    import('@inkeep/openknowledge-core'),
    import('./desktop-dispatch.ts'),
    import('../utils/detached-spawn.ts'),
  ]);
  const product = brainCliProductName(deps.execPath);
  const launch = { spawn: deps.spawn, env: deps.env, cwd: backgroundWorkingDirectory() };
  if (deps.platform === 'darwin') {
    let launcherExitedCleanly = false;
    await spawnDetachedScrubbedAndWait('/usr/bin/open', ['-b', DESKTOP_PRODUCTS[product].appId], {
      ...launch,
      observeExitWithinSpawnBudget: true,
      onExit: (code, signal) => {
        launcherExitedCleanly = code === 0 && signal === null;
      },
    });
    return launcherExitedCleanly;
  }
  const found = detectDesktop({
    ...deps,
    env: { ...deps.env, [OK_CHANNEL_ENV]: product },
    isTTY: undefined,
  });
  if (found.product !== product) return false;
  const opened = await spawnDetachedScrubbedAndWait(found.bundlePath, [], {
    ...launch,
    startsGuiApp: true,
  });
  return opened.ok;
}

async function openInstalledCloudApp(env: NodeJS.ProcessEnv): Promise<boolean> {
  const { createRealDetectDeps } = await import('./desktop-dispatch.ts');
  return openCloudApp({ ...createRealDetectDeps(), env, spawn });
}

type LaunchOutcome = boolean | 'not-registered';

function linuxHandlerDesktopName(): string {
  return `${brainCliProduct().linuxExecutableName}.desktop`;
}

async function launchUrl(url: string, env: NodeJS.ProcessEnv): Promise<LaunchOutcome> {
  const [command, args] =
    process.platform === 'darwin'
      ? ['/usr/bin/open', [url]]
      : process.platform === 'win32'
        ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  const timeoutMs = 10_000;
  const launcherEnv = withoutOwnRelease(env);
  delete launcherEnv.ELECTRON_RUN_AS_NODE;
  if (command === 'xdg-open') {
    const { spawnDetachedScrubbedAndWait } = await import('../utils/detached-spawn.ts');
    const cwd = backgroundWorkingDirectory();
    const scheme = new URL(url).protocol.slice(0, -1);
    const deadline = performance.now() + timeoutMs;
    const handler = spawnSync('xdg-mime', ['query', 'default', `x-scheme-handler/${scheme}`], {
      cwd,
      env: launcherEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      windowsHide: true,
    });
    if (handler.error || handler.status !== 0) return false;
    if (handler.stdout.trim() !== linuxHandlerDesktopName()) return 'not-registered';
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) return false;
    const launched = await spawnDetachedScrubbedAndWait(command, args, {
      env,
      cwd,
      timeoutMs: remainingMs,
      observeExitWithinSpawnBudget: true,
    });
    return launched.ok;
  }
  const result = spawnSync(command, args, {
    env: launcherEnv,
    stdio: 'ignore',
    timeout: timeoutMs,
    windowsHide: true,
  });
  return result.error === undefined && result.status === 0;
}

export function cloudOpenUrl(target: string, page?: { kind: 'doc' | 'folder'; path: string }) {
  const params = new URLSearchParams({ brain: target });
  if (page !== undefined) params.set(page.kind === 'doc' ? 'path' : 'folder', page.path);
  return `${brainCliProduct().protocolScheme}://open?${params.toString()}`;
}

export function cloudOpenCommand(deps: CloudOpenDeps): Command {
  const app = brainCliProduct().productName;
  const open = new Command('open')
    .description(
      `Open a brain, page or folder in the ${app} app for the user to see. Without a path, opens the brain; with no brain to open, opens the app.`,
    )
    .argument(
      '[path]',
      'Brain-relative file path with its extension (.md or .mdx for a page), or a folder path; a trailing / means a folder.',
    );
  addBrainOption(open, 'Use name or scope/name; overrides app and cwd pins.')
    .option('--folder', 'Treat the path as a folder.')
    .action(async (path: string | undefined, _options: unknown, command: Command) => {
      const options = command.optsWithGlobals<
        OutputFormatOptions & {
          cwd?: string;
          folder?: boolean;
        }
      >();
      const json = outputFormat(options) === 'json';
      const brain = inheritedBrainOptionValue(command);
      const fail = (code: string, message: string, exitCode: number) => {
        if (json) deps.out(`${JSON.stringify({ error: { code, message } }, null, 2)}\n`);
        else deps.err(`${message}\n`);
        throw exitWith(exitCode, message);
      };
      const clean = path?.replace(/\/+$/, '');
      if (
        clean !== undefined &&
        (clean === '' ||
          clean.startsWith('/') ||
          clean.includes('\\') ||
          clean.split('/').includes('..'))
      )
        return fail(
          'invalid-path',
          'Pass a brain-relative path with no leading /, .. segments or backslashes.',
          EXIT.usage,
        );
      const kind = options.folder === true || path?.endsWith('/') ? 'folder' : 'doc';
      const resolved = await (deps.resolve ?? resolveBrainOpenTarget)({
        startupCwd: options.cwd === undefined ? deps.cwd : resolvePath(deps.cwd, options.cwd),
        home: deps.home,
        env: deps.env,
        ...(brain === undefined ? {} : { brain }),
        ...(deps.start === undefined ? {} : { start: deps.start }),
      });
      if (!resolved.ok && resolved.error.code === 'brain-required' && path === undefined) {
        if (deps.env.OK_FORCE_BROWSER === '1')
          return fail(
            'open-failed',
            `OK_FORCE_BROWSER=1 is set, so ${app} was not opened. Unset it to open the app.`,
            EXIT.service,
          );
        if (!(await (deps.openApp ?? (() => openInstalledCloudApp(deps.launchEnv ?? deps.env)))()))
          return fail(
            'open-failed',
            `${app} could not be opened. Check that the app is installed.`,
            EXIT.service,
          );
        if (json) deps.out(`${JSON.stringify({ opened: true }, null, 2)}\n`);
        else deps.out(`Opened ${app}.\n`);
        return;
      }
      if (!resolved.ok)
        return fail(
          resolved.error.code,
          resolved.error.message,
          brainErrorExitCode(resolved.error.code, resolved.error.retryable, resolved.error.status),
        );
      const url = cloudOpenUrl(
        resolved.target,
        clean === undefined ? undefined : { kind, path: clean },
      );
      const launched = await (deps.launch ?? launchUrl)(url, deps.launchEnv ?? process.env);
      if (launched === 'not-registered')
        return fail(
          'open-failed',
          `${app} does not open ${brainCliProduct().protocolScheme}:// links on this system. Run \`xdg-mime default ${linuxHandlerDesktopName()} x-scheme-handler/${brainCliProduct().protocolScheme}\`, then try again.`,
          EXIT.service,
        );
      if (!launched)
        return fail(
          'open-failed',
          `${app} could not be opened. Check that the app is installed.`,
          EXIT.service,
        );
      const qualifiedName = `${resolved.brain.scope}/${resolved.brain.name}`;
      if (json) {
        deps.out(
          `${JSON.stringify({ opened: true, brain: qualifiedName, ...(clean === undefined ? {} : { kind, path: clean }) }, null, 2)}\n`,
        );
      } else {
        deps.out(`Opened ${clean ?? qualifiedName} in ${app}.\n`);
      }
    });
  return addOutputFormatOptions(open, 'Print the complete structured result.');
}
