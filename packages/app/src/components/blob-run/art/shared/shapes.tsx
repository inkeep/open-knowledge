import { INK } from './sprite';

export function Blossom({ x, y, r = 2 }: { x: number; y: number; r?: number }) {
  return (
    <g>
      {[0, 72, 144, 216, 288].map((deg) => {
        const a = ((deg - 90) * Math.PI) / 180;
        return <circle key={deg} cx={x + Math.cos(a) * r} cy={y + Math.sin(a) * r} r={r * 0.78} />;
      })}
      <circle cx={x} cy={y} r={r * 0.3} fill={INK} stroke="none" />
    </g>
  );
}

export function Pine({
  x,
  base,
  height,
  width,
}: {
  x: number;
  base: number;
  height: number;
  width: number;
}) {
  const h = height / 3;
  const w = width / 2;
  const tiers = [
    [base - height, base - 2 * h + 1, w * 0.55],
    [base - 2 * h - 1, base - h + 1, w * 0.78],
    [base - h - 1, base, w],
  ] as const;
  return (
    <g>
      {tiers.map(([top, bottom, half]) => (
        <path
          key={top}
          d={`M${x} ${top} L${x + half} ${bottom} Q${x} ${bottom + 1.6} ${x - half} ${bottom} Z`}
        />
      ))}
    </g>
  );
}

export function Bird({ x, y, span = 12 }: { x: number; y: number; span?: number }) {
  const s = span / 2;
  return (
    <path
      d={`M${x - s} ${y - s * 0.25} Q${x - s * 0.45} ${y - s * 0.75} ${x} ${y} Q${x + s * 0.45} ${y - s * 0.75} ${x + s} ${y - s * 0.25}`}
    />
  );
}

export function Leaf({
  x,
  y,
  rotate = 0,
  size = 1,
}: {
  x: number;
  y: number;
  rotate?: number;
  size?: number;
}) {
  return (
    <g transform={`translate(${x} ${y}) rotate(${rotate}) scale(${size})`}>
      <path d="M0 -4.5 C3.2 -2 3.2 2 0 4.5 C-3.2 2 -3.2 -2 0 -4.5 Z M0 -3 V6" />
    </g>
  );
}
