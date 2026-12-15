import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESKTOP_VARIANTS, parseDesktopVariantName } from '../../../src/shared/desktop-variant.ts';

export const PACKAGED_APP_ENV = 'OK_DESKTOP_PACKAGED_APP';

export const UNREACHABLE_CLOUD_ORIGIN = 'http://127.0.0.1:9';

export const UNREACHABLE_UPDATE_FEED = 'http://127.0.0.1:9/';

export function cloudOriginForLaunch(env: NodeJS.ProcessEnv): string {
  const named = env.OK_CLOUD_ORIGIN;
  return named === undefined || named.trim() === '' ? UNREACHABLE_CLOUD_ORIGIN : named;
}

export const CREDENTIAL_SEED_ENV = 'OK_CLOUD_TEST_CREDENTIAL_SEED';

export const NOBODY_SIGNED_IN_SEED = '[]';

export function credentialSeedForLaunch(env: NodeJS.ProcessEnv): string | undefined {
  const named = env[CREDENTIAL_SEED_ENV];
  if (named !== undefined) return named;
  return cloudOriginForLaunch(env) === UNREACHABLE_CLOUD_ORIGIN ? NOBODY_SIGNED_IN_SEED : undefined;
}

const HELPERS_DIR = dirname(fileURLToPath(import.meta.url));

export const DESKTOP_ROOT = resolve(HELPERS_DIR, '..', '..', '..');

export const UNPACKAGED_MAIN_ENTRY = join(DESKTOP_ROOT, 'out', 'main', 'index.js');

export const UNPACKAGED_APP_FOLDER = DESKTOP_ROOT;

export function builtVariant(env: NodeJS.ProcessEnv = process.env) {
  return DESKTOP_VARIANTS[parseDesktopVariantName(env.OK_DESKTOP_VARIANT)];
}

export function defaultLocalPackagedApp(env: NodeJS.ProcessEnv = process.env): string {
  return join(DESKTOP_ROOT, 'dist-desktop', 'mac-arm64', `${builtVariant(env).productName}.app`);
}

export type DesktopLaunchMode = 'packaged' | 'unpackaged';

export interface DesktopTarget {
  mode: DesktopLaunchMode;
  appPath?: string;
  targetPath: string;
  readonly exists: boolean;
  missingReason: string;
}

export interface ResolveDesktopTargetOptions {
  env?: NodeJS.ProcessEnv;
  requirePackaged?: boolean;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
}

export function executableForAppBundle(appPath: string): string {
  return join(appPath, 'Contents', 'MacOS', basename(appPath, '.app'));
}

function probedOnRead(target: Omit<DesktopTarget, 'exists'>): DesktopTarget {
  return {
    ...target,
    get exists() {
      return existsSync(target.targetPath);
    },
  };
}

export function windowsPackagedExecutable(env: NodeJS.ProcessEnv = process.env): string {
  return `${builtVariant(env).productName}.exe`;
}

function defaultPackagedAppPath(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture,
  env: NodeJS.ProcessEnv,
): string {
  if (platform === 'win32') {
    if (arch === 'x64') return join(DESKTOP_ROOT, 'dist-desktop', 'win-unpacked');
    if (arch === 'arm64') return join(DESKTOP_ROOT, 'dist-desktop', 'win-arm64-unpacked');
    throw new Error(`No local Windows packaged desktop target for architecture ${arch}`);
  }
  if (platform !== 'linux') return defaultLocalPackagedApp(env);
  if (arch === 'x64') return join(DESKTOP_ROOT, 'dist-desktop', 'linux-unpacked');
  if (arch === 'arm64') return join(DESKTOP_ROOT, 'dist-desktop', 'linux-arm64-unpacked');
  throw new Error(`No local Linux packaged desktop target for architecture ${arch}`);
}

function packagedExecutable(
  appPath: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string {
  if (platform === 'linux') return join(appPath, builtVariant(env).linuxExecutableName);
  if (platform === 'win32') return join(appPath, windowsPackagedExecutable(env));
  return executableForAppBundle(appPath);
}

export function resolveDesktopTarget(options: ResolveDesktopTargetOptions = {}): DesktopTarget {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const override = env[PACKAGED_APP_ENV];
  const appPath =
    override && override.length > 0
      ? resolve(override)
      : options.requirePackaged
        ? defaultPackagedAppPath(platform, arch, env)
        : undefined;

  if (appPath !== undefined) {
    const targetPath = packagedExecutable(appPath, platform, env);
    return probedOnRead({
      mode: 'packaged',
      appPath,
      targetPath,
      missingReason: `Packaged desktop build missing at ${targetPath} — build a packaged app, or point ${PACKAGED_APP_ENV} at one.`,
    });
  }

  return probedOnRead({
    mode: 'unpackaged',
    targetPath: UNPACKAGED_MAIN_ENTRY,
    missingReason: `Main build missing at ${UNPACKAGED_MAIN_ENTRY} — run "pnpm run build:desktop" first.`,
  });
}
