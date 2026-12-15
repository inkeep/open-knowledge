import { describe, expect, test } from 'vitest';
import {
  detailScale,
  FIT,
  maxScale,
  panBy,
  type ZoomFrame,
  type ZoomView,
  zoomAbout,
} from './viewer-zoom';

const frame: ZoomFrame = {
  picture: { width: 800, height: 400 },
  stage: { width: 1000, height: 600 },
  offset: { x: 0, y: -20 },
  max: 8,
};

function screenOffsetOf(localPoint: { x: number; y: number }, view: ZoomView) {
  return { x: view.x + view.scale * localPoint.x, y: view.y + view.scale * localPoint.y };
}

describe('zooming the viewer picture', () => {
  test('keeps the point under the cursor in place while zooming in', () => {
    const cursor = { x: 300, y: 60 };
    const zoomed = zoomAbout(FIT, 2, cursor, frame);

    expect(zoomed.scale).toBe(2);
    expect(screenOffsetOf(cursor, zoomed)).toEqual(cursor);
  });

  test('zooming back to fit recentres the picture', () => {
    const zoomed = zoomAbout(FIT, 3, { x: 350, y: -180 }, frame);

    expect(zoomAbout(zoomed, 1, { x: -200, y: 100 }, frame)).toEqual(FIT);
  });

  test('never zooms past the frame maximum or below fit', () => {
    expect(zoomAbout(FIT, 50, { x: 0, y: 0 }, frame).scale).toBe(8);
    expect(zoomAbout(FIT, 0.2, { x: 0, y: 0 }, frame)).toEqual(FIT);
  });

  test('stops panning once an edge of the magnified picture reaches the stage edge', () => {
    const zoomed: ZoomView = { scale: 2, x: 0, y: 0 };
    const farRight = panBy(zoomed, { x: 5000, y: 0 }, frame);
    const farDown = panBy(zoomed, { x: 0, y: 5000 }, frame);

    expect(farRight.x).toBe((800 * 2 - 1000) / 2);
    expect(farDown.y).toBe((400 * 2 - 600) / 2 + 20);
  });

  test('keeps a magnified picture that still fits the stage on its axis centred', () => {
    const zoomed = zoomAbout(FIT, 1.2, { x: 300, y: 100 }, frame);

    expect(zoomed.scale).toBe(1.2);
    expect(zoomed.y).toBe(0);
  });
});

describe('zoom limits for a picture', () => {
  test('a large picture zooms in to its real pixels on a click and allows twice that', () => {
    const shown = { width: 800, height: 400 };
    const natural = { width: 4000, height: 2000 };

    expect(detailScale(shown, natural)).toBe(5);
    expect(maxScale(shown, natural)).toBe(10);
  });

  test('a picture shown at its real size still zooms to twice its size on a click', () => {
    const shown = { width: 300, height: 200 };

    expect(detailScale(shown, shown)).toBe(2);
    expect(maxScale(shown, shown)).toBe(4);
  });
});
