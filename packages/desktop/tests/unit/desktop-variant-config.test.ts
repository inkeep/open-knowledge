import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appleAppLinks } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  betaBuildVersion,
  createLocalEntitlements,
  createSignedEntitlements,
  createVariantBuilderConfig,
  createVariantHelperInfo,
  createVariantNsisInclude,
  createVariantPostInstall,
  createVariantPostRemove,
  createVariantPostTransaction,
  parseBuilderConfig,
} from '../../scripts/desktop-variant-config.ts';
import { MAC_UPDATE_MINIMUM_DARWIN_VERSION } from '../../scripts/mac-update-manifest.ts';
import { DESKTOP_VARIANTS } from '../../src/shared/desktop-variant.ts';
import {
  cleanupBuilderFixtures,
  MAC_MANIFEST,
  runBuilder,
} from '../support/electron-builder-wrapper.test-helper';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

afterEach(cleanupBuilderFixtures);

const configSource = `
appId: com.inkeep.open-knowledge
productName: OpenKnowledge
protocols:
  - name: OpenKnowledge URL
    schemes: [openknowledge]
publish:
  - provider: github
    owner: inkeep
    repo: openknowledge
    channel: latest
mac:
  icon: build/okglass.icon
  entitlements: build/entitlements.mac.plist
  provisioningProfile: build/embedded.provisionprofile
  extraResources: []
  extraFiles: []
  extendInfo: {}
win:
  icon: build/icon.png
  extraResources:
    - from: resources/cli/bin/ok.cmd
      to: cli/bin/openknowledge.cmd
    - from: resources/cli/bin/ok.ps1
      to: cli/bin/openknowledge.ps1
dmg:
  artifactName: \${productName}-\${arch}.\${ext}
linux:
  icon: build/icon.png
  artifactName: \${productName}-\${arch}.\${ext}
  executableName: openknowledge
  extraResources: []
nsis:
  artifactName: \${productName}-Setup-\${arch}.\${ext}
  include: build/installer.nsh
deb:
  afterInstall: build/deb-postinst.sh
  afterRemove: build/deb-postrm.sh
rpm:
  afterInstall: build/deb-postinst.sh
  afterRemove: build/deb-postrm.sh
  depends: [libsecret]
`;

const paths = {
  includePath: '.variant-build/installer.nsh',
  postInstallPath: '.variant-build/deb-postinst.sh',
  postRemovePath: '.variant-build/deb-postrm.sh',
  postTransactionPath: '.variant-build/rpm-posttrans.sh',
  localEntitlementsPath: '.variant-build/entitlements.mac.local.plist',
  signedEntitlementsPath: '.variant-build/entitlements.mac.signed.plist',
  helperInfoPath: '.variant-build/helper-Info.plist',
  profileAvailable: false,
};

const token = (name: string): string => `\${${name}}`;
const macArtifact = (name: string): string =>
  `${name}-${token('version')}-${token('arch')}-mac.${token('ext')}`;
const platformArtifact = (name: string): string => `${name}-${token('arch')}.${token('ext')}`;
const nsisArtifact = (name: string): string => `${name}-Setup-${token('arch')}.${token('ext')}`;

describe('desktop variant builder config', () => {
  test('legacy Beta preserves the installed identity, CLI wrappers and old manifest names', () => {
    const stable = createVariantBuilderConfig(
      parseBuilderConfig(configSource),
      'stable',
      paths,
      '0.78.0-beta.6',
    );
    const legacy = createVariantBuilderConfig(
      parseBuilderConfig(configSource),
      'legacy-beta',
      paths,
      '0.78.0-beta.6',
    );
    expect(legacy).toEqual({
      ...stable,
      extraMetadata: {
        ...stable.extraMetadata,
        okDesktopVariant: 'legacy-beta',
        version: '0.78.0-beta.6',
      },
      publish: stable.publish.map((entry) => ({ ...entry, channel: 'beta' })),
    });
  });

  test('every variant tells Electron the Linux desktop entry it is installed under', () => {
    const desktopNames = Object.fromEntries(
      (Object.keys(DESKTOP_VARIANTS) as (keyof typeof DESKTOP_VARIANTS)[]).map((variant) => {
        const config = createVariantBuilderConfig(
          parseBuilderConfig(configSource),
          variant,
          paths,
          '0.77.7',
        );
        expect(config.extraMetadata?.desktopName).toBe(`${config.linux.executableName}.desktop`);
        return [variant, config.extraMetadata?.desktopName];
      }),
    );
    expect(desktopNames).toEqual({
      stable: 'openknowledge.desktop',
      oss: 'openknowledge-oss.desktop',
      beta: 'openknowledge-beta.desktop',
      'legacy-beta': 'openknowledge.desktop',
      cloud: 'openknowledge-cloud.desktop',
    });
  });

  test('preserves Stable identity', () => {
    const config = createVariantBuilderConfig(
      parseBuilderConfig(configSource),
      'stable',
      paths,
      '0.77.7',
    );
    expect(config).toMatchObject({
      appId: 'com.inkeep.open-knowledge',
      productName: 'OpenKnowledge',
      protocols: [{ schemes: ['openknowledge'] }],
      publish: [{ channel: 'latest' }],
      mac: {
        icon: 'build/okglass.icon',
        artifactName: macArtifact('OpenKnowledge'),
        provisioningProfile: 'build/embedded.provisionprofile',
        entitlements: paths.signedEntitlementsPath,
      },
      dmg: { artifactName: platformArtifact('OpenKnowledge') },
      nsis: { artifactName: nsisArtifact('OpenKnowledge') },
      linux: {
        artifactName: platformArtifact('OpenKnowledge'),
        executableName: 'openknowledge',
      },
      deb: {
        afterInstall: paths.postInstallPath,
        afterRemove: paths.postRemovePath,
        packageName: 'openknowledge',
        fpm: [],
      },
      rpm: {
        afterInstall: paths.postInstallPath,
        afterRemove: paths.postRemovePath,
        packageName: 'openknowledge',
        depends: ['libsecret'],
        fpm: [
          '--replaces',
          'OpenKnowledge',
          '--provides',
          'OpenKnowledge',
          '--rpm-posttrans',
          paths.postTransactionPath,
        ],
      },
    });
    expect(config.win.extraResources).toEqual([
      { from: 'resources/cli/bin/ok.cmd', to: 'cli/bin/openknowledge.cmd' },
      { from: 'resources/cli/bin/ok.ps1', to: 'cli/bin/openknowledge.ps1' },
    ]);
  });

  test('builds isolated Beta config', () => {
    const beta = createVariantBuilderConfig(
      parseBuilderConfig(configSource),
      'beta',
      paths,
      betaBuildVersion('0.77.7'),
    );
    expect(beta).toMatchObject({
      appId: 'com.inkeep.open-knowledge.beta',
      productName: 'OpenKnowledge Beta',
      protocols: [{ schemes: ['openknowledge-beta'] }],
      publish: [{ channel: 'beta-product' }],
      extraMetadata: {
        name: 'openknowledge-beta-desktop',
        productName: 'OpenKnowledge Beta',
        version: '0.77.7-beta.0',
      },
      mac: {
        icon: 'build/okglass-beta.icon',
        artifactName: macArtifact('OpenKnowledge-Beta'),
        entitlements: paths.localEntitlementsPath,
      },
      dmg: { artifactName: platformArtifact('OpenKnowledge-Beta') },
      nsis: { artifactName: nsisArtifact('OpenKnowledge-Beta') },
      linux: {
        artifactName: platformArtifact('OpenKnowledge-Beta'),
        executableName: 'openknowledge-beta',
      },
      deb: {
        afterInstall: paths.postInstallPath,
        afterRemove: paths.postRemovePath,
        packageName: 'openknowledge-beta',
        fpm: [
          '--replaces',
          'openknowledge-beta-desktop',
          '--conflicts',
          'openknowledge-beta-desktop',
          '--provides',
          'openknowledge-beta-desktop',
        ],
      },
      rpm: {
        afterInstall: paths.postInstallPath,
        afterRemove: paths.postRemovePath,
        packageName: 'openknowledge-beta',
        depends: ['libsecret'],
        fpm: [
          '--replaces',
          'openknowledge-beta-desktop',
          '--provides',
          'openknowledge-beta-desktop',
          '--rpm-posttrans',
          paths.postTransactionPath,
        ],
      },
    });
    expect(beta.mac.provisioningProfile).toBeUndefined();
    expect(beta.win.extraResources.map((entry) => entry.to)).toEqual([
      'cli/bin/openknowledge-beta.cmd',
      'cli/bin/openknowledge-beta.ps1',
    ]);
  });

  test('builds isolated Cloud config published on the cloud channel of the public repository', () => {
    const cloud = createVariantBuilderConfig(
      parseBuilderConfig(configSource),
      'cloud',
      paths,
      '0.77.7',
    );
    expect(cloud).toMatchObject({
      appId: 'com.inkeep.open-knowledge.cloud',
      productName: 'OpenKnowledge Cloud',
      protocols: [{ schemes: ['openknowledge-cloud'] }],
      publish: [{ provider: 'github', channel: 'cloud', owner: 'inkeep', repo: 'openknowledge' }],
      extraMetadata: { name: 'openknowledge-cloud-desktop', productName: 'OpenKnowledge Cloud' },
      mac: {
        icon: 'build/okglass.icon',
        artifactName: macArtifact('OpenKnowledge-Cloud'),
        entitlements: paths.localEntitlementsPath,
      },
      dmg: { artifactName: platformArtifact('OpenKnowledge-Cloud') },
      nsis: { artifactName: nsisArtifact('OpenKnowledge-Cloud') },
      linux: {
        artifactName: platformArtifact('OpenKnowledge-Cloud'),
        executableName: 'openknowledge-cloud',
      },
      deb: {
        packageName: 'openknowledge-cloud',
        fpm: [
          '--replaces',
          'openknowledge-cloud-desktop',
          '--conflicts',
          'openknowledge-cloud-desktop',
          '--provides',
          'openknowledge-cloud-desktop',
        ],
      },
      rpm: {
        packageName: 'openknowledge-cloud',
        fpm: [
          '--replaces',
          'openknowledge-cloud-desktop',
          '--provides',
          'openknowledge-cloud-desktop',
          '--rpm-posttrans',
          paths.postTransactionPath,
        ],
      },
    });
    expect(cloud.publish[0]).not.toHaveProperty('private');
    expect(cloud.extraMetadata?.version).toBe('0.77.7');
    expect(cloud.mac.provisioningProfile).toBeUndefined();
    const signed = createVariantBuilderConfig(
      parseBuilderConfig(configSource),
      'cloud',
      { ...paths, profileAvailable: true },
      '0.77.7',
    );
    expect(signed.mac.provisioningProfile).toBe('build/embedded.cloud.provisionprofile');
    expect(signed.mac.entitlements).toBe(paths.signedEntitlementsPath);
  });

  test.each([
    { variant: 'stable', icon: 'build/okglass.icon' },
    { variant: 'beta', icon: 'build/okglass-beta.icon' },
    { variant: 'legacy-beta', icon: 'build/okglass.icon' },
    { variant: 'cloud', icon: 'build/okglass.icon' },
  ] as const)(
    'selects the committed Icon Composer icon for $variant on macOS',
    ({ variant, icon }) => {
      const manifest: { groups: { layers: { 'image-name': string }[] }[] } = JSON.parse(
        readFileSync(resolve(desktopRoot, icon, 'icon.json'), 'utf8'),
      );
      const images = manifest.groups.flatMap((group) =>
        group.layers.map((layer) => layer['image-name']),
      );
      expect(images, `${icon} names no layer image`).not.toEqual([]);
      for (const image of images)
        expect(
          existsSync(resolve(desktopRoot, icon, 'Assets', image)),
          `${icon}/Assets/${image}`,
        ).toBe(true);
      const config = createVariantBuilderConfig(
        parseBuilderConfig(configSource),
        variant,
        paths,
        '0.77.7',
      );
      expect(config.mac.icon).toBe(icon);
    },
  );

  test.each([
    { variant: 'stable', icon: 'build/icon.ico' },
    { variant: 'beta', icon: 'build/icon-beta.ico' },
    { variant: 'legacy-beta', icon: 'build/icon.ico' },
    { variant: 'cloud', icon: 'build/icon.ico' },
  ] as const)('selects the committed Windows icon for $variant', ({ variant, icon }) => {
    expect(existsSync(resolve(desktopRoot, icon)), icon).toBe(true);
    const config = createVariantBuilderConfig(
      parseBuilderConfig(configSource),
      variant,
      paths,
      '0.77.7',
    );
    expect(config.win.icon).toBe(icon);
  });

  test.each([
    { variant: 'stable', icons: 'build/linux-icons' },
    { variant: 'beta', icons: 'build/linux-icons-beta' },
    { variant: 'cloud', icons: 'build/linux-icons' },
    { variant: 'legacy-beta', icons: 'build/linux-icons' },
  ] as const)('selects the committed Linux icon set for $variant', ({ variant, icons }) => {
    expect(existsSync(resolve(desktopRoot, icons, '512x512.png')), icons).toBe(true);
    const config = createVariantBuilderConfig(
      parseBuilderConfig(configSource),
      variant,
      paths,
      '0.77.7',
    );
    expect(config.linux.icon).toBe(icons);
  });

  test('selects the matching signed profile when it is available', () => {
    const beta = createVariantBuilderConfig(
      parseBuilderConfig(configSource),
      'beta',
      {
        ...paths,
        profileAvailable: true,
      },
      '0.77.7-beta.4',
    );
    expect(beta.mac.provisioningProfile).toBe('build/embedded.beta.provisionprofile');
    expect(beta.mac.entitlements).toBe(paths.signedEntitlementsPath);
    expect(beta.extraMetadata?.version).toBe('0.77.7-beta.4');
  });

  test('derives a valid manual Beta version from the package version', () => {
    expect(betaBuildVersion('0.77.7')).toBe('0.77.7-beta.0');
    expect(betaBuildVersion('0.77.7-beta.4')).toBe('0.77.7-beta.4');
    expect(() => betaBuildVersion('dev')).toThrow(/invalid/);
  });

  test('names platform integration shims per variant', () => {
    expect(
      createVariantNsisInclude(
        'openknowledge:// Software\\Classes\\openknowledge URL:OpenKnowledge',
        'beta',
      ),
    ).toBe('openknowledge-beta:// Software\\Classes\\openknowledge-beta URL:OpenKnowledge Beta');
    expect(
      createVariantPostInstall(
        'install_cli_link "$OK_WRAPPER" /usr/bin/openknowledge\nfor RETIRED_LINK in /usr/bin/ok /usr/bin/open-knowledge; do\n',
        'beta',
      ),
    ).toBe(
      'install_cli_link "$OK_WRAPPER" /usr/bin/openknowledge-beta\nfor RETIRED_LINK in /usr/bin/ok-beta /usr/bin/open-knowledge-beta; do\n',
    );
    expect(createVariantPostRemove('CLI_LINK=/usr/bin/openknowledge\n', 'beta')).toBe(
      'CLI_LINK=/usr/bin/openknowledge-beta\n',
    );
  });

  test.each([
    {
      variant: 'stable',
      links: ['/usr/bin/openknowledge'],
      exe: "'/opt/OpenKnowledge/openknowledge'",
    },
    {
      variant: 'beta',
      links: ['/usr/bin/openknowledge-beta'],
      exe: "'/opt/OpenKnowledge Beta/openknowledge-beta'",
    },
    {
      variant: 'cloud',
      links: ['/usr/bin/openknowledge-cloud'],
      exe: "'/opt/OpenKnowledge Cloud/openknowledge-cloud'",
    },
  ] as const)(
    'rebuilds the $variant postinst as an rpm post-transaction script with every macro expanded',
    ({ variant, links, exe }) => {
      const postInstall = readFileSync(resolve(desktopRoot, 'build/deb-postinst.sh'), 'utf8');
      const script = createVariantPostTransaction(postInstall, variant);
      expect(script).not.toMatch(/\$\{/);
      expect(script).toContain(exe);
      for (const link of links) expect(script).toContain(`install_cli_link "$OK_WRAPPER" ${link}`);
    },
  );

  test('refuses a post-transaction template with a macro it cannot expand', () => {
    expect(() =>
      createVariantPostTransaction(
        `install_cli_link "$OK_WRAPPER" /usr/bin/openknowledge\nfor RETIRED_LINK in /usr/bin/ok /usr/bin/open-knowledge; do\n${token('version')}`,
        'beta',
      ),
    ).toThrow(/\$\{version\}/);
  });

  test('drops the restricted entitlement for unsigned local variant builds', () => {
    expect(
      createLocalEntitlements(
        '<dict>\n<key>com.apple.developer.associated-domains</key><array><string>x</string></array>\n</dict>',
      ),
    ).toBe('<dict>\n</dict>');
  });

  test.each([
    ['stable', 'OpenKnowledge', 'com.inkeep.open-knowledge.server'],
    ['beta', 'OpenKnowledge Beta', 'com.inkeep.open-knowledge.beta.server'],
    ['cloud', 'OpenKnowledge Cloud', 'com.inkeep.open-knowledge.cloud.server'],
  ] as const)(
    'the %s helper bundle shows the plain product name and keeps its identifier and executable',
    (variant, productName, identifier) => {
      const source = readFileSync(resolve(desktopRoot, 'build/helper-bundle/Info.plist'), 'utf8');
      const value = (plist: string, key: string) =>
        new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1];
      const helperInfo = createVariantHelperInfo(source, variant, '1.2.3');
      expect({
        name: value(helperInfo, 'CFBundleName'),
        displayName: value(helperInfo, 'CFBundleDisplayName'),
        identifier: value(helperInfo, 'CFBundleIdentifier'),
        executable: value(helperInfo, 'CFBundleExecutable'),
      }).toEqual({
        name: productName,
        displayName: productName,
        identifier,
        executable: `${productName} Helper`,
      });
    },
  );

  test('transforms every committed packaging template for both variants', () => {
    const installer = readFileSync(resolve(desktopRoot, 'build/installer.nsh'), 'utf8');
    const postInstall = readFileSync(resolve(desktopRoot, 'build/deb-postinst.sh'), 'utf8');
    const postRemove = readFileSync(resolve(desktopRoot, 'build/deb-postrm.sh'), 'utf8');
    const entitlements = readFileSync(resolve(desktopRoot, 'build/entitlements.mac.plist'), 'utf8');
    const helperInfo = readFileSync(resolve(desktopRoot, 'build/helper-bundle/Info.plist'), 'utf8');

    const runKey = 'HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run"';
    const productMacro = `"$${'{PRODUCT_NAME}'}"`;
    const isUpdatedGuard = `$${'{ifNot}'} $${'{isUpdated}'}`;
    const endIfMacro = `$${'{endIf}'}`;
    for (const variant of ['stable', 'legacy-beta', 'beta', 'cloud'] as const) {
      const nsis = createVariantNsisInclude(installer, variant);
      const guardStart = nsis.indexOf(isUpdatedGuard);
      const readIdx = nsis.indexOf(`ReadRegStr $0 ${runKey} ${productMacro}`);
      const deleteIdx = nsis.indexOf(`DeleteRegValue ${runKey} ${productMacro}`);
      const guardEnd = nsis.indexOf(endIfMacro, deleteIdx);
      expect(guardStart).toBeGreaterThan(-1);
      expect(readIdx).toBeGreaterThan(guardStart);
      expect(deleteIdx).toBeGreaterThan(readIdx);
      expect(guardEnd).toBeGreaterThan(deleteIdx);
      expect(() => createVariantPostInstall(postInstall, variant)).not.toThrow();
      expect(() => createVariantPostRemove(postRemove, variant)).not.toThrow();
      expect(() => createVariantPostTransaction(postInstall, variant)).not.toThrow();
      expect(() => createVariantHelperInfo(helperInfo, variant, '1.2.3')).not.toThrow();
    }
    expect(() => createLocalEntitlements(entitlements)).not.toThrow();
  });

  test('a Cloud build with its profile hands the builder a signing plist that claims the granted identifiers', async () => {
    const { fixture, result } = await runBuilder(
      ['--linux', '--publish', 'never'],
      0,
      false,
      'linux',
      'cloud',
      {},
      true,
      ['build/embedded.cloud.provisionprofile'],
    );
    expect(result.status, result.stderr).toBe(0);
    const generated = parseYaml(
      readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
    );
    const signing = readFileSync(join(fixture, generated.mac.entitlements), 'utf8');

    expect(signing).toMatch(
      /<key>com\.apple\.application-identifier<\/key>\s*<string>6NZGSG335T\.com\.inkeep\.open-knowledge\.cloud<\/string>/,
    );
    expect(signing).toMatch(
      /<key>com\.apple\.developer\.team-identifier<\/key>\s*<string>6NZGSG335T<\/string>/,
    );
    expect(signing).toContain('<string>applinks:app.openknowledge.com</string>');
  });

  test.each([
    ['stable', 'build/embedded.provisionprofile'],
    ['beta', 'build/embedded.beta.provisionprofile'],
    ['cloud', 'build/embedded.cloud.provisionprofile'],
  ] as const)(
    'the signing plist generated for %s claims the application identifier its provisioning profile grants',
    (variant, profilePath) => {
      const profile = readFileSync(resolve(desktopRoot, profilePath), 'latin1');
      const granted = (key: string): string | undefined =>
        new RegExp(`<key>${key.replaceAll('.', '\\.')}</key>\\s*<string>([^<]+)</string>`).exec(
          profile,
        )?.[1];
      const signed = createSignedEntitlements(
        readFileSync(resolve(desktopRoot, 'build/entitlements.mac.plist'), 'utf8'),
        variant,
      );
      const claimed = (key: string): string | undefined =>
        new RegExp(`<key>${key.replaceAll('.', '\\.')}</key>\\s*<string>([^<]+)</string>`).exec(
          signed,
        )?.[1];

      expect(claimed('com.apple.application-identifier')).toBe(
        granted('com.apple.application-identifier'),
      );
      expect(claimed('com.apple.developer.team-identifier')).toBe(
        granted('com.apple.developer.team-identifier'),
      );
      expect(appleAppLinks().applinks.details[0]?.appIDs).toContain(
        claimed('com.apple.application-identifier'),
      );
      expect(signed).toContain('<string>applinks:app.openknowledge.com</string>');
    },
  );

  test('fails closed when a packaging template loses a required anchor', () => {
    expect(() => createVariantNsisInclude('openknowledge://', 'beta')).toThrow(/registry key/);
    expect(() => createVariantPostInstall('ln -sf "$OK_WRAPPER" /usr/bin/ok\n', 'beta')).toThrow(
      /openknowledge install command/,
    );
    expect(() =>
      createVariantPostInstall('install_cli_link "$OK_WRAPPER" /usr/bin/openknowledge\n', 'beta'),
    ).toThrow(/retired command link cleanup/);
    expect(() => createVariantPostRemove('missing', 'beta')).toThrow(/CLI removal/);
    expect(() => createLocalEntitlements('<dict/>')).toThrow(/associated-domains/);
    expect(() => createVariantHelperInfo('OpenKnowledge Server', 'beta', '1.2.3')).toThrow(
      /bundle identifier/,
    );
  });
});

const WRAPPER_CELLS = Object.keys(DESKTOP_VARIANTS)
  .filter((variant) => variant !== 'cloud')
  .flatMap((variant) =>
    ['--linux', '--win', '--mac'].flatMap((target) =>
      (['darwin', 'win32', 'linux'] as const).map((platform) => ({ variant, target, platform })),
    ),
  );

describe('electron-builder wrapper execution', () => {
  const baseRebuild = parseYaml(
    readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8'),
  ).npmRebuild;

  test.each(WRAPPER_CELLS)(
    'runs $variant $target on $platform through Node with the target rebuild policy',
    async ({ variant, target, platform }) => {
      const { fixture, result } = await runBuilder(
        [target, '--publish', 'never'],
        0,
        false,
        platform,
        variant,
      );
      expect(result.status, result.stderr).toBe(0);
      const entry = join(fixture, 'node_modules/electron-builder/cli.js');
      const args = [
        target,
        '--publish',
        'never',
        '--config',
        '.variant-build/electron-builder.yml',
      ];
      expect(JSON.parse(readFileSync(join(fixture, 'prepare-sqlite.json'), 'utf8'))).toEqual([
        target,
        '--publish',
        'never',
      ]);
      expect(JSON.parse(readFileSync(join(fixture, 'spawn.json'), 'utf8'))).toEqual({
        command: process.execPath,
        args: [entry, ...args],
        shell: false,
        platform,
      });
      expect(JSON.parse(readFileSync(join(fixture, 'invocation.json'), 'utf8'))).toEqual({
        execPath: process.execPath,
        entry,
        args,
        cwd: fixture,
        marker: 'forwarded',
      });
      const generated = parseYaml(
        readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
      );
      expect(generated.npmRebuild).toBe(target === '--linux' ? false : baseRebuild);
      expect(generated.mac.notarize).toBe(false);
      expect(generated.rpm.fpm.slice(-2)).toEqual([
        '--rpm-posttrans',
        '.variant-build/rpm-posttrans.sh',
      ]);
      expect(readFileSync(join(fixture, '.variant-build/rpm-posttrans.sh'), 'utf8')).toContain(
        `/opt/${DESKTOP_VARIANTS[variant as keyof typeof DESKTOP_VARIANTS].productName}/`,
      );
      if (target === '--mac' && variant !== 'oss') {
        const manifest = parseYaml(
          readFileSync(join(fixture, 'dist-desktop/latest-mac.yml'), 'utf8'),
        );
        expect(manifest.minimumSystemVersion).toBe(MAC_UPDATE_MINIMUM_DARWIN_VERSION);
        expect(manifest.version).toBe('1.0.0');
      }
    },
  );

  test.each<NodeJS.Platform>(['linux', 'win32', 'darwin'])(
    'a bare --dir build on %s keeps host targeting and skips dependency rebuilds only on Linux',
    async (platform) => {
      const args = ['--dir', '--publish', 'never'];
      const { fixture, result } = await runBuilder(args, 0, false, platform);
      expect(result.status, result.stderr).toBe(0);
      for (const file of ['prepare-sqlite.json', 'sqlite-driver.json']) {
        expect(JSON.parse(readFileSync(join(fixture, file), 'utf8'))).toEqual(args);
      }
      const generated = parseBuilderConfig(
        readFileSync(join(fixture, '.variant-build/electron-builder.yml'), 'utf8'),
      );
      expect(generated.npmRebuild).toBe(platform === 'linux' ? false : baseRebuild);
    },
  );

  test('fails a macOS package whose builder wrote no update manifest', async () => {
    const { result } = await runBuilder(
      ['--mac', '--publish', 'never'],
      0,
      false,
      'darwin',
      'stable',
      {},
      false,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('wrote no macOS update manifest');
    expect(result.stderr).toContain('[OK_PACKAGING_UPDATE_MANIFEST_FAILURE]');
  });

  test('an unpacked --mac --dir build leaves any manifest unstamped', async () => {
    const { fixture, result } = await runBuilder(
      ['--mac', '--dir', '--publish', 'never'],
      0,
      false,
      'darwin',
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(fixture, 'dist-desktop/latest-mac.yml'), 'utf8')).toBe(MAC_MANIFEST);
  });

  test('a failing --mac build forwards its own status instead of the manifest check', async () => {
    const { result } = await runBuilder(
      ['--mac', '--publish', 'never'],
      7,
      false,
      'darwin',
      'stable',
      {},
      false,
    );
    expect(result.status).toBe(7);
    expect(result.stderr).not.toContain('update manifest');
  });

  test('forwards a failing builder exit status', async () => {
    const { result } = await runBuilder(['--linux'], 7);
    expect(result.status, result.stderr).toBe(7);
  });

  test('reports a signaled builder as failure', async () => {
    const { result } = await runBuilder(['--linux'], 0, true);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('electron-builder terminated by SIGTERM');
  });
});

test('OSS packages only its own identity and protocol without vendor metadata', () => {
  const source = readFileSync(resolve(desktopRoot, 'electron-builder.yml'), 'utf8');
  const config = createVariantBuilderConfig(
    parseBuilderConfig(source),
    'oss',
    { ...paths, profileAvailable: true },
    '0.0.0-unknown',
  );
  expect(config).toMatchObject({
    appId: 'com.openknowledge.oss',
    productName: 'OpenKnowledge-OSS',
    extraMetadata: { name: 'openknowledge-oss-desktop', version: '0.0.0-unknown' },
    protocols: [{ schemes: ['openknowledge-oss'] }],
    mac: {
      helperBundleId: 'com.openknowledge.oss.helper',
      entitlements: paths.localEntitlementsPath,
      identity: null,
    },
    linux: { executableName: 'openknowledge-oss' },
    nsis: { guid: '67f2fbd0-b651-4b0c-b1de-3a1d58eadd39' },
  });
  expect(config).not.toHaveProperty('fileAssociations');
  expect(config.mac).not.toHaveProperty('provisioningProfile');
  expect(config.publish).toEqual([]);
  expect(
    createVariantPostInstall(
      readFileSync(resolve(desktopRoot, 'build/deb-postinst.sh'), 'utf8'),
      'oss',
    ),
  ).not.toContain('RETIRED_LINK');
});
