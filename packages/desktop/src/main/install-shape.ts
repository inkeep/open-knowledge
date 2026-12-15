import { realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { wrapperPathInBundle } from './bundle-paths.ts';
import { isPathWithinBrain } from './path-containment.ts';

export type InstallShape =
  | { kind: 'mac-bundle'; wrapperPath: string }
  | { kind: 'windows'; installRoot: string; wrapperPath: string }
  | { kind: 'linux'; installRoot: string; wrapperPath: string }
  | { kind: 'appimage' }
  | { kind: 'unsupported' };

export function appImagePathForExecutable(
  executablePath: string,
  env: Record<string, string | undefined>,
): string | undefined {
  const { APPDIR: appDir, APPIMAGE: appImage } = env;
  if (!appDir || !appImage || !posix.isAbsolute(appImage)) return undefined;
  if (posix.resolve(appDir) === '/') return undefined;
  if (isPathWithinBrain(executablePath, appDir, 'linux')) return appImage;

  try {
    const canonicalAppDir = realpathSync.native(appDir);
    if (canonicalAppDir !== '/' && isPathWithinBrain(executablePath, canonicalAppDir, 'linux')) {
      return appImage;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function classifyInstallShape(
  platform: 'darwin' | 'win32' | 'linux' | string,
  executablePath: string,
  env: Record<string, string | undefined>,
): InstallShape {
  if (platform === 'darwin') {
    if (!/\.app\/Contents\/MacOS\/[^/]+$/.test(executablePath)) return { kind: 'unsupported' };
    return {
      kind: 'mac-bundle',
      wrapperPath: wrapperPathInBundle(executablePath, platform),
    };
  }
  if (platform === 'win32') {
    if (!/\.exe$/i.test(executablePath)) return { kind: 'unsupported' };
    return {
      kind: 'windows',
      installRoot: win32.dirname(executablePath),
      wrapperPath: wrapperPathInBundle(executablePath, platform),
    };
  }
  if (platform === 'linux') {
    if (!executablePath.startsWith('/')) return { kind: 'unsupported' };
    if (appImagePathForExecutable(executablePath, env)) return { kind: 'appimage' };
    return {
      kind: 'linux',
      installRoot: posix.dirname(executablePath),
      wrapperPath: wrapperPathInBundle(executablePath, platform),
    };
  }
  return { kind: 'unsupported' };
}

export function isSupportedInstallShape(
  platform: string,
  executablePath: string,
  env: Record<string, string | undefined>,
): boolean {
  const { kind } = classifyInstallShape(platform, executablePath, env);
  return kind !== 'appimage' && kind !== 'unsupported';
}

export function agentConnectionsAvailability(
  isPackaged: boolean,
  platform: string,
  executablePath: string,
  env: Record<string, string | undefined>,
): { available: boolean; devBuild: boolean } {
  if (env.OPENKNOWLEDGE_RECLAIM_DISABLE === '1') return { available: false, devBuild: false };
  if (!isPackaged && env.OK_M6B_FORCE !== '1') return { available: false, devBuild: true };
  return { available: isSupportedInstallShape(platform, executablePath, env), devBuild: false };
}
