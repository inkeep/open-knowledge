export type WindowZoom = 'resetZoom' | 'zoomIn' | 'zoomOut';

export const WINDOW_ZOOM_ACCELERATORS = {
  resetZoom: 'CmdOrCtrl+0',
  zoomIn: 'CmdOrCtrl+Plus',
  zoomOut: 'CmdOrCtrl+-',
} as const satisfies Record<WindowZoom, string>;

const ZOOM_LEVEL_STEP = 0.5;

export interface ZoomableWebContents {
  getZoomLevel(): number;
  setZoomLevel(level: number): void;
}

export function zoomWebContents(webContents: ZoomableWebContents, zoom: WindowZoom): void {
  switch (zoom) {
    case 'resetZoom':
      webContents.setZoomLevel(0);
      return;
    case 'zoomIn':
      webContents.setZoomLevel(webContents.getZoomLevel() + ZOOM_LEVEL_STEP);
      return;
    case 'zoomOut':
      webContents.setZoomLevel(webContents.getZoomLevel() - ZOOM_LEVEL_STEP);
      return;
    default:
      zoom satisfies never;
  }
}
