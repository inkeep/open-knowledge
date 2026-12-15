import {
  SYNC_DOT_COLORS,
  SYNC_DOT_RING_OPACITY,
  SYNC_TONES,
  type SyncTone,
} from '../../sync-tone.ts';

export type StatusGlyphState = SyncTone;

export const STATUS_GLYPH = {
  size: 80,
  bubble:
    'M66.8902 16.1017C58.2694 3.86669 46.1739 -0.690239 29.9182 2.17749C21.3995 3.67813 13.4602 9.555 8.67934 17.9009C3.93974 26.1701 2.98514 35.6533 6.05714 43.9166C9.31574 52.6868 16.7168 58.4752 24.2299 63.4231C25.7973 64.4562 26.1351 65.7172 26.3551 68.9896C26.5221 71.4625 26.799 75.6011 30.6842 77.7204C31.8176 78.3372 33.0648 78.6515 34.3946 78.6515C37.0796 78.6515 39.4033 77.3649 40.5189 76.7482C47.1049 73.1046 68.8878 59.7147 72.6453 40.4027C74.3444 31.6679 70.9797 21.9019 66.8922 16.1017H66.8902ZM37.4214 71.154C28.7888 75.929 36.787 64.0397 27.7458 58.0843C21.6372 54.0616 14.788 49.0568 12.0499 41.6911C6.74463 27.4192 17.5438 10.8473 31.028 8.47262C45.1977 5.97613 54.6946 9.8947 61.6635 19.7844C65.2089 24.8167 67.6013 32.8365 66.3658 39.1828C63.6906 52.9341 49.073 64.7075 37.4214 71.154Z',
  chevron:
    'M52.7244 29.2638C53.4665 28.5217 54.6697 28.5217 55.4119 29.2638V29.2638C56.154 30.0059 56.154 31.2091 55.4119 31.9513L49.2589 38.1042L46.5715 35.4167L52.7244 29.2638ZM55.4119 38.8821C56.154 39.6242 56.154 40.8274 55.4119 41.5696V41.5696C54.6698 42.3117 53.4665 42.3117 52.7244 41.5696L46.5715 35.4166L49.259 32.7292L55.4119 38.8821Z',
  cutout: { cx: 62, cy: 63, r: 18 },
  dotRadius: 10,
  ring: { r: 15, width: 3 },
} as const;

export const STATUS_GLYPH_STATES: readonly StatusGlyphState[] = SYNC_TONES;

export interface StatusGlyphStyle {
  readonly color: string;
  readonly outline?: { readonly color: string; readonly width: number };
}

function bubbleLayer(color: string, grow: number, masked: boolean): string {
  const body =
    grow > 0 ? `stroke="${color}" stroke-width="${grow}" stroke-linejoin="round"` : 'stroke="none"';
  const mask = masked ? ' mask="url(#cutout)"' : '';
  return `<g${mask} fill="${color}" ${body}><path fill-rule="evenodd" d="${STATUS_GLYPH.bubble}"/><path d="${STATUS_GLYPH.chevron}"/></g>`;
}

function dotLayer(tone: Exclude<StatusGlyphState, 'none'>): string {
  const { cx, cy } = STATUS_GLYPH.cutout;
  const color = SYNC_DOT_COLORS[tone];
  const ring =
    tone === 'red'
      ? `<circle cx="${cx}" cy="${cy}" r="${STATUS_GLYPH.ring.r}" fill="none" stroke="${color}" stroke-opacity="${SYNC_DOT_RING_OPACITY}" stroke-width="${STATUS_GLYPH.ring.width}"/>`
      : '';
  return `${ring}<circle cx="${cx}" cy="${cy}" r="${STATUS_GLYPH.dotRadius}" fill="${color}"/>`;
}

export function statusGlyphSvg(state: StatusGlyphState, style: StatusGlyphStyle): string {
  const pad = style.outline ? Math.ceil(style.outline.width / 2) : 0;
  const box = STATUS_GLYPH.size + pad * 2;
  const { cx, cy, r } = STATUS_GLYPH.cutout;
  const masked = state !== 'none';
  const cutout = style.outline ? r - style.outline.width / 2 : r;
  const defs = masked
    ? `<defs><mask id="cutout" maskUnits="userSpaceOnUse" x="${-pad}" y="${-pad}" width="${box}" height="${box}"><rect x="${-pad}" y="${-pad}" width="${box}" height="${box}" fill="#fff"/><circle cx="${cx}" cy="${cy}" r="${cutout}" fill="#000"/></mask></defs>`
    : '';
  const outline = style.outline
    ? bubbleLayer(style.outline.color, style.outline.width, masked)
    : '';
  const dot = state === 'none' ? '' : dotLayer(state);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-pad} ${-pad} ${box} ${box}">${defs}${outline}${bubbleLayer(style.color, 0, masked)}${dot}</svg>`;
}
