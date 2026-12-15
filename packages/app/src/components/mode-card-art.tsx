import { TriangleAlert } from 'lucide-react';
import type { ModeCardArt as ModeCardArtModel } from '@/lib/mode-cards';
import type { PaintTokens } from '@/lib/theme-paint';
import { cn } from '@/lib/utils';

function PaintedWindow({ paint }: { paint: PaintTokens | null }) {
  if (paint === null) {
    return (
      <span data-mode-card-art="pending" className="flex h-24 w-full gap-1.5 bg-muted/40 p-1.5">
        <span className="w-1/3 shrink-0 rounded-sm bg-muted" />
        <span className="flex-1" />
      </span>
    );
  }
  return (
    <span
      data-mode-card-art="painted"
      className="flex h-24 w-full gap-1.5 p-1.5"
      style={{ backgroundColor: paint.surface }}
    >
      <span
        className="flex w-1/3 shrink-0 flex-col gap-1.5 rounded-sm p-1.5"
        style={{ backgroundColor: paint.chrome }}
      >
        <Bar className="w-3/4" color={paint.bar} />
        <Bar className="w-full" color={paint.line} />
        <Bar className="w-2/3" color={paint.line} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1.5 p-1.5">
        <Bar className="w-1/2" color={paint.dots[1]} />
        <Bar className="w-full" color={paint.line} />
        <Bar className="w-5/6" color={paint.dots[0]} />
      </span>
    </span>
  );
}

function Bar({ className, color }: { className: string; color: string }) {
  return (
    <span className={cn('block h-1 rounded-full', className)} style={{ backgroundColor: color }} />
  );
}

export function ModeCardArt({ art }: { art: ModeCardArtModel }) {
  if (art.kind === 'split') {
    return (
      <span className="relative block" aria-hidden="true">
        <PaintedWindow paint={art.dark} />
        <span className="absolute inset-y-0 start-0 w-1/2 overflow-hidden">
          <span className="block w-[200%]">
            <PaintedWindow paint={art.light} />
          </span>
        </span>
      </span>
    );
  }
  return (
    <span className="block" aria-hidden="true">
      <PaintedWindow paint={art.paint} />
    </span>
  );
}

export function ModeCardCaption({
  caption,
  notices,
}: {
  caption: string | null;
  notices: readonly string[];
}) {
  return (
    <span aria-hidden="true" className="flex min-w-0 flex-col gap-0.5 text-xs text-foreground">
      <span data-mode-card-caption="" className="min-h-4 break-words">
        {caption}
      </span>
      {notices.map((notice) => (
        <span key={notice} data-mode-card-notice="" className="flex items-start gap-1">
          <TriangleAlert className="mt-0.5 size-3 shrink-0 text-warning" />
          <span className="min-w-0 break-words">{notice}</span>
        </span>
      ))}
    </span>
  );
}
