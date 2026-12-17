import {
  DESKTOP_PRODUCTS,
  type DesktopProductName,
  defaultToDevChannel,
  type InstalledDesktopProductName,
  OK_CHANNEL_ENV,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';

export function applyUnpackagedDevChannel(
  env: Record<string, string | undefined>,
  isPackaged: boolean,
  variantProduct: InstalledDesktopProductName,
): void {
  if (isPackaged) return;
  if (variantProduct === 'oss') {
    env[OK_CHANNEL_ENV] = variantProduct;
    return;
  }
  if (env.OK_DESKTOP_E2E_SMOKE !== '1') {
    defaultToDevChannel(env);
    return;
  }
  if (variantProduct !== 'stable' && !env[OK_CHANNEL_ENV]?.trim()) {
    env[OK_CHANNEL_ENV] = variantProduct;
  }
}

export function desktopChannel(
  isPackaged: boolean,
  variantProduct: InstalledDesktopProductName,
  env: Record<string, string | undefined> = process.env,
): DesktopProductName {
  return variantProduct === 'oss' || isPackaged || !env[OK_CHANNEL_ENV]?.trim()
    ? variantProduct
    : resolveDesktopProductName(env);
}

export function desktopProtocolScheme(
  isPackaged: boolean,
  variantProduct: InstalledDesktopProductName,
  env: Record<string, string | undefined> = process.env,
): string {
  return DESKTOP_PRODUCTS[desktopChannel(isPackaged, variantProduct, env)].protocolScheme;
}
