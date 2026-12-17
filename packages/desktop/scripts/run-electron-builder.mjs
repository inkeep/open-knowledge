#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { stringify as stringifyYaml } from 'yaml';
import { DESKTOP_VARIANTS } from '../src/shared/desktop-variant.ts';
import { readVerifiedDesktopBuild } from './desktop-build-config.ts';
import {
  createLocalEntitlements,
  createSignedEntitlements,
  createVariantBuilderConfig,
  createVariantHelperInfo,
  createVariantNsisInclude,
  createVariantPostInstall,
  createVariantPostRemove,
  createVariantPostTransaction,
  parseBuilderConfig,
} from './desktop-variant-config.ts';
import {
  MAC_UPDATE_MINIMUM_DARWIN_VERSION,
  stampMacUpdateManifests,
} from './mac-update-manifest.ts';
import { buildMenuBarApp, withMenuBar } from './menubar.mjs';
import { UPDATE_MANIFEST_FAILURE_MARKER } from './packaging-diagnostics.mjs';
import { withCloudProjectCli } from './project-cli.mjs';
import { buildTargetPlatform, resolveBuilderArgs } from './sqlite-build-targets.mjs';
import { stageCloudSqliteDrivers, withCloudSqliteDriver } from './sqlite-driver.mjs';

function enforceLocalPackaging(args) {
  if (
    args.filter((arg) => arg === '--publish').length !== 1 ||
    args[args.indexOf('--publish') + 1] !== 'never' ||
    args.some((arg) => /^(?:-p|--publish=|--config|-c)/.test(arg) && arg !== '-c.mac.identity=null')
  ) {
    throw new Error(
      'Local and isolated QA builds require --publish never and may not sign or override the package.',
    );
  }
  for (const name of Object.keys(process.env)) {
    if (/^(?:WIN_CSC_|CSC_|APPLE_|AZURE_|GH_TOKEN$|GITHUB_TOKEN$)/i.test(name))
      delete process.env[name];
  }
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
}

const requested = process.argv.slice(2);
const intent = requested[0] === '--self' ? 'self' : 'official';
if (intent === 'self') requested.shift();
const args = resolveBuilderArgs(requested);
if (intent === 'self') enforceLocalPackaging(args);
if (requested[0] === '--local') {
  const packageManager = process.env.npm_execpath;
  if (!packageManager) {
    throw new Error(
      '--local needs npm_execpath to start build:desktop; run it through a package script such as `pnpm run build:win` or `pnpm run build:linux`.',
    );
  }
  const [command, ...entry] = /\.[cm]?js$/i.test(packageManager)
    ? [process.execPath, packageManager]
    : [packageManager];
  const build = intent === 'self' ? 'build:desktop' : 'build:desktop:official';
  execFileSync(command, [...entry, 'run', build], { stdio: 'inherit' });
  execFileSync(process.execPath, ['scripts/prepare-platform-natives.mjs'], { stdio: 'inherit' });
  execFileSync(process.execPath, ['scripts/stage-parcel-watcher.mjs'], { stdio: 'inherit' });
}
const { manifest, bytes: manifestBytes } = readVerifiedDesktopBuild(intent, process.env);
const variantName = manifest.rawVariant ?? manifest.slot;
const variant = DESKTOP_VARIANTS[variantName];
const distribution = manifest.purpose === 'distribution';
for (const file of ['../cli/dist/cli.mjs', '../cli/project/openknowledge.mjs']) {
  if (!existsSync(file))
    throw new Error('Missing ' + file + '. Build the workspace CLI before packaging.');
}
for (const arg of args) {
  if (
    /^(?:-c|--config)\.extraMetadata\.version=/.test(arg) &&
    arg.split('=')[1] !== manifest.version
  )
    throw new Error('Version override differs from desktop-build.json.');
}
if (!distribution && intent === 'official') enforceLocalPackaging(args);
execFileSync(process.execPath, ['scripts/prepare-sqlite.mjs', ...args], { stdio: 'inherit' });
const buildDir = join(process.cwd(), '.variant-build');
const profilePath = join(process.cwd(), `build/embedded.${variant.name}.provisionprofile`);
const profileAvailable = variant.name === 'stable' || existsSync(profilePath);
const targetPlatform = buildTargetPlatform(args);
const packagingMac = targetPlatform === 'darwin';
const signingRequested = Boolean(process.env.CSC_LINK || process.env.CSC_KEYCHAIN);

if (packagingMac && signingRequested && !profileAvailable) {
  throw new Error(
    `${variant.productName} cannot be signed with associated domains until ${profilePath} exists.`,
  );
}

rmSync(buildDir, { recursive: true, force: true });
mkdirSync(buildDir, { recursive: true });

const includePath = '.variant-build/installer.nsh';
const postInstallPath = '.variant-build/deb-postinst.sh';
const postRemovePath = '.variant-build/deb-postrm.sh';
const postTransactionPath = '.variant-build/rpm-posttrans.sh';
const localEntitlementsPath = '.variant-build/entitlements.mac.local.plist';
const signedEntitlementsPath = '.variant-build/entitlements.mac.signed.plist';
const helperInfoPath = '.variant-build/helper-Info.plist';

const base = parseBuilderConfig(readFileSync('electron-builder.yml', 'utf8'));
const config = createVariantBuilderConfig(
  base,
  variantName,
  {
    includePath,
    postInstallPath,
    postRemovePath,
    postTransactionPath,
    localEntitlementsPath,
    signedEntitlementsPath,
    helperInfoPath,
    profileAvailable,
  },
  manifest.version,
);
if (!distribution) {
  config.mac.identity = null;
  config.mac.notarize = false;
  config.dmg.sign = false;
  delete config.mac.provisioningProfile;
  config.mac.entitlements = localEntitlementsPath;
  config.publish = null;
}
if (targetPlatform === 'linux') config.npmRebuild = false;
const product = DESKTOP_PRODUCTS[variant.name];
if (packagingMac && product.backgroundHost) {
  const built = await buildMenuBarApp({
    channel: variant.name,
    productName: product.productName,
    appId: product.appId,
    userHomeDirName: product.userHomeDirName,
    retiredUserHomeDirName: product.retiredUserHomeDirNames[0],
    icon: config.mac.icon,
    version: manifest.version,
    outDir: join(buildDir, 'menubar'),
  });
  Object.assign(config, withMenuBar(config, built, product.productName));
}
await stageCloudSqliteDrivers(args);
Object.assign(config, withCloudSqliteDriver(config));
Object.assign(config, withCloudProjectCli(config, variantName));
if (manifest.slot === 'oss') {
  const wrappers = {
    mac: [
      ['ok.sh', 'oss-mac.sh'],
      ['openknowledge-oss.sh', 'oss-project.sh'],
    ],
    linux: [['ok.sh', 'oss-linux.sh']],
    win: [
      ['openknowledge-oss.cmd', 'oss.cmd'],
      ['openknowledge-oss.ps1', 'oss.ps1'],
    ],
  };
  for (const [platform, files] of Object.entries(wrappers)) {
    for (const [destination, source] of files) {
      const entry = config[platform].extraResources.find(
        (resource) => resource.to === 'cli/bin/' + destination,
      );
      if (!entry) throw new Error('Missing OSS launcher destination ' + destination);
      entry.from = 'resources/cli/bin/' + source;
    }
  }
}
const manifestFile = join(buildDir, 'desktop-build.json');
writeFileSync(manifestFile, manifestBytes);
config.extraResources.push({ from: manifestFile, to: 'desktop-build.json' });

const releaseVersion = process.env.BUILD_VERSION?.trim();
if (releaseVersion) {
  const releaseFile = join(buildDir, 'release.json');
  writeFileSync(releaseFile, `${JSON.stringify({ version: releaseVersion })}\n`);
  config.extraResources.push({ from: releaseFile, to: 'cli/release.json' });
}

writeFileSync(
  includePath,
  createVariantNsisInclude(readFileSync('build/installer.nsh', 'utf8'), variantName),
);
writeFileSync(
  postInstallPath,
  createVariantPostInstall(readFileSync('build/deb-postinst.sh', 'utf8'), variantName),
);
writeFileSync(
  postRemovePath,
  createVariantPostRemove(readFileSync('build/deb-postrm.sh', 'utf8'), variantName),
);
writeFileSync(
  postTransactionPath,
  createVariantPostTransaction(readFileSync('build/deb-postinst.sh', 'utf8'), variantName),
);
writeFileSync(
  localEntitlementsPath,
  createLocalEntitlements(readFileSync('build/entitlements.mac.plist', 'utf8')),
);
if (distribution)
  writeFileSync(
    signedEntitlementsPath,
    createSignedEntitlements(readFileSync('build/entitlements.mac.plist', 'utf8'), variantName),
  );
writeFileSync(
  helperInfoPath,
  createVariantHelperInfo(
    readFileSync('build/helper-bundle/Info.plist', 'utf8'),
    variantName,
    manifest.version,
  ),
);
const generatedConfigPath = '.variant-build/electron-builder.yml';
writeFileSync(generatedConfigPath, stringifyYaml(config, { lineWidth: 0 }));

const require = createRequire(import.meta.url);
const electronBuilderCli = require.resolve('electron-builder/cli.js');
const result = spawnSync(
  process.execPath,
  [electronBuilderCli, ...args, '--config', generatedConfigPath],
  {
    cwd: process.cwd(),
    env: { ...process.env, OK_EXPECTED_DESKTOP_BUILD: JSON.stringify(manifest) },
    stdio: 'inherit',
  },
);
if (result.error) throw result.error;
if (result.signal) {
  console.error(`[desktop-builder] electron-builder terminated by ${result.signal}`);
}
if (distribution && result.status === 0 && args.includes('--mac') && !args.includes('--dir')) {
  const outputDir = join(process.cwd(), config.directories?.output ?? 'dist');
  let stamped;
  try {
    stamped = stampMacUpdateManifests(outputDir);
  } catch (err) {
    console.error(
      `[desktop-builder] ${err instanceof Error ? err.message : String(err)} [${UPDATE_MANIFEST_FAILURE_MARKER}]`,
    );
    process.exit(1);
  }
  for (const name of stamped) {
    console.log(
      `[desktop-builder] ${name} requires Darwin ${MAC_UPDATE_MINIMUM_DARWIN_VERSION} or later`,
    );
  }
}
process.exit(result.status ?? 1);
