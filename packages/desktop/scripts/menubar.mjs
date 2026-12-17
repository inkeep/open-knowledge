import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../menubar');
const MENU_BAR_ICON_FILE = 'icon.icns';
const MENU_BAR_ICON_NAME = 'Icon';
const LOGIN_ITEM_TOOL = 'login-item';

function escapeXml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function menuBarName(productName) {
  return `${productName} Menu`;
}

function launcherName(productName) {
  return `${productName} Launcher`;
}

function infoPlist(entries, flag) {
  const body = Object.entries(entries)
    .map(([key, value]) => `  <key>${key}</key>\n  <string>${escapeXml(value)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${body}
  <key>${flag}</key>
  <true/>
</dict>
</plist>
`;
}

export function menuBarInfoPlist({
  productName,
  appId,
  userHomeDirName,
  retiredUserHomeDirName,
  version,
  channel,
}) {
  return infoPlist(
    {
      CFBundleIdentifier: `${appId}.menubar`,
      CFBundleName: menuBarName(productName),
      CFBundleDisplayName: menuBarName(productName),
      CFBundleExecutable: productName,
      CFBundlePackageType: 'APPL',
      CFBundleShortVersionString: version,
      CFBundleVersion: version,
      CFBundleIconFile: MENU_BAR_ICON_FILE,
      CFBundleIconName: MENU_BAR_ICON_NAME,
      LSMinimumSystemVersion: '13.0',
      OKProductName: productName,
      OKChannel: channel,
      OKUserHomeDirName: userHomeDirName,
      ...(retiredUserHomeDirName ? { OKRetiredUserHomeDirName: retiredUserHomeDirName } : {}),
    },
    'LSUIElement',
  );
}

export function launcherInfoPlist({
  channel,
  productName,
  appId,
  userHomeDirName,
  retiredUserHomeDirName,
  version,
}) {
  return infoPlist(
    {
      CFBundleIdentifier: `${appId}.launcher`,
      CFBundleName: launcherName(productName),
      CFBundleDisplayName: launcherName(productName),
      CFBundleExecutable: launcherName(productName),
      CFBundlePackageType: 'APPL',
      CFBundleShortVersionString: version,
      CFBundleVersion: version,
      LSMinimumSystemVersion: '13.0',
      ...(channel ? { OKChannel: channel } : {}),
      OKMenuBarAppName: `${menuBarName(productName)}.app`,
      OKUserHomeDirName: userHomeDirName,
      ...(retiredUserHomeDirName ? { OKRetiredUserHomeDirName: retiredUserHomeDirName } : {}),
    },
    'LSBackgroundOnly',
  );
}

export async function writeMenuBarIcon(app, icon) {
  const builder = createRequire(createRequire(import.meta.url).resolve('electron-builder'));
  const { generateAssetCatalogForIcon } = builder('app-builder-lib/out/util/macosIconComposer');
  const { assetCatalog, icnsFile } = await generateAssetCatalogForIcon(resolve(icon));
  const resources = join(app, 'Contents', 'Resources');
  mkdirSync(resources, { recursive: true });
  writeFileSync(join(resources, 'Assets.car'), assetCatalog);
  writeFileSync(join(resources, MENU_BAR_ICON_FILE), icnsFile);
}

function swiftProduct(product, arch) {
  execFileSync('swift', ['build', '-c', 'release', '--product', product, '--arch', arch], {
    cwd: packageRoot,
    stdio: 'inherit',
  });
  const binDir = execFileSync(
    'swift',
    ['build', '-c', 'release', '--product', product, '--arch', arch, '--show-bin-path'],
    { cwd: packageRoot, encoding: 'utf8' },
  ).trim();
  return join(binDir, product);
}

function placeExecutable(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  chmodSync(to, 0o755);
}

export async function buildMenuBarApp({
  channel,
  productName,
  appId,
  icon,
  userHomeDirName,
  retiredUserHomeDirName,
  version,
  outDir,
  arch = 'arm64',
}) {
  const menuBar = join(outDir, `${menuBarName(productName)}.app`);
  const launcher = join(outDir, `${launcherName(productName)}.app`);
  const tool = join(outDir, LOGIN_ITEM_TOOL);
  for (const built of [menuBar, launcher, tool]) rmSync(built, { recursive: true, force: true });

  placeExecutable(swiftProduct('OKMenuBar', arch), join(menuBar, 'Contents', 'MacOS', productName));
  writeFileSync(
    join(menuBar, 'Contents', 'Info.plist'),
    menuBarInfoPlist({
      productName,
      appId,
      userHomeDirName,
      retiredUserHomeDirName,
      version,
      channel,
    }),
  );
  await writeMenuBarIcon(menuBar, icon);

  placeExecutable(
    swiftProduct('OKLoginLauncher', arch),
    join(launcher, 'Contents', 'MacOS', launcherName(productName)),
  );
  writeFileSync(
    join(launcher, 'Contents', 'Info.plist'),
    launcherInfoPlist({
      channel,
      productName,
      appId,
      userHomeDirName,
      retiredUserHomeDirName,
      version,
    }),
  );

  placeExecutable(swiftProduct('OKLoginItemTool', arch), tool);
  return { menuBar, launcher, tool };
}

export function withMenuBar(config, built, productName) {
  return {
    ...config,
    mac: {
      ...config.mac,
      extraFiles: [
        ...(config.mac?.extraFiles ?? []),
        { from: built.menuBar, to: `Library/LoginItems/${menuBarName(productName)}.app` },
        { from: built.launcher, to: `Library/LoginItems/${launcherName(productName)}.app` },
        { from: built.tool, to: `MacOS/${LOGIN_ITEM_TOOL}` },
      ],
    },
  };
}
