const DEFAULT_CANVAS_BACKGROUND = '#ffffff';
const THEMED_CANVAS_BACKGROUND = '#ffffff00';

function isDefaultCanvasBackground(color: unknown): boolean {
  return typeof color === 'string' && color.toLowerCase() === DEFAULT_CANVAS_BACKGROUND;
}

export function displayedCanvasBackground(stored: string): string {
  return isDefaultCanvasBackground(stored) ? THEMED_CANVAS_BACKGROUND : stored;
}

export function storedCanvasBackground(displayed: string, previousStored: string): string {
  if (displayed === displayedCanvasBackground(previousStored)) return previousStored;
  return displayed === THEMED_CANVAS_BACKGROUND ? DEFAULT_CANVAS_BACKGROUND : displayed;
}
