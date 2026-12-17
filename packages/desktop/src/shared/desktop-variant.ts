import { DESKTOP_PRODUCTS, type PackagedDesktopProductName } from '@inkeep/openknowledge-core';
import { ISOLATED_PROFILE } from '@inkeep/openknowledge-core/constants/product';
import {
  DESKTOP_VARIANT_NAMES,
  EXPECTED_DESKTOP_VARIANTS,
} from '@inkeep/openknowledge-core/desktop-build';

type OfficialDesktopVariantName = (typeof DESKTOP_VARIANT_NAMES)[number];
export type DesktopVariantName = OfficialDesktopVariantName | 'oss';

export interface DesktopVariantIdentity {
  readonly name: PackagedDesktopProductName;
  readonly appId: string;
  readonly productName: string;
  readonly artifactName: string;
  readonly packageName: string;
  readonly protocolScheme: string;
  readonly updateChannel: 'latest' | 'beta' | 'cloud';
  readonly feedChannel: 'latest' | 'beta' | 'beta-product' | 'cloud';
  readonly instanceLabel: string | null;
  readonly macIconPath: string;
  readonly windowsIconPath: string;
  readonly linuxIconsPath: string;
  readonly linuxExecutableName: string;
  readonly linuxPackageNames: {
    readonly deb: string;
    readonly rpm: string;
  };
  readonly retiredLinuxPackageNames: {
    readonly deb: readonly string[];
    readonly rpm: readonly string[];
  };
  readonly cliCommandName: string;
  readonly retiredCliCommandNames: readonly string[];
  readonly mcpLauncher: 'standard' | 'cloud';
}

const DESKTOP_PRODUCT_VARIANTS = {
  stable: {
    name: 'stable',
    appId: DESKTOP_PRODUCTS.stable.appId,
    productName: DESKTOP_PRODUCTS.stable.productName,
    artifactName: 'OpenKnowledge',
    packageName: DESKTOP_PRODUCTS.stable.packageName,
    protocolScheme: DESKTOP_PRODUCTS.stable.protocolScheme,
    updateChannel: 'latest',
    feedChannel: 'latest',
    instanceLabel: null,
    macIconPath: 'build/okglass.icon',
    windowsIconPath: 'build/icon.ico',
    linuxIconsPath: 'build/linux-icons',
    linuxExecutableName: DESKTOP_PRODUCTS.stable.linuxExecutableName,
    linuxPackageNames: DESKTOP_PRODUCTS.stable.linuxPackageNames,
    retiredLinuxPackageNames: DESKTOP_PRODUCTS.stable.retiredLinuxPackageNames,
    cliCommandName: DESKTOP_PRODUCTS.stable.cliCommandName,
    retiredCliCommandNames: DESKTOP_PRODUCTS.stable.retiredCliCommandNames,
    mcpLauncher: 'standard',
  },
  beta: {
    name: 'beta',
    appId: DESKTOP_PRODUCTS.beta.appId,
    productName: DESKTOP_PRODUCTS.beta.productName,
    artifactName: 'OpenKnowledge-Beta',
    packageName: DESKTOP_PRODUCTS.beta.packageName,
    protocolScheme: DESKTOP_PRODUCTS.beta.protocolScheme,
    updateChannel: 'beta',
    feedChannel: 'beta-product',
    instanceLabel: 'Beta',
    macIconPath: 'build/okglass-beta.icon',
    windowsIconPath: 'build/icon-beta.ico',
    linuxIconsPath: 'build/linux-icons-beta',
    linuxExecutableName: DESKTOP_PRODUCTS.beta.linuxExecutableName,
    linuxPackageNames: DESKTOP_PRODUCTS.beta.linuxPackageNames,
    retiredLinuxPackageNames: DESKTOP_PRODUCTS.beta.retiredLinuxPackageNames,
    cliCommandName: DESKTOP_PRODUCTS.beta.cliCommandName,
    retiredCliCommandNames: DESKTOP_PRODUCTS.beta.retiredCliCommandNames,
    mcpLauncher: 'standard',
  },
  cloud: {
    name: 'cloud',
    appId: DESKTOP_PRODUCTS.cloud.appId,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    artifactName: ISOLATED_PROFILE
      ? `OpenKnowledge-Internal-${ISOLATED_PROFILE.id}`
      : 'OpenKnowledge-Cloud',
    packageName: DESKTOP_PRODUCTS.cloud.packageName,
    protocolScheme: DESKTOP_PRODUCTS.cloud.protocolScheme,
    updateChannel: 'cloud',
    feedChannel: 'cloud',
    instanceLabel: ISOLATED_PROFILE ? 'Internal' : 'Cloud',
    macIconPath: 'build/okglass.icon',
    windowsIconPath: 'build/icon.ico',
    linuxIconsPath: 'build/linux-icons',
    linuxExecutableName: DESKTOP_PRODUCTS.cloud.linuxExecutableName,
    linuxPackageNames: DESKTOP_PRODUCTS.cloud.linuxPackageNames,
    retiredLinuxPackageNames: DESKTOP_PRODUCTS.cloud.retiredLinuxPackageNames,
    cliCommandName: DESKTOP_PRODUCTS.cloud.cliCommandName,
    retiredCliCommandNames: DESKTOP_PRODUCTS.cloud.retiredCliCommandNames,
    mcpLauncher: 'cloud',
  },
} as const satisfies Record<PackagedDesktopProductName, DesktopVariantIdentity>;

export const DESKTOP_VARIANTS = {
  ...DESKTOP_PRODUCT_VARIANTS,
  oss: {
    ...DESKTOP_PRODUCTS.oss,
    artifactName: 'OpenKnowledge-OSS',
    updateChannel: null,
    feedChannel: null,
    instanceLabel: 'OSS',
    macIconPath: 'build/okglass.icon',
    windowsIconPath: 'build/icon.ico',
    linuxIconsPath: 'build/linux-icons',
    mcpLauncher: 'standard',
  },
  'legacy-beta': {
    ...DESKTOP_PRODUCT_VARIANTS.stable,
    updateChannel: 'beta',
    feedChannel: 'beta',
  },
} as const satisfies Record<OfficialDesktopVariantName, DesktopVariantIdentity> & {
  oss: Omit<DesktopVariantIdentity, 'name' | 'updateChannel' | 'feedChannel'> & {
    name: 'oss';
    updateChannel: null;
    feedChannel: null;
  };
};

export function usesLegacyBetaInstallers(
  variant: Pick<DesktopVariantIdentity | typeof DESKTOP_VARIANTS.oss, 'name' | 'feedChannel'>,
): boolean {
  return variant.name === 'stable' && variant.feedChannel === 'beta';
}

export function parseDesktopVariantName(raw: string | undefined): OfficialDesktopVariantName {
  const normalized = raw?.trim().toLowerCase() || 'stable';
  if ((DESKTOP_VARIANT_NAMES as readonly string[]).includes(normalized)) {
    return normalized as OfficialDesktopVariantName;
  }
  throw new Error(
    `Unsupported OK_DESKTOP_VARIANT=${JSON.stringify(raw)}. Expected ${EXPECTED_DESKTOP_VARIANTS}.`,
  );
}

declare const __OK_DESKTOP_VARIANT__: string | undefined;

declare const __OK_UPDATE_ELIGIBILITY__: 'vendor' | 'self-managed';

const compiledVariant =
  typeof __OK_DESKTOP_VARIANT__ === 'string' ? __OK_DESKTOP_VARIANT__ : undefined;
export const DESKTOP_VARIANT =
  DESKTOP_VARIANTS[compiledVariant === 'oss' ? 'oss' : parseDesktopVariantName(compiledVariant)];
export const UPDATE_ELIGIBILITY =
  typeof __OK_UPDATE_ELIGIBILITY__ === 'undefined' ? 'vendor' : __OK_UPDATE_ELIGIBILITY__;
