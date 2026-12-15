export interface Point {
  readonly x: number;
  readonly y: number;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

export interface ZoomView {
  readonly scale: number;
  readonly x: number;
  readonly y: number;
}

export interface ZoomFrame {
  readonly picture: Size;
  readonly stage: Size;
  readonly offset: Point;
  readonly max: number;
}

export const FIT: ZoomView = { scale: 1, x: 0, y: 0 };

const LEAST_MAX_SCALE = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function realPixelScale(picture: Size, natural: Size): number {
  return picture.width > 0 ? natural.width / picture.width : 1;
}

export function maxScale(picture: Size, natural: Size): number {
  return Math.max(LEAST_MAX_SCALE, realPixelScale(picture, natural) * 2);
}

export function detailScale(picture: Size, natural: Size): number {
  return clamp(Math.max(2, realPixelScale(picture, natural)), 1, maxScale(picture, natural));
}

function clampAxis(
  position: number,
  picture: number,
  stage: number,
  offset: number,
  scale: number,
): number {
  const overflow = (picture * scale - stage) / 2;
  if (overflow <= 0) return 0;
  return clamp(position, -overflow - offset, overflow - offset);
}

export function clampView(view: ZoomView, frame: ZoomFrame): ZoomView {
  const scale = clamp(view.scale, 1, frame.max);
  if (scale === 1) return FIT;
  return {
    scale,
    x: clampAxis(view.x, frame.picture.width, frame.stage.width, frame.offset.x, scale),
    y: clampAxis(view.y, frame.picture.height, frame.stage.height, frame.offset.y, scale),
  };
}

export function zoomAbout(view: ZoomView, scale: number, point: Point, frame: ZoomFrame): ZoomView {
  const next = clamp(scale, 1, frame.max);
  const ratio = next / view.scale;
  return clampView(
    {
      scale: next,
      x: point.x - (point.x - view.x) * ratio,
      y: point.y - (point.y - view.y) * ratio,
    },
    frame,
  );
}

export function panBy(view: ZoomView, delta: Point, frame: ZoomFrame): ZoomView {
  return clampView({ ...view, x: view.x + delta.x, y: view.y + delta.y }, frame);
}
