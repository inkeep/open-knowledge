import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { DESKTOP_VARIANTS } from '../src/shared/desktop-variant.ts';
import { launcherInfoPlist, menuBarInfoPlist, writeMenuBarIcon } from './menubar.mjs';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

afterEach(() => {
  vi.unstubAllEnvs();
});

const FAKE_ACTOOL = `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>com.apple.actool.version</key><dict><key>short-bundle-version</key><string>26.0</string></dict></dict></plist>'
  exit 0
fi
icon="$1"
shift
while [ $# -gt 0 ]; do
  case "$1" in
    --compile) out="$2" ;;
    --app-icon) name="$2" ;;
  esac
  shift
done
{ printf 'catalog %s:' "$name"; cat "$icon/icon.json"; } > "$out/Assets.car"
{ printf 'icns:'; cat "$icon/icon.json"; } > "$out/Icon.icns"
`;

const value = (plist: string, key: string) =>
  new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1];

test('the menu-bar app is a per-channel, dock-less bundle that knows its product, channel and home folder', () => {
  const plist = menuBarInfoPlist({
    productName: 'OpenKnowledge Beta',
    appId: 'com.inkeep.open-knowledge.beta',
    userHomeDirName: '.openknowledge-beta',
    retiredUserHomeDirName: '.open-knowledge-beta',
    version: '0.84.0',
    channel: 'beta',
  });
  expect(value(plist, 'CFBundleIdentifier')).toBe('com.inkeep.open-knowledge.beta.menubar');
  expect(value(plist, 'CFBundleName')).toBe('OpenKnowledge Beta Menu');
  expect(value(plist, 'CFBundleDisplayName')).toBe('OpenKnowledge Beta Menu');
  expect(value(plist, 'CFBundleExecutable')).toBe('OpenKnowledge Beta');
  expect(value(plist, 'OKProductName')).toBe('OpenKnowledge Beta');
  expect(value(plist, 'OKChannel')).toBe('beta');
  expect(value(plist, 'OKUserHomeDirName')).toBe('.openknowledge-beta');
  expect(value(plist, 'OKRetiredUserHomeDirName')).toBe('.open-knowledge-beta');
  expect(value(plist, 'CFBundleShortVersionString')).toBe('0.84.0');
  expect(plist).toMatch(/<key>LSUIElement<\/key>\s*<true\/>/);
});

test("the launcher is a per-channel, background-only bundle that names the icon's program beside it and the home folder holding the saved value", () => {
  const plist = launcherInfoPlist({
    productName: 'OpenKnowledge Cloud',
    appId: 'com.inkeep.open-knowledge.cloud',
    userHomeDirName: '.openknowledge-cloud',
    retiredUserHomeDirName: '.open-knowledge-cloud',
    version: '0.84.0',
  });
  expect(value(plist, 'CFBundleIdentifier')).toBe('com.inkeep.open-knowledge.cloud.launcher');
  expect(value(plist, 'CFBundleName')).toBe('OpenKnowledge Cloud Launcher');
  expect(value(plist, 'CFBundleExecutable')).toBe('OpenKnowledge Cloud Launcher');
  expect(value(plist, 'CFBundlePackageType')).toBe('APPL');
  expect(value(plist, 'CFBundleShortVersionString')).toBe('0.84.0');
  expect(value(plist, 'OKMenuBarAppName')).toBe('OpenKnowledge Cloud Menu.app');
  expect(value(plist, 'OKUserHomeDirName')).toBe('.openknowledge-cloud');
  expect(value(plist, 'OKRetiredUserHomeDirName')).toBe('.open-knowledge-cloud');
  expect(plist).toMatch(/<key>LSBackgroundOnly<\/key>\s*<true\/>/);
  expect(plist).not.toMatch(/LSUIElement/);
});

test.skipIf(process.platform === 'win32')(
  "the menu-bar app ships the icon compiled from its app's own icon source, under the names its Info.plist gives",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'okmb-icon-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin);
      writeFileSync(join(bin, 'actool'), FAKE_ACTOOL);
      chmodSync(join(bin, 'actool'), 0o755);
      vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
      const icon = join(desktopRoot, DESKTOP_VARIANTS.beta.macIconPath);
      const source = readFileSync(join(icon, 'icon.json'), 'utf8');
      const app = join(dir, 'OpenKnowledge Beta Menu.app');
      await writeMenuBarIcon(app, icon);
      const plist = menuBarInfoPlist({
        productName: 'OpenKnowledge Beta',
        appId: 'com.inkeep.open-knowledge.beta',
        userHomeDirName: '.openknowledge-beta',
        version: '0.84.0',
        channel: 'beta',
      });
      const resources = join(app, 'Contents', 'Resources');
      const iconFile = value(plist, 'CFBundleIconFile');
      expect(iconFile).toBeDefined();
      expect(readFileSync(join(resources, String(iconFile)), 'utf8')).toBe(`icns:${source}`);
      expect(readFileSync(join(resources, 'Assets.car'), 'utf8')).toBe(
        `catalog ${value(plist, 'CFBundleIconName')}:${source}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
