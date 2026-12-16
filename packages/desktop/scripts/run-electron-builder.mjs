#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { stringify as stringifyYaml } from 'yaml';
import { DESKTOP_VARIANTS, parseDesktopVariantName } from '../src/shared/desktop-variant.ts';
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
import { buildCloudProjectCli, withCloudProjectCli } from './project-cli.mjs';
import { buildTargetPlatform, resolveBuilderArgs } from './sqlite-build-targets.mjs';
import { stageCloudSqliteDrivers, withCloudSqliteDriver } from './sqlite-driver.mjs';

const variantName = parseDesktopVariantName(process.env.OK_DESKTOP_VARIANT);
const variant = DESKTOP_VARIANTS[variantName];
const requested = process.argv.slice(2);
const args = resolveBuilderArgs(requested);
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
  execFileSync(command, [...entry, 'run', 'build:desktop'], { stdio: 'inherit' });
  execFileSync(process.execPath, ['scripts/prepare-platform-natives.mjs'], { stdio: 'inherit' });
  execFileSync(process.execPath, ['scripts/stage-parcel-watcher.mjs'], { stdio: 'inherit' });
}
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
const sourceVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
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
  sourceVersion,
);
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
    version: process.env.BUILD_VERSION?.trim() || config.extraMetadata?.version || sourceVersion,
    outDir: join(buildDir, 'menubar'),
  });
  Object.assign(config, withMenuBar(config, built, product.productName));
}
await stageCloudSqliteDrivers(args);
Object.assign(config, withCloudSqliteDriver(config));
buildCloudProjectCli();
Object.assign(config, withCloudProjectCli(config, variantName));
const releaseVersion = process.env.BUILD_VERSION?.trim();
if (releaseVersion) {
  const releaseFile = join(buildDir, 'release.json');
  writeFileSync(releaseFile, `${JSON.stringify({ version: releaseVersion })}\n`);
  config.extraResources = [
    ...(config.extraResources ?? []),
    { from: releaseFile, to: 'cli/release.json' },
  ];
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
writeFileSync(
  signedEntitlementsPath,
  createSignedEntitlements(readFileSync('build/entitlements.mac.plist', 'utf8'), variantName),
);
writeFileSync(
  helperInfoPath,
  createVariantHelperInfo(readFileSync('build/helper-bundle/Info.plist', 'utf8'), variantName),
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
    env: process.env,
    stdio: 'inherit',
  },
);
if (result.error) throw result.error;
if (result.signal) {
  console.error(`[desktop-builder] electron-builder terminated by ${result.signal}`);
}
if (result.status === 0 && args.includes('--mac') && !args.includes('--dir')) {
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
