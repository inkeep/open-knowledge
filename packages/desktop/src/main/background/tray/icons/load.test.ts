import type { NativeImage } from 'electron';
import { describe, expect, it } from 'vitest';
import { loadTrayImage } from './load.ts';

function fakeImage(empty: boolean) {
  const scales: number[] = [];
  const image = {
    isEmpty: () => empty,
    addRepresentation: ({ scaleFactor }: { scaleFactor: number }) => {
      scales.push(scaleFactor);
    },
  } as unknown as NativeImage;
  return { image, scales };
}

function logRecorder() {
  const lines: { fields: Record<string, unknown>; message: string }[] = [];
  return {
    lines,
    log: (fields: Record<string, unknown>, message: string) => lines.push({ fields, message }),
  };
}

describe('loadTrayImage', () => {
  it('refuses an icon that loaded empty and names the file and folder', () => {
    const { lines, log } = logRecorder();
    const loaded = loadTrayImage(
      '/res/tray',
      { file: 'idle-dark.ico', retina: null },
      { createFromPath: () => fakeImage(true).image, log },
    );
    expect(loaded).toBeNull();
    expect(lines).toEqual([
      {
        fields: { file: 'idle-dark.ico', dir: '/res/tray' },
        message: 'tray status icon is missing, unreadable or not an image',
      },
    ]);
  });

  it('adds the 2x copy when it reads, and keeps the 1x icon with a log line when it does not', () => {
    const files = { file: 'idle-outline.png', retina: 'idle-outline@2x.png' };
    const ok = fakeImage(false);
    const quiet = logRecorder();
    expect(
      loadTrayImage('/t', files, {
        createFromPath: () => ok.image,
        readFile: () => Buffer.from('png'),
        log: quiet.log,
      }),
    ).toBe(ok.image);
    expect(ok.scales).toEqual([2]);
    expect(quiet.lines).toEqual([]);

    const missing = fakeImage(false);
    const noisy = logRecorder();
    expect(
      loadTrayImage('/t', files, {
        createFromPath: () => missing.image,
        readFile: () => {
          throw new Error('ENOENT');
        },
        log: noisy.log,
      }),
    ).toBe(missing.image);
    expect(missing.scales).toEqual([]);
    expect(noisy.lines.map((line) => line.fields.file)).toEqual(['idle-outline@2x.png']);
  });
});
