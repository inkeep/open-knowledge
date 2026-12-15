import { useLingui } from '@lingui/react/macro';
import { Skeleton } from '@/components/ui/skeleton';

export function CommentsLoadingCards() {
  const { t } = useLingui();
  return (
    <div role="status" aria-label={t`Comments`} className="flex flex-col gap-3">
      <Skeleton className="h-28 w-full" />
      <Skeleton className="h-28 w-full" />
    </div>
  );
}
