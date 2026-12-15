import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { EPHEMERAL_BRAIN_DIR_PREFIX } from '@inkeep/openknowledge-core/brain-discovery';
import {
  OPENKNOWLEDGE_BRAIN_MARKER,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import {
  DESKTOP_PRODUCTS,
  type DesktopProduct,
  type DesktopProductName,
  OK_CHANNEL_ENV,
  type PackagedDesktopProductName,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ElectronApplication } from '@playwright/test';
import { applyUnpackagedDevChannel } from '../../../src/main/dev-channel.ts';
import { DESKTOP_VARIANTS, parseDesktopVariantName } from '../../../src/shared/desktop-variant.ts';
import {
  type DesktopTarget,
  executableForAppBundle,
  resolveDesktopTarget,
  UNPACKAGED_APP_FOLDER,
} from './desktop-target.ts';

export const APP_PRODUCT_READ_BOUND_MS = 5_000;

export function builtVariantProduct(
  env: NodeJS.ProcessEnv = process.env,
): PackagedDesktopProductName {
  return DESKTOP_VARIANTS[parseDesktopVariantName(env.OK_DESKTOP_VARIANT)].name;
}

export const CLOUD_VARIANT_BUILD = builtVariantProduct() === 'cloud';

export function unpackagedAppProduct(env: NodeJS.ProcessEnv = process.env): DesktopProductName {
  const appEnv: Record<string, string | undefined> = { ...env };
  applyUnpackagedDevChannel(appEnv, false, builtVariantProduct(env));
  return resolveDesktopProductName(appEnv, '');
}

export function smokeDesktopProductName(
  target?: DesktopTarget,
  env: NodeJS.ProcessEnv = process.env,
): DesktopProductName {
  const { appPath, targetPath } = target ?? resolveDesktopTarget({ env });
  if (appPath === undefined) return unpackagedAppProduct(env);
  return resolveDesktopProductName(
    env,
    appPath.endsWith('.app') ? executableForAppBundle(appPath) : targetPath,
  );
}

export function smokeDesktopProduct(
  target?: DesktopTarget,
  env: NodeJS.ProcessEnv = process.env,
): DesktopProduct {
  return DESKTOP_PRODUCTS[smokeDesktopProductName(target, env)];
}

export function smokeUserHomeDir(
  home: string,
  target?: DesktopTarget,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(home, smokeDesktopProduct(target, env).userHomeDirName);
}

export function smokeBrainStateDir(
  brainDir: string,
  home: string,
  target?: DesktopTarget,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const product = smokeDesktopProductName(target, env);
  if (product !== 'cloud' || basename(brainDir).startsWith(EPHEMERAL_BRAIN_DIR_PREFIX)) {
    return brainDir;
  }
  const key = createHash('sha256').update(realpathSync.native(brainDir)).digest('hex').slice(0, 32);
  return join(home, DESKTOP_PRODUCTS.cloud.userHomeDirName, 'folders', key);
}

export function smokeBrainMarker(
  brainDir: string,
  home: string,
  target?: DesktopTarget,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const stateDir = smokeBrainStateDir(brainDir, home, target, env);
  return stateDir === brainDir
    ? join(brainDir, OPENKNOWLEDGE_BRAIN_MARKER)
    : join(stateDir, OPENKNOWLEDGE_DIR);
}

export function seedExistingBrain(brainDir: string, home: string, target?: DesktopTarget): void {
  mkdirSync(brainDir, { recursive: true });
  const stateDir = smokeBrainStateDir(brainDir, home, target);
  if (stateDir !== brainDir) {
    mkdirSync(join(stateDir, OPENKNOWLEDGE_DIR), { recursive: true });
    return;
  }
  const settingsFile = join(brainDir, OPENKNOWLEDGE_BRAIN_MARKER);
  mkdirSync(dirname(settingsFile), { recursive: true });
  writeFileSync(settingsFile, 'schemaVersion: 1\n');
}

export function brainOpenLink(
  brainDir: string,
  path: DocumentPath,
  target?: DesktopTarget,
): string {
  const { protocolScheme } = smokeDesktopProduct(target);
  return `${protocolScheme}://open?project=${encodeURIComponent(brainDir)}&path=${encodeURIComponent(path)}`;
}

export type AppLaunch = 'unpackaged' | 'packaged';

export function appLaunchOf(spawnargs: readonly string[]): AppLaunch {
  const quotedFolder = `"${UNPACKAGED_APP_FOLDER}"`;
  return spawnargs.some((arg) => arg === UNPACKAGED_APP_FOLDER || arg.includes(quotedFolder))
    ? 'unpackaged'
    : 'packaged';
}

export interface AppMainIdentity {
  readonly home: string | null;
  readonly channel: string | null;
  readonly execPath: string;
  readonly packaged: boolean;
}

export type AppProductRead =
  | {
      readonly kind: 'read';
      readonly pid: number | undefined;
      readonly launch: AppLaunch;
      readonly product: DesktopProductName;
      readonly home: string | null;
      readonly channel: string | null;
      readonly executable: string;
      readonly packaged: boolean;
    }
  | {
      readonly kind: 'unread';
      readonly pid: number | undefined;
      readonly launch: AppLaunch;
      readonly reason: string;
    };

export interface PendingAppProductRead {
  readonly pid: number | undefined;
  readonly launch: AppLaunch;
  readonly settled: Promise<AppProductRead>;
}

export function appProductOf(
  pid: number | undefined,
  launch: AppLaunch,
  main: AppMainIdentity,
): AppProductRead {
  return {
    kind: 'read',
    pid,
    launch,
    product: resolveDesktopProductName(
      main.channel === null ? {} : { [OK_CHANNEL_ENV]: main.channel },
      main.execPath,
    ),
    home: main.home,
    channel: main.channel,
    executable: basename(main.execPath),
    packaged: main.packaged,
  };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function startAppProductRead(app: ElectronApplication): PendingAppProductRead {
  const { pid, spawnargs } = app.process();
  const launch = appLaunchOf(spawnargs);
  const settled = app
    .evaluate(
      ({ app: electronApp }, channelKey): AppMainIdentity => ({
        home: (process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME) ?? null,
        channel: process.env[channelKey] ?? null,
        execPath: process.execPath,
        packaged: electronApp.isPackaged,
      }),
      OK_CHANNEL_ENV,
    )
    .then((main) => appProductOf(pid, launch, main))
    .catch(
      (error: unknown): AppProductRead => ({
        kind: 'unread',
        pid,
        launch,
        reason: reasonOf(error),
      }),
    );
  return { pid, launch, settled };
}

export async function settleAppProductReads(
  pending: readonly PendingAppProductRead[],
  boundMs = APP_PRODUCT_READ_BOUND_MS,
): Promise<AppProductRead[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), boundMs);
  });
  try {
    return await Promise.all(
      pending.map(async ({ pid, launch, settled }): Promise<AppProductRead> => {
        const read = await Promise.race([settled, expired]);
        return read === 'expired'
          ? {
              kind: 'unread',
              pid,
              launch,
              reason: `main did not answer within ${boundMs} ms of teardown`,
            }
          : read;
      }),
    );
  } finally {
    clearTimeout(timer);
  }
}

function appProductLine(read: AppProductRead, jobProduct: PackagedDesktopProductName): string {
  const app = `pid=${read.pid ?? 'unknown'} launch=${read.launch}`;
  if (read.kind === 'unread') {
    return `[app-product] ${app} product=unread job=${jobProduct} reason=${JSON.stringify(read.reason)}`;
  }
  return `[app-product] ${app} product=${read.product} job=${jobProduct} channel=${read.channel ?? 'unset'} executable=${read.executable} packaged=${read.packaged}`;
}

function appProductFailure(
  read: AppProductRead,
  jobProduct: PackagedDesktopProductName,
): string | undefined {
  if (read.kind === 'unread') {
    if (read.launch === 'packaged') return undefined;
    return `The unpackaged app's main (pid ${read.pid ?? 'unknown'}) did not report which product it resolved (${read.reason}), so this run cannot show it tested the ${jobProduct} product.`;
  }
  if (read.packaged || read.product === jobProduct) return undefined;
  return `The unpackaged app (pid ${read.pid ?? 'unknown'}) resolved the ${read.product} product, but this run built the ${jobProduct} variant, so it is testing the wrong product.`;
}

export function reportAppProducts(
  reads: readonly AppProductRead[],
  jobProduct: PackagedDesktopProductName,
  log: (line: string) => void = console.log,
): string[] {
  const failures: string[] = [];
  for (const read of reads) {
    log(appProductLine(read, jobProduct));
    const failure = appProductFailure(read, jobProduct);
    if (failure !== undefined) failures.push(failure);
  }
  return failures;
}
