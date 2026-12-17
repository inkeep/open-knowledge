import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DESKTOP_PRODUCTS, type InstalledDesktopProductName } from '@inkeep/openknowledge-core';
import { deriveInstanceUserDataDir } from './instance-isolation.ts';

type StoragePath = 'home' | 'appData' | 'userData' | 'sessionData' | 'logs' | 'crashDumps';

export function checkoutCliEntry(mainDir: string) {
  return join(mainDir, '../../../cli/dist/cli.mjs');
}

export function initializeOssCheckout(
  app: { getPath(name: 'appData'): string; setPath(name: StoragePath, path: string): void },
  mainDir: string,
): string | undefined {
  const entry = checkoutCliEntry(mainDir);
  if (!existsSync(entry) || !existsSync(join(mainDir, '../../../cli/project/openknowledge.mjs')))
    return 'Build the workspace CLI before starting OpenKnowledge-OSS from this checkout.';
  if (process.env.OK_LOCAL_DEV_PROFILE !== undefined) return undefined;
  const checkout = createHash('sha256').update(mainDir).digest('hex').slice(0, 16);
  const root = join(app.getPath('appData'), `${DESKTOP_PRODUCTS.oss.productName} Dev`, checkout);
  for (const key of ['userData', 'sessionData', 'logs', 'crashDumps'] as const) {
    const directory = join(root, key);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    app.setPath(key, directory);
  }
  return undefined;
}

export function initializeLocalDesktopDev(
  app: { isPackaged: boolean; setPath(name: StoragePath, path: string): void },
  variant: InstalledDesktopProductName,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const profile = env.OK_LOCAL_DEV_PROFILE;
  if (profile === undefined) return undefined;
  if (app.isPackaged)
    return `OK_LOCAL_DEV_PROFILE requires an unpackaged development app; got the packaged ${variant} app`;
  if (
    !isAbsolute(profile) ||
    resolve(profile) === resolve('/') ||
    resolve(profile) === userInfo().homedir
  )
    return `OK_LOCAL_DEV_PROFILE must be a dedicated absolute directory, not the filesystem root or your home directory; got "${profile}"`;
  const home = join(resolve(profile), 'home');
  if (env.HOME !== home)
    return `HOME must be "${home}" when OK_LOCAL_DEV_PROFILE is set; got "${env.HOME}"`;
  const origin = URL.parse(env.OK_CLOUD_ORIGIN ?? '');
  if (
    !(variant === 'oss' && !env.OK_CLOUD_ORIGIN?.trim()) &&
    (!origin ||
      origin.origin !== env.OK_CLOUD_ORIGIN ||
      !['http:', 'https:'].includes(origin.protocol) ||
      !(
        ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) ||
        /^[a-z0-9-]+\.localtest\.me$/.test(origin.hostname)
      ))
  )
    return `OK_CLOUD_ORIGIN must be a local origin such as https://<name>.localtest.me:<port>; got "${env.OK_CLOUD_ORIGIN}"`;
  mkdirSync(home, { recursive: true });
  const resolvedHome = realpathSync(home);
  if (resolvedHome !== home)
    return `HOME "${home}" must not traverse symbolic links; it resolves to "${resolvedHome}"`;
  env.OPENKNOWLEDGE_RECLAIM_DISABLE = '1';
  delete env.OK_M6B_FORCE;
  delete env.OK_UPDATER_FORCE_DEV;
  delete env.OPENKNOWLEDGE_UPDATER_FEED_URL;
  const variantRoot = join(profile, variant);
  const baseUserData = join(variantRoot, DESKTOP_PRODUCTS[variant].productName);
  const userData =
    origin === null
      ? baseUserData
      : (deriveInstanceUserDataDir(baseUserData, origin.hostname.replace(/\.localtest\.me$/, '')) ??
        baseUserData);
  const paths = {
    home,
    appData: join(profile, 'appData'),
    userData,
    sessionData: join(variantRoot, 'sessionData'),
    logs: join(variantRoot, 'logs'),
    crashDumps: join(variantRoot, 'crashDumps'),
  };
  for (const directory of Object.values(paths)) {
    mkdirSync(directory, { recursive: true });
    if (realpathSync(directory) !== directory)
      return `Local Desktop storage must not traverse symbolic links: "${directory}"`;
  }
  for (const path of Object.keys(paths) as StoragePath[]) app.setPath(path, paths[path]);
  return undefined;
}

export function localDesktopIsolation(env: NodeJS.ProcessEnv = process.env): {
  isolated: boolean;
} {
  return { isolated: env.OK_LOCAL_DEV_PROFILE !== undefined };
}
