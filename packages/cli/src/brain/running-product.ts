import { AGENT_ASKS_USER } from '@inkeep/openknowledge-core/brain-discovery';
import { appUpdateAdvice } from '@inkeep/openknowledge-core/cloud-constants';
import {
  DESKTOP_PRODUCTS,
  type DesktopProduct,
  type DesktopProductName,
  desktopDownloadUrl,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';

export function brainCliProductName(
  execPath: string = process.execPath,
  env: NodeJS.ProcessEnv = process.env,
): DesktopProductName {
  return resolveDesktopProductName(env, execPath);
}

export function brainCliProduct(execPath: string = process.execPath): DesktopProduct {
  return DESKTOP_PRODUCTS[brainCliProductName(execPath)];
}

export function brainCliDownloadUrl(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string {
  return desktopDownloadUrl(brainCliProductName(execPath), platform);
}

export function brainCliUpdateAdvice(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): string {
  return appUpdateAdvice(
    DESKTOP_PRODUCTS[brainCliProductName(execPath)].cliCommandName,
    brainCliDownloadUrl(execPath, platform),
  );
}

export function earlierBackgroundProcessAdvice(): string {
  const { productName } = brainCliProduct();
  return `Update ${productName} and open the app, which replaces the earlier background process. Without the app, that process ends by itself once nothing has used it for ten minutes. Then try again. ${AGENT_ASKS_USER}`;
}

export function backgroundProcessRestartAdvice(): string {
  const { productName, cliCommandName } = brainCliProduct();
  return `Quit ${productName} from the menu bar or tray and open it again. Without the app, the background process ends by itself once nothing has used it for ten minutes, which \`${cliCommandName} ps\` shows without counting as a use. Then try again, or update ${productName}. ${AGENT_ASKS_USER}`;
}
