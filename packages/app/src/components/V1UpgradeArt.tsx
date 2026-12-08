import { deriveIconColor, HUMAN_COLORS } from '@inkeep/open-knowledge-core/utils/identity';
import { cn } from '@/lib/utils';

type V1UpgradeArtVariant = 'card' | 'poster';

const MAYA_COLOR = HUMAN_COLORS[3];
const THEO_COLOR = HUMAN_COLORS[5];

interface CursorProps {
  readonly name: string;
  readonly color: string;
  readonly className: string;
}

function Cursor({ name, color, className }: CursorProps) {
  const iconColor = deriveIconColor(color);
  const arrowColor = `oklch(from ${color} 0.7 0.13 h)`;
  return (
    <span
      className={cn('pointer-events-none absolute z-10 flex items-start gap-[0.1em]', className)}
      style={{ color: iconColor }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" className="size-[1.15em] shrink-0">
        <path
          d="M4 2.5 20 10l-7 2.2L9.8 19Z"
          style={{ fill: arrowColor }}
          className="stroke-card"
          strokeWidth={1.6}
          strokeLinejoin="round"
        />
      </svg>
      <span
        className="mt-[1.1em] rounded-[0.5em] px-[0.55em] py-[0.15em] text-[0.7em] leading-normal font-medium whitespace-nowrap"
        style={{ backgroundColor: color }}
      >
        {name}
      </span>
    </span>
  );
}

function Avatar({ initial, color }: { readonly initial: string; readonly color: string }) {
  return (
    <span
      className="-ms-[0.45em] flex size-[1.7em] items-center justify-center rounded-full ring-[0.12em] ring-card"
      style={{ backgroundColor: color, color: deriveIconColor(color) }}
    >
      <span className="text-[0.76em] leading-none font-medium">{initial}</span>
    </span>
  );
}

const LINE = 'block rounded-full';

export function V1UpgradeArt({
  variant,
  className,
}: {
  readonly variant: V1UpgradeArtVariant;
  readonly className?: string;
}) {
  const poster = variant === 'poster';
  const bodyLine = cn(
    LINE,
    'bg-muted',
    poster ? 'mb-[0.65em] h-[0.42em]' : 'mb-[0.67em] h-[0.44em]',
  );

  return (
    <span
      aria-hidden="true"
      data-testid={`v1-upgrade-art-${variant}`}
      className={cn(
        'relative z-[1] flex overflow-hidden bg-card shadow-[0_-0.2em_1.4em_color-mix(in_oklab,var(--primary)_10%,transparent)]',
        poster
          ? 'h-[20em] w-[27em] rounded-[0.8em] border text-[12px]'
          : 'h-[66px] w-full rounded-t-lg border border-b-0 border-primary/15 text-[9px]',
        className,
      )}
    >
      <span
        className={cn(
          'flex w-[3.8em] shrink-0 flex-col gap-[0.55em] bg-sidebar px-[0.65em] py-[0.95em]',
          poster && 'border-e',
        )}
      >
        <span className={cn(LINE, 'h-[0.42em] w-full bg-border')} />
        <span className={cn(LINE, 'h-[0.42em] w-[70%] bg-border')} />
        <span className={cn(LINE, 'h-[0.42em] w-[85%] bg-border')} />
      </span>
      <span className={cn('flex-1', poster ? 'px-[1.3em] pt-[2.3em]' : 'px-[1.1em] pt-[2.4em]')}>
        <span
          className={cn(
            LINE,
            'bg-border',
            poster ? 'mb-[0.85em] h-[0.6em] w-[48%]' : 'mb-[0.67em] h-[0.44em] w-[56%]',
          )}
        />
        <span className={cn(bodyLine, poster ? 'w-[88%]' : 'w-[84%]')} />
        <span
          data-testid="v1-upgrade-art-typing"
          className={cn(
            bodyLine,
            'w-[70%] origin-left bg-primary/15 motion-safe:animate-v1-type-line rtl:origin-right',
          )}
        />
        <span className={cn(bodyLine, poster ? 'w-[62%]' : 'w-[46%]')} />
        <span className={cn(bodyLine, poster ? 'w-[88%]' : 'w-[84%]')} />
        <span className={cn(bodyLine, poster ? 'w-[62%]' : 'w-[46%]')} />
      </span>
      <span className="absolute end-[0.7em] top-[0.6em] flex">
        <Avatar initial="M" color={MAYA_COLOR} />
        <Avatar initial="T" color={THEO_COLOR} />
      </span>
      <Cursor
        name="Maya"
        className={cn(
          'motion-safe:animate-v1-cursor-drift',
          poster ? 'start-[8.5em] top-[2.4em]' : 'start-[6.9em] top-[1.3em]',
        )}
        color={MAYA_COLOR}
      />
      {poster ? (
        <Cursor
          name="Theo"
          color={THEO_COLOR}
          className="start-[17em] top-[3.9em] motion-safe:animate-v1-cursor-drift-alt"
        />
      ) : null}
    </span>
  );
}
