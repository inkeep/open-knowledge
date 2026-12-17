import { DESKTOP_WINDOW_DEFAULT_SIZE } from '@inkeep/openknowledge-core/constants/chrome';
import { CASCADE_OFFSET_PX } from './cascade-position.ts';

interface Size {
  readonly width: number;
  readonly height: number;
}

interface Rect extends Size {
  readonly x: number;
  readonly y: number;
}

export const MAIN_WINDOW_WORK_AREA_SHARE = 0.82;

export const MAIN_WINDOW_MAX_SIZE = { width: 1760, height: 1100 } as const satisfies Size;

const ASPECT_RATIO = DESKTOP_WINDOW_DEFAULT_SIZE.width / DESKTOP_WINDOW_DEFAULT_SIZE.height;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function newMainWindowSize(workArea: Size): Size {
  const height = Math.floor(
    Math.min(
      MAIN_WINDOW_WORK_AREA_SHARE * workArea.height,
      (MAIN_WINDOW_WORK_AREA_SHARE * workArea.width) / ASPECT_RATIO,
    ),
  );
  const width = Math.round(height * ASPECT_RATIO);
  return {
    width: Math.min(
      clamp(width, DESKTOP_WINDOW_DEFAULT_SIZE.width, MAIN_WINDOW_MAX_SIZE.width),
      workArea.width,
    ),
    height: Math.min(
      clamp(height, DESKTOP_WINDOW_DEFAULT_SIZE.height, MAIN_WINDOW_MAX_SIZE.height),
      workArea.height,
    ),
  };
}

function cascadeAxis(anchor: number, start: number, extent: number, size: number): number {
  const last = start + Math.max(extent - size, 0);
  const next = anchor + CASCADE_OFFSET_PX;
  if (next <= last) return Math.max(next, start);
  const wrapped = Math.min(start + CASCADE_OFFSET_PX, last);
  return wrapped === anchor ? start : wrapped;
}

export function newMainWindowBounds(input: {
  readonly anchor: { readonly x: number; readonly y: number } | null;
  readonly workArea: Rect;
}): Rect {
  const { anchor, workArea } = input;
  const size = newMainWindowSize(workArea);
  if (anchor === null)
    return {
      x: workArea.x + Math.floor((workArea.width - size.width) / 2),
      y: workArea.y + Math.floor((workArea.height - size.height) / 2),
      ...size,
    };
  return {
    x: cascadeAxis(anchor.x, workArea.x, workArea.width, size.width),
    y: cascadeAxis(anchor.y, workArea.y, workArea.height, size.height),
    ...size,
  };
}
