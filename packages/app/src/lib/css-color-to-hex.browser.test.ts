import { expect, onTestFinished, test, vi } from 'vitest';
import { cssColorToHex } from './css-color-to-hex';

test('recreates a failed canvas and reports distinct failures without repeating each frame', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  onTestFinished(() => warn.mockRestore());
  const readback = vi.spyOn(CanvasRenderingContext2D.prototype, 'getImageData');
  onTestFinished(() => readback.mockRestore());

  const fail = (message: string) => () => {
    throw new Error(message);
  };
  readback
    .mockImplementationOnce(fail('canvas unavailable'))
    .mockImplementationOnce(fail('canvas unavailable'))
    .mockImplementationOnce(fail('readback denied'));

  const value = 'oklch(1 0 0)';
  expect(cssColorToHex(value)).toBeNull();
  expect(cssColorToHex(value)).toBeNull();
  expect(cssColorToHex(value)).toBeNull();
  expect(cssColorToHex(value)).toBe('#ffffff');

  readback.mockImplementationOnce(fail('readback denied'));
  expect(cssColorToHex(value)).toBeNull();
  expect(cssColorToHex(value)).toBe('#ffffff');

  expect(readback.mock.contexts).toHaveLength(6);
  expect(new Set(readback.mock.contexts).size).toBe(5);
  expect(readback.mock.contexts[3]).toBe(readback.mock.contexts[4]);
  expect(warn.mock.calls).toEqual(
    ['canvas unavailable', 'readback denied', 'readback denied'].map((error) => [
      JSON.stringify({ event: 'css-color-to-hex-canvas-failed', error, value }),
    ]),
  );
});
