import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NativeImage } from 'electron';
import type { TrayIconFiles } from './select.ts';

export interface TrayImageDeps {
  readonly createFromPath: (path: string) => NativeImage;
  readonly readFile?: (path: string) => Buffer;
  readonly log: (fields: Record<string, unknown>, message: string) => void;
}

export function loadTrayImage(
  dir: string,
  files: TrayIconFiles,
  deps: TrayImageDeps,
): NativeImage | null {
  const image = deps.createFromPath(join(dir, files.file));
  if (image.isEmpty()) {
    deps.log({ file: files.file, dir }, 'tray status icon is missing, unreadable or not an image');
    return null;
  }
  if (files.retina === null) return image;
  try {
    image.addRepresentation({
      scaleFactor: 2,
      buffer: (deps.readFile ?? readFileSync)(join(dir, files.retina)),
    });
  } catch (err) {
    deps.log(
      { err, file: files.retina, dir },
      'tray status icon 2x copy is missing or unreadable; showing the 1x icon',
    );
  }
  return image;
}
