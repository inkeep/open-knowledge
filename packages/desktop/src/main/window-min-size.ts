export const WINDOW_MIN_SIZE = {
  EDITOR: { width: 720, height: 480 },
  EDITOR_WITH_DRAWN_MENU_BAR: { width: 760, height: 480 },
} as const;

export function editorWindowMinSize(platform: NodeJS.Platform) {
  return platform === 'darwin'
    ? WINDOW_MIN_SIZE.EDITOR
    : WINDOW_MIN_SIZE.EDITOR_WITH_DRAWN_MENU_BAR;
}
