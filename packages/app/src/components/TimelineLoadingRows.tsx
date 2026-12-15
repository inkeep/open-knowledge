import { useLingui } from '@lingui/react/macro';
import { Skeleton } from '@/components/ui/skeleton';
import { useDeferredAnnouncement } from '@/hooks/use-deferred-announcement';

const LOADING_ANNOUNCEMENT_DELAY_MS = 100;

export function TimelineLoadingRows() {
  const { t } = useLingui();
  const announced = useDeferredAnnouncement(LOADING_ANNOUNCEMENT_DELAY_MS);

  return (
    <div className="flex flex-col gap-1 p-2" role="status" aria-live="polite">
      <span className="sr-only">{announced ? t`Loading timeline history` : null}</span>
      {[1, 2, 3].map((i) => (
        <div key={i} className="flex items-start gap-2.5 rounded-lg px-3 py-2.5">
          <Skeleton className="size-3.5 rounded mt-0.5 shrink-0" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-3 w-28" />
            <Skeleton className="h-3 w-40" />
          </div>
        </div>
      ))}
    </div>
  );
}
