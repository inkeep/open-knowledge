import { Trans } from '@lingui/react/macro';
import { Skeleton } from '@/components/ui/skeleton';

const SKELETON_ROWS = 3;

export function InboxLoading() {
  return (
    <div aria-busy="true" className="flex flex-col gap-1.5 p-2">
      <span className="sr-only">
        <Trans>Loading notifications</Trans>
      </span>
      {Array.from({ length: SKELETON_ROWS }, (_, index) => (
        <Skeleton
          // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows have no identity
          key={index}
          data-testid="inbox-skeleton"
          className="h-10 motion-reduce:animate-none"
        />
      ))}
    </div>
  );
}
