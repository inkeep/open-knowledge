import { describe, expect, test } from 'vitest';
import {
  displayedCanvasBackground,
  storedCanvasBackground,
} from './excalidraw-canvas-background.ts';

describe('displayedCanvasBackground', () => {
  test.each(['#ffffff', '#FFFFFF'])(
    'shows the default white %s as the theme background',
    (stored) => {
      expect(displayedCanvasBackground(stored)).toBe('#ffffff00');
    },
  );

  test.each(['#fffce8', '#f8f9fa', 'transparent'])('shows a chosen %s as it is', (stored) => {
    expect(displayedCanvasBackground(stored)).toBe(stored);
  });
});

describe('storedCanvasBackground', () => {
  test.each(['#ffffff', '#FFFFFF', '#ffffff00', '#FFFFFF00', 'transparent', '#fffce8'])(
    'leaves a saved %s background as it is when the board opens',
    (stored) => {
      expect(storedCanvasBackground(displayedCanvasBackground(stored), stored)).toBe(stored);
    },
  );

  test('keeps the saved white while the canvas shows the theme background', () => {
    expect(storedCanvasBackground('#ffffff00', '#FFFFFF')).toBe('#FFFFFF');
  });

  test('saves white when the theme background comes back over another color', () => {
    expect(storedCanvasBackground('#ffffff00', '#fffce8')).toBe('#ffffff');
  });

  test('keeps a saved transparent background transparent', () => {
    expect(storedCanvasBackground('transparent', '#fffce8')).toBe('transparent');
  });

  test('saves the background that is shown', () => {
    expect(storedCanvasBackground('#fffce8', '#ffffff')).toBe('#fffce8');
    expect(storedCanvasBackground('#ffffff', '#fffce8')).toBe('#ffffff');
  });
});
