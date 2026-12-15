import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHelperBundleBinary } from '@inkeep/openknowledge-core/helper-bundle';
import {
  backgroundHostPaths,
  type ControlClient,
  inspectGatewayOwner,
} from '@inkeep/openknowledge-core/server';
import { assessLockHolder, verdictHoldsLock } from '@inkeep/openknowledge-server';
import { expect, type TestInfo } from '@playwright/test';
import {
  type CommandResult,
  spawnUnderOwnerLifeline,
} from '../../../../../test-support/owner-lifeline.ts';
import { smokeDesktopProduct, smokeDesktopProductName } from './app-product.ts';
import { stopBackgroundHostForHome } from './background-host-cleanup.ts';
import { closeAppBounded } from './electron-cleanup.ts';
import { DEFAULT_LAUNCH_TIMEOUT_MS, type DesktopTarget } from './launch-desktop.ts';

const gatewayLock = { assess: assessLockHolder, holds: verdictHoldsLock };

export async function startPackagedBackgroundHost(
  target: DesktopTarget,
  env: NodeJS.ProcessEnv,
  testInfo: Pick<TestInfo, 'attach'>,
) {
  if (process.platform !== 'darwin' || target.appPath === undefined || !env.HOME)
    throw new Error(
      'The controlled background host needs a packaged macOS app and its launch HOME',
    );
  const paths = backgroundHostPaths(smokeDesktopProduct(target, env), env.HOME);
  const home = env.HOME;
  const cli = join(
    target.appPath,
    'Contents/Resources/app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/cli.mjs',
  );
  const { child, commandResult } = spawnUnderOwnerLifeline(
    resolveHelperBundleBinary(target.targetPath),
    [cli, 'host', '--host-kind', 'app', '--trigger', 'app'],
    {
      cwd: env.HOME,
      env: {
        ...env,
        ELECTRON_RUN_AS_NODE: '1',
        OPENKNOWLEDGE_CHANNEL: smokeDesktopProductName(target, env),
      },
    },
  );
  let launchError: Error | undefined;
  child.on('error', (error) => {
    launchError = error;
  });
  child.stdout.resume();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4_000);
  });
  let control: ControlClient | null = null;
  let commandStatus: CommandResult | null | undefined;
  const commandSettled = commandResult.then((status) => {
    commandStatus = status;
  });
  let gateway:
    | Exclude<Awaited<ReturnType<typeof inspectGatewayOwner>>, { kind: 'owner' }>
    | { kind: 'owner' | 'not-inspected' } = { kind: 'not-inspected' };
  const snapshot = () => ({
    gateway,
    stderr,
    commandStatus: commandStatus === undefined ? 'pending' : commandStatus,
    lifelineExitCode: child.exitCode,
    lifelineSignal: child.signalCode,
  });
  let startupFailure: ReturnType<typeof snapshot> | undefined;
  let stop: 'not-requested' | 'completed' | 'failed' = 'not-requested';
  const describe = () =>
    JSON.stringify(
      startupFailure === undefined
        ? snapshot()
        : { startupFailure, cleanup: { stop, ...snapshot() } },
    );
  const attachDiagnostics = async () => {
    await testInfo.attach('controlled-startup-host', {
      body: describe(),
      contentType: 'application/json',
    });
    let hostLog: Buffer | string;
    try {
      hostLog = readFileSync(paths.logPath);
    } catch (error) {
      hostLog = `Host log could not be read: ${String(error)}`;
    }
    await testInfo.attach('controlled-startup-host-log', {
      body: hostLog,
      contentType: 'text/plain',
    });
  };
  const close = async () => {
    const failures: unknown[] = [];
    try {
      await stopBackgroundHostForHome(home);
      stop = 'completed';
    } catch (error) {
      stop = 'failed';
      failures.push(error);
    }
    control?.close();
    child.stdin.destroy();
    try {
      await closeAppBounded(child, { gracefulMs: 5_000 });
      await commandSettled;
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0)
      throw new AggregateError(failures, `Controlled startup host cleanup failed: ${describe()}`);
  };
  try {
    await expect
      .poll(
        async () => {
          if (launchError) throw launchError;
          if (child.exitCode !== null || child.signalCode !== null)
            throw new Error(`The controlled startup host exited: ${stderr}`);
          const owner = await inspectGatewayOwner(paths, {
            client: 'cli',
            version: 'smoke-background-host',
            lock: gatewayLock,
          });
          gateway = owner.kind === 'owner' ? { kind: 'owner' } : owner;
          if (owner.kind !== 'owner') return false;
          control = owner.control;
          return true;
        },
        { timeout: DEFAULT_LAUNCH_TIMEOUT_MS },
      )
      .toBe(true);
    return {
      close,
      attachDiagnostics,
    };
  } catch (error) {
    startupFailure = snapshot();
    const failures: unknown[] = [error];
    try {
      await close();
    } catch (cleanupError) {
      failures.push(cleanupError);
    }
    try {
      await attachDiagnostics();
    } catch (attachmentError) {
      failures.push(attachmentError);
    }
    throw new AggregateError(failures, `Controlled startup owner failed: ${describe()}`);
  }
}
