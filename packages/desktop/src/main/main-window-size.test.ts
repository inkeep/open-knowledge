import { describe, expect, test } from 'vitest';
import { CASCADE_OFFSET_PX } from './cascade-position.ts';
import { newMainWindowBounds, newMainWindowSize } from './main-window-size.ts';

const STUDIO_DISPLAY = { x: 0, y: 30, width: 2560, height: 1349 };
const MACBOOK_AIR_13 = { x: 2560, y: 37, width: 1470, height: 855 };

describe('newMainWindowSize', () => {
  test.each([
    {
      display: '27-inch Studio Display',
      workArea: { width: 2560, height: 1349 },
      size: { width: 1760, height: 1100 },
    },
    {
      display: '16-inch MacBook Pro',
      workArea: { width: 1728, height: 1016 },
      size: { width: 1333, height: 833 },
    },
    {
      display: '1080p display with a taskbar',
      workArea: { width: 1920, height: 989 },
      size: { width: 1296, height: 810 },
    },
    {
      display: '13-inch MacBook Air',
      workArea: { width: 1470, height: 855 },
      size: { width: 1280, height: 800 },
    },
    {
      display: '6K display',
      workArea: { width: 3008, height: 1622 },
      size: { width: 1760, height: 1100 },
    },
  ])('a new main window on a $display opens at $size.width×$size.height', ({ workArea, size }) => {
    expect(newMainWindowSize(workArea)).toEqual(size);
  });

  test('a work area shorter than the default window keeps the default width and fits its height', () => {
    expect(newMainWindowSize({ width: 1366, height: 728 })).toEqual({ width: 1280, height: 728 });
  });

  test('a work area smaller than the default window on both axes gets the whole work area', () => {
    expect(newMainWindowSize({ width: 1024, height: 700 })).toEqual({ width: 1024, height: 700 });
  });

  test('a size between the default and the cap keeps the 16:10 shape within one pixel', () => {
    for (let height = 980; height <= 1400; height += 7) {
      for (let width = 1600; width <= 2400; width += 13) {
        const size = newMainWindowSize({ width, height });
        expect(Math.abs(size.width - size.height * 1.6)).toBeLessThanOrEqual(1);
        expect(size.width).toBeLessThanOrEqual(width * 0.82 + 1);
        expect(size.height).toBeLessThanOrEqual(height * 0.82);
      }
    }
  });
});

describe('newMainWindowBounds', () => {
  test('with no window to cascade from, the window is centred in the work area', () => {
    expect(newMainWindowBounds({ anchor: null, workArea: STUDIO_DISPLAY })).toEqual({
      x: 400,
      y: 154,
      width: 1760,
      height: 1100,
    });
  });

  test('a window cascading from one on a smaller second display is sized for that display and stays inside it', () => {
    const bounds = newMainWindowBounds({
      anchor: { x: MACBOOK_AIR_13.x + 60, y: MACBOOK_AIR_13.y + 20 },
      workArea: MACBOOK_AIR_13,
    });
    expect(bounds).toEqual({
      x: MACBOOK_AIR_13.x + 60 + CASCADE_OFFSET_PX,
      y: MACBOOK_AIR_13.y + 20 + CASCADE_OFFSET_PX,
      width: 1280,
      height: 800,
    });
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(MACBOOK_AIR_13.x + MACBOOK_AIR_13.width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(MACBOOK_AIR_13.y + MACBOOK_AIR_13.height);
  });

  test('a cascade that would run off the work area restarts at its top left corner', () => {
    expect(newMainWindowBounds({ anchor: { x: 900, y: 300 }, workArea: STUDIO_DISPLAY })).toEqual({
      x: STUDIO_DISPLAY.x + CASCADE_OFFSET_PX,
      y: STUDIO_DISPLAY.y + CASCADE_OFFSET_PX,
      width: 1760,
      height: 1100,
    });
  });

  test.each([
    { display: 'short work area', workArea: { x: 0, y: 25, width: 1366, height: 728 } },
    {
      display: 'work area smaller than the default window',
      workArea: { x: 0, y: 0, width: 1024, height: 700 },
    },
  ])('a window cascading on a $display stays inside it', ({ workArea }) => {
    const bounds = newMainWindowBounds({
      anchor: { x: workArea.x, y: workArea.y },
      workArea,
    });
    expect(bounds.x).toBeGreaterThanOrEqual(workArea.x);
    expect(bounds.y).toBeGreaterThanOrEqual(workArea.y);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(workArea.x + workArea.width);
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(workArea.y + workArea.height);
  });

  test.each([
    { display: 'short work area', workArea: { x: 0, y: 25, width: 1366, height: 728 } },
    { display: '13-inch MacBook Air', workArea: MACBOOK_AIR_13 },
    { display: '1080p display with a taskbar', workArea: { x: 0, y: 0, width: 1920, height: 989 } },
  ])(
    'each new window on a $display opens offset from the one before it and inside the work area',
    ({ workArea }) => {
      let previous = newMainWindowBounds({ anchor: null, workArea });
      for (let window = 0; window < 12; window += 1) {
        const next = newMainWindowBounds({ anchor: previous, workArea });
        expect({ x: next.x, y: next.y }).not.toEqual({ x: previous.x, y: previous.y });
        expect(next.x).toBeGreaterThanOrEqual(workArea.x);
        expect(next.y).toBeGreaterThanOrEqual(workArea.y);
        expect(next.x + next.width).toBeLessThanOrEqual(workArea.x + workArea.width);
        expect(next.y + next.height).toBeLessThanOrEqual(workArea.y + workArea.height);
        previous = next;
      }
    },
  );
});
