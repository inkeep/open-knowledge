import { useLingui } from '@lingui/react/macro';
import {
  Folder,
  FolderClock,
  FolderDot,
  FolderPen,
  FolderSearch,
  FolderSync,
  FolderX,
} from 'lucide-react';
import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  type FolderHeader,
  type FolderIndicatorFace,
  type FolderLinkStatus,
  folderHeaderKey,
  folderHeaderShows,
  folderHeaderWakeAt,
  folderStatusLabel,
  type LinkedFolder,
  nextFolderHeader,
  type ShownFolderLink,
} from '@/lib/folder-link';
import { cn } from '@/lib/utils';

export function useSettledFolderLink(
  live: ShownFolderLink | null | undefined,
): ShownFolderLink | null {
  const [header, setHeader] = useState<FolderHeader | null>(null);
  const key = live === undefined ? null : folderHeaderKey(live);
  const observe = useEffectEvent((at: number) => {
    if (live === undefined) return;
    setHeader((previous) => nextFolderHeader(previous, live, at));
  });
  useLayoutEffect(() => {
    if (key !== null) observe(Date.now());
  }, [key]);
  const wakeAt = header === null ? null : folderHeaderWakeAt(header);
  useEffect(() => {
    if (wakeAt === null) return;
    const timer = setTimeout(
      () => observe(Math.max(Date.now(), wakeAt)),
      Math.max(0, wakeAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [wakeAt]);
  return live === undefined ? null : folderHeaderShows(header, live);
}

function FolderLinkIcon({ status }: { readonly status: FolderLinkStatus }) {
  switch (status.kind) {
    case 'in-sync':
    case 'offline':
      return <Folder aria-hidden="true" />;
    case 'working':
      return <FolderSync aria-hidden="true" />;
    case 'paused':
      return status.cause === 'review' ? (
        <FolderPen aria-hidden="true" />
      ) : (
        <FolderClock aria-hidden="true" />
      );
    case 'needs-attention':
      return <FolderDot aria-hidden="true" />;
    case 'not-found':
      return <FolderSearch aria-hidden="true" />;
    case 'error':
      return <FolderX aria-hidden="true" />;
  }
}

function triggerVariant(face: FolderIndicatorFace) {
  if (face.kind === 'icon') return 'ghost';
  return face.tone === 'warning' ? 'warning' : 'destructive';
}

export interface FolderLinkIndicatorProps {
  readonly link: LinkedFolder;
  readonly face: FolderIndicatorFace;
  readonly unseen: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly describedBy?: string;
  readonly attributes?: Readonly<Record<`data-${string}`, string>>;
  readonly children: ReactNode;
}

export function FolderLinkIndicator({
  link,
  face,
  unseen,
  open,
  onOpenChange,
  describedBy,
  attributes,
  children,
}: FolderLinkIndicatorProps) {
  const { t } = useLingui();
  const label = folderStatusLabel(link.status);
  const name = t`Folder sync: ${label}`;
  const labelled = face.kind === 'labelled';
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  variant={triggerVariant(face)}
                  size={labelled ? 'sm' : 'icon-sm'}
                  className={cn('relative shrink-0', labelled && 'font-sans normal-case')}
                  aria-label={name}
                  aria-describedby={describedBy}
                  {...attributes}
                />
              }
            />
          }
        >
          {labelled ? <FolderLinkIcon status={link.status} /> : <Folder aria-hidden="true" />}
          {labelled ? label : null}
          {unseen ? (
            <span
              className="absolute top-0.5 end-0.5 size-1.5 rounded-full bg-primary"
              data-testid="folder-link-unseen"
              aria-hidden="true"
            />
          ) : null}
        </TooltipTrigger>
        <TooltipContent>{name}</TooltipContent>
      </Tooltip>
      <PopoverContent
        align="end"
        aria-label={t`Folder sync`}
        className="flex w-96 flex-col gap-3 p-4"
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
