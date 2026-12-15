import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MENU_ICONS } from '@inkeep/openknowledge-core/server';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  menuIconFiles,
  resolveMenuIconDir,
} from '../../src/main/background/tray/icons/menu-icons.ts';
import {
  MENU_ICON_ASSET_DIR,
  MENU_ICON_MANIFEST_FILE,
  menuIconManifest,
  menuIconPlan,
} from './menu-icon-assets.ts';

const desktopRoot = join(import.meta.dirname, '..', '..');
const REGENERATE = 'stale; run `pnpm --dir packages/desktop generate:tray-icons`';

describe('menu row icon assets', () => {
  it('keeps the rendered menu icons in step with core, their sources and the bytes the generator wrote', () => {
    const dir = join(desktopRoot, MENU_ICON_ASSET_DIR);
    const plan = menuIconPlan();
    const manifest = JSON.parse(readFileSync(join(dir, MENU_ICON_MANIFEST_FILE), 'utf8'));
    expect(manifest, REGENERATE).toEqual(
      menuIconManifest(plan, (file) => readFileSync(join(dir, file))),
    );
    expect(readdirSync(dir).sort(), REGENERATE).toEqual(
      [...plan.map((asset) => asset.file), MENU_ICON_MANIFEST_FILE].sort(),
    );
  });

  it('renders every icon the layout can name for a light and a dark menu at 1x and 2x', () => {
    const files = new Set(menuIconPlan().map((asset) => asset.file));
    for (const icon of MENU_ICONS)
      for (const dark of [false, true]) {
        const { file, retina } = menuIconFiles(icon, dark);
        expect(files.has(file), file).toBe(true);
        expect(files.has(retina ?? ''), retina ?? '').toBe(true);
      }
  });

  it('ships the menu icons beside the tray icons on Windows and Linux', () => {
    const config = parseYaml(readFileSync(join(desktopRoot, 'electron-builder.yml'), 'utf8'));
    const rule = (platform: 'win' | 'linux') =>
      config[platform].extraResources.find(
        (entry: unknown) =>
          typeof entry === 'object' &&
          entry !== null &&
          (entry as { to?: string }).to === 'tray-menu',
      );
    for (const platform of ['win', 'linux'] as const)
      expect(rule(platform), platform).toEqual({
        from: MENU_ICON_ASSET_DIR,
        to: 'tray-menu',
        filter: ['*.png'],
      });
    const resourcesPath = resolve('/opt/OpenKnowledge/resources');
    expect(resolveMenuIconDir(join(resourcesPath, 'tray'))).toBe(join(resourcesPath, 'tray-menu'));
  });
});
