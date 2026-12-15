import { createHash } from 'node:crypto';
import { STATUS_GLYPH_STATES, statusGlyphSvg } from '@inkeep/openknowledge-core/server';
import {
  TRAY_ICON_VARIANTS,
  type TrayIconVariant,
  trayIconFileName,
} from '../../src/main/background/tray/icons/variants.ts';

export const TRAY_ASSET_DIR = 'resources/tray';
export const TRAY_MANIFEST_FILE = 'manifest.json';

export interface TrayAsset {
  readonly file: string;
  readonly svg: string;
  readonly format: 'ico' | 'png';
  readonly sizes: readonly number[];
}

export function trayAssetPlan(): TrayAsset[] {
  const variants: TrayIconVariant[] = [
    ...Object.values(TRAY_ICON_VARIANTS.win32),
    ...Object.values(TRAY_ICON_VARIANTS.linux),
  ];
  return STATUS_GLYPH_STATES.flatMap((glyph) =>
    variants.flatMap((variant): TrayAsset[] => {
      const svg = statusGlyphSvg(glyph, variant.style);
      if (variant.format === 'ico')
        return [
          { file: trayIconFileName(glyph, variant), svg, format: 'ico', sizes: variant.sizes },
        ];
      return ([1, 2] as const).map((scale) => ({
        file: trayIconFileName(glyph, variant, scale),
        svg,
        format: 'png',
        sizes: [variant.size * scale],
      }));
    }),
  );
}

export interface AssetDigests {
  readonly source: string;
  readonly bytes: string;
}

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

export function trayAssetManifest(
  plan: readonly TrayAsset[],
  bytes: (file: string) => Buffer,
): Record<string, AssetDigests> {
  return Object.fromEntries(
    plan.map((asset) => [
      asset.file,
      {
        source: sha256(`${asset.sizes.join(',')}\n${asset.svg}`),
        bytes: sha256(bytes(asset.file)),
      },
    ]),
  );
}
