import { DESKTOP_WINDOW_DEFAULT_SIZE } from '@inkeep/openknowledge-core/constants/chrome';
import { describe, expect, test } from 'vitest';
import { editorWindowMinSize, WINDOW_MIN_SIZE } from './window-min-size.ts';

const PLATFORMS = ['darwin', 'win32', 'linux'] as const;

describe('editor window minimum size', () => {
  test.each(PLATFORMS)('on %s declares a usable minimum width', (platform) => {
    expect(editorWindowMinSize(platform).width).toBeGreaterThanOrEqual(320);
  });

  test.each(PLATFORMS)('on %s declares a usable minimum height', (platform) => {
    expect(editorWindowMinSize(platform).height).toBeGreaterThanOrEqual(240);
  });

  test.each(PLATFORMS)('on %s leaves headroom under the main window default size', (platform) => {
    const minimum = editorWindowMinSize(platform);
    expect(minimum.width).toBeLessThan(DESKTOP_WINDOW_DEFAULT_SIZE.width);
    expect(minimum.height).toBeLessThan(DESKTOP_WINDOW_DEFAULT_SIZE.height);
  });

  test('macOS keeps the editor minimum because it draws no menu bar in the window', () => {
    expect(editorWindowMinSize('darwin')).toEqual({ width: 720, height: 480 });
  });

  test.each(['win32', 'linux'] as const)(
    'on %s the window is wider so the drawn menu bar fits beside the window buttons',
    (platform) => {
      expect(editorWindowMinSize(platform).width).toBeGreaterThan(WINDOW_MIN_SIZE.EDITOR.width);
      expect(editorWindowMinSize(platform).height).toBe(WINDOW_MIN_SIZE.EDITOR.height);
    },
  );
});
