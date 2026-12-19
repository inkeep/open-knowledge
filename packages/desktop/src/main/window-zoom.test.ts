import { describe, expect, test } from 'vitest';
import { zoomWebContents } from './window-zoom.ts';

function webContentsAt(level: number) {
  const levels: number[] = [];
  return {
    levels,
    webContents: {
      getZoomLevel: () => level,
      setZoomLevel: (next: number) => levels.push(next),
    },
  };
}

describe('zoomWebContents', () => {
  test('steps the zoom level by half a level in and out, and resets it to zero', () => {
    const zoomedIn = webContentsAt(1);
    zoomWebContents(zoomedIn.webContents, 'zoomIn');
    const zoomedOut = webContentsAt(1);
    zoomWebContents(zoomedOut.webContents, 'zoomOut');
    const reset = webContentsAt(1);
    zoomWebContents(reset.webContents, 'resetZoom');

    expect([zoomedIn.levels, zoomedOut.levels, reset.levels]).toEqual([[1.5], [0.5], [0]]);
  });
});
