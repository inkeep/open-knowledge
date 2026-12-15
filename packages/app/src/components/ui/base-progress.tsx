'use client';

import { Progress as ProgressPrimitive } from '@base-ui/react/progress';
import { cn } from '@/lib/utils';

type ProgressStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function Progress({
  className,
  children,
  value,
  indeterminateFillPercent,
  inline,
  ...props
}: ProgressStyleProps<ProgressPrimitive.Root.Props> & {
  indeterminateFillPercent?: number;
  inline?: boolean;
}) {
  const indeterminateFill =
    value === null && indeterminateFillPercent !== undefined
      ? Math.min(100, Math.max(0, indeterminateFillPercent))
      : null;
  const part = inline ? <span /> : undefined;
  return (
    <ProgressPrimitive.Root
      render={part}
      value={value}
      data-slot="progress"
      className={cn('flex flex-wrap gap-3', className)}
      {...(value === null ? { 'aria-valuetext': undefined } : null)}
      {...props}
    >
      {children}
      <ProgressTrack render={part}>
        <ProgressIndicator
          render={part}
          style={indeterminateFill === null ? undefined : { width: `${indeterminateFill}%` }}
        />
      </ProgressTrack>
    </ProgressPrimitive.Root>
  );
}

function ProgressTrack({ className, ...props }: ProgressStyleProps<ProgressPrimitive.Track.Props>) {
  return (
    <ProgressPrimitive.Track
      data-slot="progress-track"
      className={cn(
        'relative flex h-1 w-full items-center overflow-x-hidden rounded-full bg-muted forced-colors:outline',
        className,
      )}
      {...props}
    />
  );
}

function ProgressIndicator({
  className,
  ...props
}: ProgressStyleProps<ProgressPrimitive.Indicator.Props>) {
  return (
    <ProgressPrimitive.Indicator
      data-slot="progress-indicator"
      className={cn(
        'h-full bg-primary transition-all motion-reduce:transition-none forced-colors:bg-[CanvasText]',
        className,
      )}
      {...props}
    />
  );
}

function ProgressLabel({ className, ...props }: ProgressStyleProps<ProgressPrimitive.Label.Props>) {
  return (
    <ProgressPrimitive.Label
      data-slot="progress-label"
      className={cn('text-sm font-medium', className)}
      {...props}
    />
  );
}

function ProgressValue({ className, ...props }: ProgressStyleProps<ProgressPrimitive.Value.Props>) {
  return (
    <ProgressPrimitive.Value
      data-slot="progress-value"
      className={cn('ms-auto text-sm text-muted-foreground tabular-nums', className)}
      {...props}
    />
  );
}

export { Progress, ProgressIndicator, ProgressLabel, ProgressTrack, ProgressValue };
