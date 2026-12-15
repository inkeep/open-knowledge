import { useLingui } from '@lingui/react/macro';
import { useId, useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  restartDisruptionWarningMessage,
  restartingServerMessage,
  restartServerWithAppVersion,
  restartWithAppVersionLabel,
} from '@/lib/install-server-drift-listener';
import {
  onServerRestartRunningChange,
  type ServerRestartBridge,
  serverRestartRunning,
} from '@/lib/restart-collab-server';
import { cn } from '@/lib/utils';

export function OutdatedServerRestart({
  bridge,
  className,
  buttonVariant = 'outline-mono',
}: {
  bridge: ServerRestartBridge;
  className?: string;
  buttonVariant?: 'outline' | 'outline-mono';
}) {
  const { t } = useLingui();
  const warningId = useId();
  const restarting = useSyncExternalStore(
    onServerRestartRunningChange,
    serverRestartRunning,
    serverRestartRunning,
  );

  return (
    <div
      className={cn('flex items-center gap-3 text-muted-foreground text-xs', className)}
      data-testid="outdated-server-restart"
    >
      <p id={warningId} className="min-w-0 flex-1">
        {t(restartDisruptionWarningMessage)}
      </p>
      <Button
        variant={buttonVariant}
        size="sm"
        className={cn(
          'aria-disabled:cursor-not-allowed aria-disabled:opacity-50',
          buttonVariant === 'outline-mono' ? 'shrink-0' : 'h-auto min-h-7 py-0.5 whitespace-normal',
        )}
        aria-disabled={restarting || undefined}
        aria-describedby={warningId}
        onClick={() => {
          if (restarting) return;
          void restartServerWithAppVersion(bridge);
        }}
      >
        {restarting ? t(restartingServerMessage) : t(restartWithAppVersionLabel)}
      </Button>
    </div>
  );
}
