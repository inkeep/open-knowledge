export const SYNC_TONES = ['none', 'gray', 'green', 'red'] as const;

export type SyncTone = (typeof SYNC_TONES)[number];

export const SYNC_GRAY_AFTER_MS = 3_000;
export const SYNC_RED_AFTER_MS = 60_000;
export const SYNC_GREEN_SHOWN_MS = 3_000;

export const SYNC_DOT_COLORS = {
  gray: '#8E8E93',
  green: '#34C759',
  red: '#DC2626',
} as const satisfies Record<Exclude<SyncTone, 'none'>, string>;

export const SYNC_DOT_RING_OPACITY = 0.7;

export type SyncIconNode = readonly (readonly [
  'path',
  { readonly d: string; readonly key: string },
])[];

export const FOLDER_PAUSE_ICON: SyncIconNode = [
  [
    'path',
    {
      d: 'M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z',
      key: 'folder',
    },
  ],
  ['path', { d: 'M10 11v5', key: 'left-bar' }],
  ['path', { d: 'M14 11v5', key: 'right-bar' }],
];

export function syncIconSvg(node: SyncIconNode): string {
  const paths = node.map(([, { d }]) => `<path d="${d}"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
}
