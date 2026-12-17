import { Trans, useLingui } from '@lingui/react/macro';
import { RotateCcwIcon } from 'lucide-react';
import {
  type MouseEventHandler,
  type ReactNode,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
} from 'react';
import { Button } from '@/components/ui/base-button';
import { DropdownMenuGroup, DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { CLOUD_UNAVAILABLE_OFFLINE_MESSAGE } from '@/lib/cloud-connection-copy';
import { cn } from '@/lib/utils';
import { useSettingsSearchFailed } from '@/settings/search/settings-search';
import { useQueryOnline } from './shell-data';

function ShellLoadErrorMessage({
  message,
  description,
  worksOffline,
}: {
  message: ReactNode;
  description?: ReactNode;
  worksOffline: boolean;
}) {
  const { t } = useLingui();
  const online = useQueryOnline() || worksOffline;
  return online ? (
    <div key="alert" role="alert" className="flex flex-col gap-1">
      <p>{message}</p>
      {description !== undefined && <p>{description}</p>}
    </div>
  ) : (
    <p key="status" role="status">
      {t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE)}
    </p>
  );
}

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
  useSettingsSearchFailed();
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
      <ShellLoadErrorMessage
        message={message}
        description={description}
        worksOffline={worksOffline}
      />
      <Button ref={retry} size="sm" variant="outline-mono" onClick={onRetry}>
        <Trans>Try again</Trans>
      </Button>
    </div>
  );
}

export function ShellMenuLoadError({
  message,
  description,
  onRetry,
}: {
  message: ReactNode;
  description?: ReactNode;
  onRetry: () => void;
}) {
  const heading = useId();
  return (
    <DropdownMenuGroup data-slot="shell-load-error" aria-labelledby={heading}>
      <div id={heading} className="px-2 py-1.5 text-sm">
        <ShellLoadErrorMessage message={message} description={description} worksOffline={false} />
      </div>
      <DropdownMenuItem size="list" closeOnClick={false} onClick={onRetry}>
        <RotateCcwIcon aria-hidden="true" />
        <Trans>Try again</Trans>
      </DropdownMenuItem>
    </DropdownMenuGroup>
  );
}
