import {
  DESKTOP_PRODUCTS,
  type DesktopProductName,
  defaultToDevChannel,
  OK_CHANNEL_ENV,
  type PackagedDesktopProductName,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core/constants/product';

export function applyUnpackagedDevChannel(
  env: Record<string, string | undefined>,
  isPackaged: boolean,
  variantProduct: PackagedDesktopProductName,
): void {
  if (isPackaged) return;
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
  variantProduct: PackagedDesktopProductName,
  env: Record<string, string | undefined> = process.env,
): DesktopProductName {
  return isPackaged || !env[OK_CHANNEL_ENV]?.trim()
    ? variantProduct
    : resolveDesktopProductName(env);
}

export function desktopProtocolScheme(
  isPackaged: boolean,
  variantProduct: PackagedDesktopProductName,
  env: Record<string, string | undefined> = process.env,
): string {
  return DESKTOP_PRODUCTS[desktopChannel(isPackaged, variantProduct, env)].protocolScheme;
}
