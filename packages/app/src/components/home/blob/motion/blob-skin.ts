import { MASCOT_OUTLINE_PATH } from '@/components/mascot-outline';
import type { BlobBody } from './blob-body';

export const BACKDROP_PATH =
  'M27.8 14.8C27.8 21.54 22.16 27 15.2 27C8.24 27 2.6 21.54 2.6 14.8C2.6 8.06 8.24 2.6 15.2 2.6C22.16 2.6 27.8 8.06 27.8 14.8Z';

const CENTER = 15;
const RADIUS = 13.5;
const MAX_BULGE = 0.22;

function cubicPoints(path: string) {
  return Array.from(path.matchAll(/([MC ])([\d.]+) ([\d.]+)/g), ([, command, x, y]) => ({
    command,
    x: (Number(x) - CENTER) / RADIUS,
    y: (Number(y) - CENTER) / RADIUS,
  }));
}

const OUTLINE = cubicPoints(MASCOT_OUTLINE_PATH);
const BACKDROP = cubicPoints(BACKDROP_PATH);

export function deformedSkin(body: BlobBody) {
  const { bulgeX, bulgeY, tilt, squash } = body;
  const strength = Math.min(MAX_BULGE, Math.hypot(bulgeX, bulgeY));
  if (strength < 0.002) return null;

  const angle = (tilt * Math.PI) / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const localX = (cos * bulgeX + sin * bulgeY) / (1 + squash);
  const localY = (cos * bulgeY - sin * bulgeX) * (1 + squash);
  const length = Math.hypot(localX, localY);
  const nx = localX / length;
  const ny = localY / length;

  function warp(points: typeof OUTLINE) {
    let path = '';
    for (const { command, x, y } of points) {
      const normal = x * nx + y * ny;
      const compressed = normal + strength * (1 - normal ** 2);
      const tangent = (y * nx - x * ny) / (1 - 2 * strength * normal);
      const px = CENTER + RADIUS * (compressed * nx - tangent * ny);
      const py = CENTER + RADIUS * (compressed * ny + tangent * nx);
      path += `${command}${px.toFixed(2)} ${py.toFixed(2)}`;
    }
    return `${path}Z`;
  }

  return { outline: warp(OUTLINE), backdrop: warp(BACKDROP) };
}
