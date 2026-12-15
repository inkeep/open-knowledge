import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Link, useRouteContext, useRouter } from '@tanstack/react-router';
import { ExternalLink } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { BrainCard, type BrainCardMenu } from '@/components/home/BrainCard';
import { BrainOpened } from '@/components/home/BrainOpened';
import { BrainPreview } from '@/components/home/BrainPreview';
import type { WatchedCreation } from '@/components/launcher/creation-watch-state';
import { Badge } from '@/components/ui/base-badge';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import { BrainSharedIcon } from './BrainSharedIcon';
import { brainPreviewQuery, lastOpenDocumentPath } from './brain-preview';
import { isPlainActivation, switchToBrain } from './brain-switch';
import { brainLinkMarker, cloudBrainOf, openBrainInNewWindow } from './new-window-gesture';
import { opensFromList, type ShellBrain, type ShellWorkspace } from './shell-lists';

export function RecentBrainCard({
  accountId,
  workspace,
  brain,
  now,
  refreshBrains,
  onCreateAgain,
  onDismiss,
  writingWaits = false,
  moveWriting = null,
}: {
  accountId: string;
  workspace: ShellWorkspace;
  brain: ShellBrain;
  now: number;
  refreshBrains: () => void;
  onCreateAgain?: (creation: WatchedCreation, trigger: HTMLButtonElement) => void;
  onDismiss: (creation: WatchedCreation) => void;
  writingWaits?: boolean;
  moveWriting?: ReactNode;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const ready = brain.availability === 'ready';
  const opens = opensFromList(brain);
  const desktopWindow = useRouteContext({
    from: '__root__',
    select: (context) => context.windowKind !== undefined,
  });
  const windowBrain = opens && desktopWindow ? cloudBrainOf(brain.brainId) : null;
  const menu: BrainCardMenu | undefined =
    windowBrain === null
      ? undefined
      : [
          [
            {
              label: t`Open in New Window`,
              icon: (
                <ExternalLink
                  aria-hidden="true"
                  className="text-muted-foreground rtl:-scale-x-100"
                />
              ),
              onSelect: () => openBrainInNewWindow(windowBrain),
            },
          ],
        ];
  const failedCreation = brain.failedCreation;
  const [lastPath] = useState(() => lastOpenDocumentPath(brain.brainId, accountId));
  const preview = useQuery({
    ...brainPreviewQuery({
      accountId,
      brainId: brain.brainId,
      lastPath,
    }),
    enabled: ready,
  });
  return (
    <BrainCard
      name={brain.name}
      seed={brain.brainId}
      preview={
        preview.data === undefined || preview.data.length === 0 ? null : (
          <BrainPreview blocks={preview.data} />
        )
      }
      title={
        opens ? (
          <Link
            to="/$workspace/$brain/"
            params={{ workspace: workspace.alias, brain: brain.alias }}
            className="outline-none after:absolute after:inset-0"
            aria-description={brain.availability === 'setting-up' ? t`Setting up` : undefined}
            {...(windowBrain === null ? {} : brainLinkMarker(windowBrain))}
            onClick={(event) => {
              if (!isPlainActivation(event)) return;
              event.preventDefault();
              void switchToBrain(router, {
                workspace: workspace.alias,
                brain: brain.alias,
                name: brain.name,
                refreshBrains,
                focus: 'heading',
              });
            }}
          >
            {brain.name}
          </Link>
        ) : (
          <span className="text-muted-foreground">{brain.name}</span>
        )
      }
      menu={menu}
      badge={
        <>
          <BrainSharedIcon audience={brain.audience} />
          {ready || failedCreation !== undefined ? null : (
            <Badge variant="gray" className="ms-auto shrink-0">
              {brain.availability === 'setting-up' ? t`Setting up` : t`Unavailable`}
            </Badge>
          )}
        </>
      }
    >
      {failedCreation === undefined ? (
        <>
          {brain.description === '' ? null : (
            <p dir="auto" className="line-clamp-2 text-muted-foreground text-xs wrap-anywhere">
              {brain.description}
            </p>
          )}
          <span className="mt-auto flex min-w-0 flex-col">
            <BrainOpened at={brain.lastOpenedAt} now={now} />
          </span>
        </>
      ) : (
        <>
          <span className="truncate text-destructive text-xs">{t`Couldn't set up`}</span>
          <div className="flex flex-wrap gap-2 pt-1">
            {moveWriting ??
              (onCreateAgain === undefined ? null : (
                <Button
                  size="sm"
                  variant="outline"
                  aria-description={brain.name}
                  onClick={(event) => onCreateAgain(failedCreation, event.currentTarget)}
                >
                  {writingWaits ? t`Create it again with this writing` : t`Create it again`}
                </Button>
              ))}
            {writingWaits ? (
              <Link
                to="/$workspace/$brain/"
                params={{ workspace: workspace.alias, brain: brain.alias }}
                aria-description={brain.name}
                className={cn(buttonVariants({ size: 'sm', variant: 'ghost' }))}
              >
                {t`Review the writing`}
              </Link>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                aria-description={brain.name}
                onClick={() => onDismiss(failedCreation)}
              >
                {t`Dismiss`}
              </Button>
            )}
          </div>
        </>
      )}
    </BrainCard>
  );
}
