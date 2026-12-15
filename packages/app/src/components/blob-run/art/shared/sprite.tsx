import type { ReactNode } from 'react';

const BOXES = { ground: '0 0 32 52', flyer: '0 0 30 16', hanging: '0 0 30 110' } as const;

export const INK = 'var(--run-ink)';
export const ACCENT = 'var(--run-accent)';

const LINE = {
  fill: 'none',
  stroke: INK,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

export function Sprite({ kind, children }: { kind: keyof typeof BOXES; children: ReactNode }) {
  return (
    <svg
      viewBox={BOXES[kind]}
      preserveAspectRatio="xMidYMax meet"
      overflow="visible"
      className="size-full"
      aria-hidden="true"
      strokeWidth={2}
      {...LINE}
    >
      {children}
    </svg>
  );
}

export function Backdrop({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 800 150"
      preserveAspectRatio="xMidYMax slice"
      className="pointer-events-none absolute inset-0 size-full opacity-35"
      aria-hidden="true"
      strokeWidth={1.6}
      {...LINE}
    >
      {children}
    </svg>
  );
}

export function Spin({ children }: { children: ReactNode }) {
  return (
    <g className="ok-run-spin" style={{ transformOrigin: '15px 8px' }}>
      {children}
    </g>
  );
}
