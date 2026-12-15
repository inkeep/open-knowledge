import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  TRAY_ASSET_DIR,
  TRAY_MANIFEST_FILE,
  trayAssetManifest,
  trayAssetPlan,
} from './tray-assets.ts';

const desktopRoot = join(import.meta.dirname, '..', '..');
const REGENERATE = 'stale; run `pnpm --dir packages/desktop generate:tray-icons`';

describe('tray icon assets', () => {
  it('keeps the rendered tray icons in step with core, their variants and the bytes the generator wrote', () => {
    const plan = trayAssetPlan();
    const dir = join(desktopRoot, TRAY_ASSET_DIR);
    const manifest = JSON.parse(readFileSync(join(dir, TRAY_MANIFEST_FILE), 'utf8'));
    expect(manifest, REGENERATE).toEqual(
      trayAssetManifest(plan, (file) => readFileSync(join(dir, file))),
    );
    expect(readdirSync(dir).sort(), REGENERATE).toEqual(
      [...plan.map((asset) => asset.file), TRAY_MANIFEST_FILE].sort(),
    );
  });

  it('plans every tone for both Windows taskbar themes and the Linux outline at 1x and 2x, with no old badge left', () => {
    const files = trayAssetPlan().map((asset) => asset.file);
    for (const tone of ['none', 'gray', 'green', 'red'])
      expect(files.filter((file) => file.startsWith(`${tone}-`)).sort()).toEqual([
        `${tone}-dark.ico`,
        `${tone}-light.ico`,
        `${tone}-outline.png`,
        `${tone}-outline@2x.png`,
      ]);
    expect(files.filter((file) => /^(idle|syncing|attention|offline|stopped)-/.test(file))).toEqual(
      [],
    );
  });

  it('ships each platform its own tray icon format into the packaged tray folder', () => {
    const config = parseYaml(readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8'));
    const trayRule = (platform: 'win' | 'linux') =>
      config[platform].extraResources.find(
        (rule: unknown) =>
          typeof rule === 'object' && rule !== null && (rule as { to?: string }).to === 'tray',
      );
    expect(trayRule('win')).toEqual({ from: TRAY_ASSET_DIR, to: 'tray', filter: ['*.ico'] });
    expect(trayRule('linux')).toEqual({ from: TRAY_ASSET_DIR, to: 'tray', filter: ['*.png'] });
  });
});
