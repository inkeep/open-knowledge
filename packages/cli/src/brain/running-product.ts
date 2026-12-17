import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AGENT_ASKS_USER, readDesktopBuild } from '@inkeep/openknowledge-core/brain-discovery';
import { appUpdateAdvice } from '@inkeep/openknowledge-core/cloud-constants';
import {
  DESKTOP_PRODUCTS,
  type DesktopProduct,
  type DesktopProductName,
  desktopDownloadUrl,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';
import { ossBuildFor, packagedAppRoot } from './cli-install-kind.ts';

export function brainCliProductName(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): DesktopProductName {
  return resolveDesktopProductName(env, execPath);
}

export function brainCliProduct(execPath: string = process.execPath): DesktopProduct {
  return DESKTOP_PRODUCTS[brainCliProductName(execPath)];
}

export function removalAppName(product: DesktopProduct): string {
  return product === DESKTOP_PRODUCTS.oss
    ? product.productName
    : DESKTOP_PRODUCTS.stable.productName;
}

export const REBUILD_ADVICE = 'Rebuild from newer source and reopen the app';
export const DEVICE_ADVICE =
  'This installation works with local brains only. Set OK_CLOUD_ORIGIN, then quit OpenKnowledge-OSS completely, including the menu bar or tray icon, and reopen it to connect Cloud.';

export function cliUpdateEligibility(execPath = process.execPath) {
  const slot = brainCliProductName(execPath);
  const entry = process.argv[1] ?? '';
  if (slot === 'oss') return ossBuildFor(entry).updates;
  const root = packagedAppRoot(entry);
  return root !== null && existsSync(join(root, 'desktop-build.json'))
    ? readDesktopBuild(root, slot).updates
    : 'vendor';
}

export function brainCliDownloadUrl(
  product: Exclude<DesktopProductName, 'oss'>,
  platform: NodeJS.Platform = process.platform,
): string {
  return desktopDownloadUrl(product, platform);
}

export function brainCliUpdateAdvice(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string {
  const product = brainCliProductName(execPath);
  if (product === 'oss') return REBUILD_ADVICE;
  return appUpdateAdvice(
    DESKTOP_PRODUCTS[product].cliCommandName,
    brainCliDownloadUrl(product, platform),
  );
}

export function earlierBackgroundProcessAdvice(): string {
  const { productName } = brainCliProduct();
  const update =
    cliUpdateEligibility() === 'self-managed'
      ? REBUILD_ADVICE
      : `Update ${productName} and open the app`;
  return `${update}, which replaces the earlier background process. Without the app, that process ends by itself once nothing has used it for ten minutes. Then try again. ${AGENT_ASKS_USER}`;
}

export function backgroundProcessRestartAdvice(): string {
  const { productName, cliCommandName } = brainCliProduct();
  const retry =
    cliUpdateEligibility() === 'self-managed'
      ? `Then try again. ${REBUILD_ADVICE} if the problem continues.`
      : `Then try again, or update ${productName}.`;
  return `Quit ${productName} from the menu bar or tray and open it again. Without the app, the background process ends by itself once nothing has used it for ten minutes, which \`${cliCommandName} ps\` shows without counting as a use. ${retry} ${AGENT_ASKS_USER}`;
}
