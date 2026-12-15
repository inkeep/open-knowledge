import { Trans, useLingui } from '@lingui/react/macro';
import { CircleCheck, CircleX, CloudUpload, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import type { CloudConvertStatus, OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { cn } from '@/lib/utils';

type LocalBrainChipBridge = {
  readonly cloud: Pick<OkDesktopBridge['cloud'], 'convertStatus'>;
};

type SyncState = 'local' | 'syncing' | 'needs-attention' | 'failed' | 'stopped';

function syncStateOf(status: CloudConvertStatus | null): SyncState {
  if (status === null || status.stage === 'ready') return 'local';
  if (
    status.stage === 'needs-attention' ||
    status.stage === 'failed' ||
    status.stage === 'stopped'
  ) {
    return status.stage;
  }
  return 'syncing';
}

function SyncStateIcon({ state }: { state: Exclude<SyncState, 'local'> }) {
  switch (state) {
    case 'syncing':
      return <CloudUpload aria-hidden="true" />;
    case 'needs-attention':
      return <TriangleAlert aria-hidden="true" />;
    case 'failed':
      return <CircleX aria-hidden="true" />;
    case 'stopped':
      return <CircleCheck aria-hidden="true" />;
  }
}

function SyncStateLabel({ state }: { state: Exclude<SyncState, 'local'> }) {
  switch (state) {
    case 'syncing':
      return <Trans>Moving to cloud</Trans>;
    case 'needs-attention':
      return <Trans>Move to cloud needs attention</Trans>;
    case 'failed':
      return <Trans>Move to cloud failed</Trans>;
    case 'stopped':
      return <Trans>Move to cloud stopped</Trans>;
  }
}

interface LocalBrainChipProps {
  bridge: LocalBrainChipBridge;
  folder: string;
  dialogOpen: boolean;
  onStartSync: () => void;
  onStartSyncIntent?: () => void;
}

export function LocalBrainChip({
  bridge,
  folder,
  dialogOpen,
  onStartSync,
  onStartSyncIntent,
}: LocalBrainChipProps) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [syncState, setSyncState] = useState<SyncState>('local');

  useEffect(() => {
    if (dialogOpen) return;
    let cancelled = false;
    const refresh = () => {
      bridge.cloud
        .convertStatus()
        .then((status) => {
          if (!cancelled) setSyncState(syncStateOf(status));
        })
        .catch((error: unknown) => {
          console.warn('[LocalBrainChip] convertStatus failed:', error);
        });
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', refresh);
    };
  }, [bridge, dialogOpen]);

  if (syncState !== 'local') {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant={syncState === 'needs-attention' ? 'warning' : 'ghost'}
              size="sm"
              className={cn(
                'shrink-0',
                syncState === 'failed'
                  ? 'text-destructive hover:text-destructive'
                  : syncState !== 'needs-attention' && 'text-muted-foreground',
              )}
              onClick={onStartSync}
              onPointerEnter={onStartSyncIntent}
              onFocus={onStartSyncIntent}
              data-testid="local-project-chip"
              data-state={syncState}
            />
          }
        >
          <SyncStateIcon state={syncState} />
          <SyncStateLabel state={syncState} />
        </TooltipTrigger>
        <TooltipContent>
          {syncState === 'syncing'
            ? t`See how moving this brain to the cloud is going.`
            : t`See what happened and what to do next.`}
        </TooltipContent>
      </Tooltip>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-7 shrink-0 hover:bg-accent text-muted-foreground pointer-coarse:size-10"
                  data-testid="local-project-chip"
                  data-state="local"
                />
              }
            />
          }
        >
          <CloudUpload aria-hidden="true" className="size-4" />
          <span className="sr-only">
            <Trans>Move to cloud</Trans>
          </span>
        </TooltipTrigger>
        <TooltipContent>
          <Trans>Move to cloud</Trans>
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        aria-label={t`On this computer`}
        align="end"
        className="flex w-80 flex-col gap-3 p-4"
      >
        <p className="text-sm" data-testid="local-project-note">
          {folder.length === 0
            ? t`This brain is only on this computer. Move it to a cloud workspace.`
            : t`This brain is only on this computer. Move it to a cloud workspace, and its folder keeps syncing.`}
        </p>
        <Button
          size="sm"
          data-testid="local-project-start-sync"
          onPointerEnter={onStartSyncIntent}
          onFocus={onStartSyncIntent}
          onClick={() => {
            setOpen(false);
            onStartSync();
          }}
        >
          <CloudUpload aria-hidden="true" />
          <Trans>Move to cloud</Trans>
        </Button>
      </PopoverContent>
    </Popover>
  );
}
