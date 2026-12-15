import { Trans, useLingui } from '@lingui/react/macro';
import {
  type MouseEventHandler,
  type ReactNode,
  useEffectEvent,
  useLayoutEffect,
  useRef,
} from 'react';
import { Button } from '@/components/ui/base-button';
import { CLOUD_UNAVAILABLE_OFFLINE_MESSAGE } from '@/lib/cloud-connection-copy';
import { cn } from '@/lib/utils';
import { useSettingsSearchFailed } from '@/settings/search/settings-search';
import { useQueryOnline } from './shell-data';

export function ShellLoadError({
  message,
  description,
  onRetry,
  onFocusedRetryLeave,
  worksOffline = false,
  className,
}: {
  message: ReactNode;
  description?: ReactNode;
  onRetry: MouseEventHandler<HTMLButtonElement>;
  onFocusedRetryLeave?: (button: HTMLButtonElement) => void;
  worksOffline?: boolean;
  className?: string;
}) {
  const { t } = useLingui();
  useSettingsSearchFailed();
  const online = useQueryOnline() || worksOffline;
  const retry = useRef<HTMLButtonElement>(null);
  const notifyLeave = useEffectEvent((button: HTMLButtonElement) => onFocusedRetryLeave?.(button));
  useLayoutEffect(() => {
    const button = retry.current;
    return () => {
      if (button && button.ownerDocument.activeElement === button) notifyLeave(button);
    };
  }, []);
  return (
    <div
      data-slot="shell-load-error"
      className={cn('flex flex-col items-start gap-2 text-sm', className)}
    >
      {online ? (
        <div key="alert" role="alert" className="flex flex-col gap-1">
          <p>{message}</p>
          {description !== undefined && <p>{description}</p>}
        </div>
      ) : (
        <p key="status" role="status">
          {t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE)}
        </p>
      )}
      <Button ref={retry} size="sm" variant="outline-mono" onClick={onRetry}>
        <Trans>Try again</Trans>
      </Button>
    </div>
  );
}
