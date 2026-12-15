'use client';

import { Meter as MeterPrimitive } from '@base-ui/react/meter';
import { cn } from '@/lib/utils';

type MeterStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function Meter({ className, ...props }: MeterStyleProps<MeterPrimitive.Root.Props>) {
  return (
    <MeterPrimitive.Root
      data-slot="meter"
      className={cn('flex w-full flex-col gap-2', className)}
      {...props}
    />
  );
}

function MeterLabel({ className, ...props }: MeterStyleProps<MeterPrimitive.Label.Props>) {
  return (
    <MeterPrimitive.Label
      data-slot="meter-label"
      className={cn('text-sm font-medium', className)}
      {...props}
    />
  );
}

function MeterTrack({ className, ...props }: MeterStyleProps<MeterPrimitive.Track.Props>) {
  return (
    <MeterPrimitive.Track
      data-slot="meter-track"
      className={cn('relative h-1.5 w-full overflow-hidden rounded-full bg-muted', className)}
      {...props}
    />
  );
}

function MeterIndicator({ className, ...props }: MeterStyleProps<MeterPrimitive.Indicator.Props>) {
  return (
    <MeterPrimitive.Indicator
      data-slot="meter-indicator"
      className={cn(
        'h-full rounded-full bg-primary transition-all motion-reduce:transition-none',
        className,
      )}
      {...props}
    />
  );
}

export { Meter, MeterIndicator, MeterLabel, MeterTrack };
