import {
  DESKTOP_PRODUCTS,
  type DesktopProduct,
  desktopProductForCliCommand,
  userHomeDisplayPath,
} from '@inkeep/openknowledge-core/constants/product';

export function rendererDesktopProduct(): DesktopProduct {
  return desktopProductForCliCommand(
    typeof window === 'undefined' ? null : window.okDesktop?.cliCommandName,
  );
}

export function okCliCommandName(): string {
  return rendererDesktopProduct().cliCommandName;
}

export function okCliRunsFolderCommands(): boolean {
  return rendererDesktopProduct() !== DESKTOP_PRODUCTS.cloud;
}

export function okProductName(): string {
  return rendererDesktopProduct().productName;
}

export function okUserHomeLabel(...segments: string[]): string {
  return userHomeDisplayPath(rendererDesktopProduct(), ...segments);
}
