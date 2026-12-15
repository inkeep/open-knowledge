import type { Holiday } from '../season/holiday';

const LINE = {
  fill: 'var(--run-paper)',
  stroke: 'var(--run-ink)',
  strokeWidth: 1.6,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
} as const;

export function Hat({ holiday }: { holiday: Holiday }) {
  return (
    <svg
      viewBox="0 0 40 30"
      aria-hidden="true"
      data-slot="ok-blob-runner-hat"
      className="pointer-events-none absolute"
      {...LINE}
    >
      {holiday === 'christmas' ? (
        <g stroke="var(--run-ink)">
          <path d="M7.5 21 C9 12.5 15 5 23.5 5 C29.5 5 34 8.5 34 13.5 L31 13.8 C30.5 11.2 28.6 10 26.4 10 C23 10 25.6 15.6 30.5 21 Z" />
          <rect x="4.5" y="19.5" width="28" height="5.6" rx="2.8" fill="var(--background)" />
          <circle cx="33" cy="15" r="2.8" fill="var(--background)" />
        </g>
      ) : (
        <g stroke="var(--run-accent)">
          <path d="M11 23 L18.5 6 C20 2.8 24.2 2.4 26.5 5.2 C24.2 5.4 22.8 6.8 22.3 8.6 L28.6 23" />
          <path d="M2.5 23.6 C9 21.6 31 21.6 37.5 23.6 C31 26.2 9 26.2 2.5 23.6 Z" />
          <path d="M12.6 19.4 H27" stroke="var(--run-ink)" />
        </g>
      )}
    </svg>
  );
}
