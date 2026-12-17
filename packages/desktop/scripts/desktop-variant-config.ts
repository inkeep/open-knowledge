import { APPLE_TEAM_ID } from '@inkeep/openknowledge-core';
import { ISOLATED_PROFILE } from '@inkeep/openknowledge-core/constants/product';
import { betaBuildVersion } from '@inkeep/openknowledge-core/desktop-build';
import { parse as parseYaml } from 'yaml';
import { DESKTOP_VARIANTS, type DesktopVariantName } from '../src/shared/desktop-variant.ts';

interface ResourceEntry {
  from: string;
  to: string;
  filter?: string[];
}

interface LinuxPackageTargetConfig {
  afterInstall: string;
  afterRemove: string;
  packageName?: string;
  depends?: string[];
  fpm?: string[];
}

interface BuilderConfig {
  appId: string;
  productName: string;
  fileAssociations?: unknown;
  extraMetadata?: Record<string, unknown>;
  protocols: Array<{ name: string; schemes: string[]; role?: string }>;
  publish: Array<{
    provider: string;
    owner: string;
    repo: string;
    channel: string;
  }>;
  mac: {
    identity?: string | null;
    icon: string;
    artifactName?: string;
    helperBundleId?: string;
    entitlements: string;
    provisioningProfile?: string;
    extraResources: ResourceEntry[];
    extraFiles: ResourceEntry[];
    extendInfo?: Record<string, unknown>;
  };
  win: { icon: string; extraResources: ResourceEntry[] };
  dmg: { artifactName: string };
  linux: {
    icon: string;
    artifactName: string;
    executableName: string;
    extraResources: ResourceEntry[];
  };
  nsis: { guid?: string; artifactName: string; include: string };
  deb: LinuxPackageTargetConfig;
  rpm: LinuxPackageTargetConfig;
  npmRebuild?: boolean;
}

export interface VariantConfigPaths {
  readonly includePath: string;
  readonly postInstallPath: string;
  readonly postRemovePath: string;
  readonly postTransactionPath: string;
  readonly localEntitlementsPath: string;
  readonly signedEntitlementsPath: string;
  readonly helperInfoPath: string;
  readonly profileAvailable: boolean;
}

function replaceRequired(
  source: string,
  search: string | RegExp,
  replacement: string,
  label: string,
): string {
  const found = typeof search === 'string' ? source.includes(search) : search.test(source);
  if (!found) throw new Error(`Desktop packaging template is missing ${label}.`);
  return source.replace(search, replacement);
}

function replaceAllRequired(
  source: string,
  search: string,
  replacement: string,
  label: string,
): string {
  if (!source.includes(search)) throw new Error(`Desktop packaging template is missing ${label}.`);
  return source.replaceAll(search, replacement);
}

export function parseBuilderConfig(text: string): BuilderConfig {
  return parseYaml(text) as BuilderConfig;
}

export function createVariantBuilderConfig(
  base: BuilderConfig,
  variantName: DesktopVariantName,
  paths: VariantConfigPaths,
  version: string,
): BuilderConfig {
  const variant = DESKTOP_VARIANTS[variantName];
  const config = structuredClone(base);
  config.appId = variant.appId;
  config.productName = variant.productName;
  config.extraMetadata = {
    ...config.extraMetadata,
    okDesktopVariant: variantName,
    productName: variant.productName,
    desktopName: `${variant.linuxExecutableName}.desktop`,
    ...(variant.name === 'stable' ? {} : { name: variant.packageName }),
    version,
  };
  config.protocols = [
    { name: `${variant.productName} URL`, schemes: [variant.protocolScheme], role: 'Editor' },
  ];
  const feed = variant.feedChannel;
  config.publish =
    feed === null || ISOLATED_PROFILE
      ? []
      : config.publish.map((entry) => ({ ...entry, channel: feed }));
  if (variant.name === 'oss') {
    delete config.fileAssociations;
    delete config.mac.extendInfo?.NSUserActivityTypes;
    config.mac.identity = null;
    config.mac.helperBundleId = variant.appId + '.helper';
    config.nsis.guid = '67f2fbd0-b651-4b0c-b1de-3a1d58eadd39';
  }
  config.mac.icon = variant.macIconPath;
  config.mac.artifactName = `${variant.artifactName}-\${version}-\${arch}-mac.\${ext}`;
  config.win.icon = variant.windowsIconPath;
  config.linux.icon = variant.linuxIconsPath;
  config.dmg.artifactName = `${variant.artifactName}-\${arch}.\${ext}`;
  config.nsis.artifactName = `${variant.artifactName}-Setup-\${arch}.\${ext}`;
  config.linux.artifactName = `${variant.artifactName}-\${arch}.\${ext}`;
  config.linux.executableName = variant.linuxExecutableName;
  config.deb.packageName = variant.linuxPackageNames.deb;
  config.rpm.packageName = variant.linuxPackageNames.rpm;
  config.deb.fpm = [
    ...(config.deb.fpm ?? []),
    ...variant.retiredLinuxPackageNames.deb.flatMap((name) => [
      '--replaces',
      name,
      '--conflicts',
      name,
      '--provides',
      name,
    ]),
  ];
  config.rpm.fpm = [
    ...(config.rpm.fpm ?? []),
    ...variant.retiredLinuxPackageNames.rpm.flatMap((name) => [
      '--replaces',
      name,
      '--provides',
      name,
    ]),
    '--rpm-posttrans',
    paths.postTransactionPath,
  ];
  config.nsis.include = paths.includePath;
  config.deb.afterInstall = paths.postInstallPath;
  config.deb.afterRemove = paths.postRemovePath;
  config.rpm.afterInstall = paths.postInstallPath;
  config.rpm.afterRemove = paths.postRemovePath;
  config.mac.extendInfo = {
    ...config.mac.extendInfo,
    NSMicrophoneUsageDescription: `A program running in ${variant.productName}'s terminal wants to use the microphone.`,
  };
  config.mac.extraFiles = [
    {
      from: paths.helperInfoPath,
      to: `Frameworks/${variant.productName} Server.app/Contents/Info.plist`,
    },
  ];
  if (ISOLATED_PROFILE) {
    if (variant.name !== 'cloud')
      throw new Error('Internal build needs the Cloud packaging layout.');
    config.mac.identity = null;
    delete config.mac.provisioningProfile;
    config.mac.entitlements = paths.localEntitlementsPath;
  } else if (variant.name === 'stable' || (variant.name !== 'oss' && paths.profileAvailable)) {
    config.mac.provisioningProfile =
      variant.name === 'stable'
        ? 'build/embedded.provisionprofile'
        : `build/embedded.${variant.name}.provisionprofile`;
    config.mac.entitlements = paths.signedEntitlementsPath;
  } else {
    delete config.mac.provisioningProfile;
    config.mac.entitlements = paths.localEntitlementsPath;
  }
  if (variant.name !== 'stable') {
    const wrapperEntries = config.win.extraResources.filter(
      (entry) =>
        entry.from !== 'resources/cli/bin/ok.cmd' && entry.from !== 'resources/cli/bin/ok.ps1',
    );
    config.win.extraResources = [
      { from: 'resources/cli/bin/ok.cmd', to: `cli/bin/${variant.cliCommandName}.cmd` },
      { from: 'resources/cli/bin/ok.ps1', to: `cli/bin/${variant.cliCommandName}.ps1` },
      ...wrapperEntries,
    ];
  }
  return config;
}

export { betaBuildVersion };

export function createVariantNsisInclude(source: string, variantName: DesktopVariantName): string {
  const variant = DESKTOP_VARIANTS[variantName];
  const withScheme = replaceAllRequired(
    source,
    'openknowledge://',
    `${variant.protocolScheme}://`,
    'the openknowledge:// URL scheme in build/installer.nsh',
  );
  const withRegistryKey = replaceAllRequired(
    withScheme,
    'Software\\Classes\\openknowledge',
    `Software\\Classes\\${variant.protocolScheme}`,
    'the openknowledge registry key in build/installer.nsh',
  );
  return replaceAllRequired(
    withRegistryKey,
    'URL:OpenKnowledge',
    `URL:${variant.productName}`,
    'the OpenKnowledge protocol label in build/installer.nsh',
  );
}

export function createVariantPostInstall(source: string, variantName: DesktopVariantName): string {
  const { cliCommandName, retiredCliCommandNames } = DESKTOP_VARIANTS[variantName];
  const withCommand = replaceRequired(
    source,
    /install_cli_link "\$OK_WRAPPER" \/usr\/bin\/openknowledge(?=\r?\n)/,
    `install_cli_link "$OK_WRAPPER" /usr/bin/${cliCommandName}`,
    'the /usr/bin/openknowledge install command in build/deb-postinst.sh',
  );
  if (variantName === 'oss')
    return replaceRequired(
      withCommand,
      /for RETIRED_LINK in [^\n]*\n[\s\S]*?\ndone\r?\n/,
      '',
      'retired link loop',
    );
  return replaceRequired(
    withCommand,
    /for RETIRED_LINK in \/usr\/bin\/ok \/usr\/bin\/open-knowledge; do(?=\r?\n)/,
    `for RETIRED_LINK in ${retiredCliCommandNames.map((name) => `/usr/bin/${name}`).join(' ')}; do`,
    'the retired command link cleanup in build/deb-postinst.sh',
  );
}

export function createVariantPostRemove(source: string, variantName: DesktopVariantName): string {
  const { cliCommandName } = DESKTOP_VARIANTS[variantName];
  return replaceRequired(
    source,
    /CLI_LINK=\/usr\/bin\/openknowledge(?=\r?\n)/,
    `CLI_LINK=/usr/bin/${cliCommandName}`,
    'the Linux CLI removal in build/deb-postrm.sh',
  );
}

export function createVariantPostTransaction(
  postInstallSource: string,
  variantName: DesktopVariantName,
): string {
  const variant = DESKTOP_VARIANTS[variantName];
  const macros = new Map([
    ['executable', variant.linuxExecutableName],
    ['sanitizedProductName', variant.productName],
  ]);
  return createVariantPostInstall(postInstallSource, variantName).replace(
    /\$\{([^}]*)\}/g,
    (macro, name: string) => {
      const value = macros.get(name);
      if (value === undefined) {
        throw new Error(
          `Desktop packaging template build/deb-postinst.sh uses ${macro}, which the rpm post-transaction script cannot expand.`,
        );
      }
      return value;
    },
  );
}

export function createLocalEntitlements(source: string): string {
  return replaceRequired(
    source,
    /\n\s*<key>com\.apple\.developer\.associated-domains<\/key>\s*<array>[\s\S]*?<\/array>/,
    '',
    'the associated-domains entitlement in build/entitlements.mac.plist',
  );
}

export function createSignedEntitlements(source: string, variantName: DesktopVariantName): string {
  const { appId } = DESKTOP_VARIANTS[variantName];
  return replaceRequired(
    source,
    /\n<\/dict>\s*<\/plist>\s*$/,
    [
      '',
      '    <key>com.apple.application-identifier</key>',
      `    <string>${APPLE_TEAM_ID}.${appId}</string>`,
      '    <key>com.apple.developer.team-identifier</key>',
      `    <string>${APPLE_TEAM_ID}</string>`,
      '</dict>',
      '</plist>',
      '',
    ].join('\n'),
    'the closing dict of build/entitlements.mac.plist',
  );
}

export function createVariantHelperInfo(
  source: string,
  variantName: DesktopVariantName,
  version: string,
): string {
  const variant = DESKTOP_VARIANTS[variantName];
  const withAppId = replaceAllRequired(
    source,
    'com.inkeep.open-knowledge.server',
    `${variant.appId}.server`,
    'the helper bundle identifier in build/helper-bundle/Info.plist',
  );
  const withExecutable = replaceAllRequired(
    withAppId,
    '<string>OpenKnowledge Helper</string>',
    `<string>${variant.productName} Helper</string>`,
    'the helper executable name in build/helper-bundle/Info.plist',
  );
  return replaceAllRequired(
    replaceAllRequired(withExecutable, '@OK_BUILD_VERSION@', version, 'the helper build version'),
    '<string>OpenKnowledge</string>',
    `<string>${variant.productName}</string>`,
    'the helper bundle names in build/helper-bundle/Info.plist',
  );
}
