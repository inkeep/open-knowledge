import { cn } from '@/lib/utils';

export function StatusDot({
  state,
  className,
}: {
  state: 'live' | 'failed' | 'publishing';
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-testid="publish-status-dot"
      data-state={state}
      className={cn(
        'inline-block size-2 shrink-0 rounded-full',
        className,
        state === 'live' && 'bg-success',
        state === 'failed' && 'bg-destructive',
        state === 'publishing' && 'bg-muted-foreground',
      )}
    />
  );
}
