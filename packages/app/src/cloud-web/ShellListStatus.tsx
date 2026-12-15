import { Trans } from '@lingui/react/macro';
import { WifiOffIcon } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { useQueryOnline } from './shell-data';

export function ShellListStatus({
  refreshing,
  worksOffline = false,
  className,
}: {
  refreshing: boolean;
  worksOffline?: boolean;
  className?: string;
}) {
  const online = useQueryOnline() || worksOffline;
  if (online && !refreshing) return null;
  return (
    <div
      data-slot="shell-list-status"
      className={cn('flex items-center gap-1.5 text-muted-foreground text-xs', className)}
    >
      {online ? (
        <Spinner aria-hidden="true" className="size-3" />
      ) : (
        <>
          <WifiOffIcon aria-hidden="true" className="size-3" />
          <span>
            <Trans>Offline</Trans>
          </span>
        </>
      )}
    </div>
  );
}
