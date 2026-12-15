import { createHash } from 'node:crypto';
import { MENU_ICONS } from '@inkeep/openknowledge-core/server';
import { menuIconFiles } from '../../src/main/background/tray/icons/menu-icons.ts';
import { menuIconSvg } from './menu-icon-sources.ts';
import type { AssetDigests } from './tray-assets.ts';

export const MENU_ICON_ASSET_DIR = 'resources/tray-menu';
export const MENU_ICON_MANIFEST_FILE = 'manifest.json';

const MENU_ICON_POINTS = 16;

const GLYPH_COLOR = { light: '#1f1f1f', dark: '#f2f2f2' } as const;

export interface MenuIconAsset {
  readonly file: string;
  readonly svg: string;
  readonly size: number;
}

const tinted = (svg: string, color: string): string =>
  svg.replace('<svg ', `<svg color="${color}" `);

export function menuIconPlan(): MenuIconAsset[] {
  return MENU_ICONS.flatMap((icon) =>
    [false, true].flatMap((dark) => {
      const files = menuIconFiles(icon, dark);
      const svg = tinted(menuIconSvg(icon), GLYPH_COLOR[dark ? 'dark' : 'light']);
      return [
        { file: files.file, svg, size: MENU_ICON_POINTS },
        ...(files.retina === null ? [] : [{ file: files.retina, svg, size: MENU_ICON_POINTS * 2 }]),
      ];
    }),
  );
}

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

export function menuIconManifest(
  icons: readonly MenuIconAsset[],
  bytes: (file: string) => Buffer,
): Record<string, AssetDigests> {
  return Object.fromEntries(
    icons.map((asset) => [
      asset.file,
      { source: sha256(`${asset.size}\n${asset.svg}`), bytes: sha256(bytes(asset.file)) },
    ]),
  );
}
