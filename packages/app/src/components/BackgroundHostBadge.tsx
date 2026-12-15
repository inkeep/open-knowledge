import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { CircleAlert, CircleArrowUp } from 'lucide-react';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { PageSaysBackgroundProcessNeedsYou } from '@/cloud-web/desktop-window/background-process-message';
import {
  type Announce,
  type Announcement,
  AnnounceText,
  LiveAnnouncement,
  useAnnouncement,
} from '@/components/LiveAnnouncement';
import { Button } from '@/components/ui/base-button';
import {
  backgroundHostCouldNotStartNotice,
  backgroundHostSafetyNotice,
  showBackgroundHostLog,
  startBackgroundHost,
  useBackgroundHostAddresses,
  useBackgroundHostStatus,
} from '@/lib/background-host-status';

function controlAfter(badge: HTMLElement): HTMLElement | undefined {
  const root = badge.closest('header') ?? document.body;
  return Array.from(
    root.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]'),
  ).find((element) => {
    const position = badge.compareDocumentPosition(element);
    return (
      (position & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
      (position & Node.DOCUMENT_POSITION_CONTAINED_BY) === 0
    );
  });
}

function HandsFocusOnWhenRemoved({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const badge = ref.current;
    if (badge === null) return;
    return () => {
      if (badge.contains(document.activeElement)) controlAfter(badge)?.focus();
    };
  }, []);
  return (
    <div
      ref={ref}
      data-testid="background-host-badge"
      className="flex items-center gap-1.5 text-xs text-muted-foreground [-webkit-app-region:no-drag]"
    >
      {children}
    </div>
  );
}

export function BackgroundHostBadge() {
  const status = useBackgroundHostStatus();
  const [announcement, announce] = useAnnouncement();
  const [earlierEpisode, setEarlierEpisode] = useState<Announcement | null>(null);
  const couldNotStart = status === 'could-not-start';
  if (!couldNotStart && earlierEpisode !== announcement) setEarlierEpisode(announcement);
  return (
    <>
      <LiveAnnouncement
        announcement={couldNotStart && announcement !== earlierEpisode ? announcement : null}
        slot="background-host-announcement"
      />
      <BackgroundHostState status={status} announce={announce} />
    </>
  );
}

function BackgroundHostState({
  status,
  announce,
}: {
  status: BackgroundHostStatus | null;
  announce: Announce;
}) {
  const { t } = useLingui();
  const [startingAgain, setStartingAgain] = useState(false);
  const addresses = useBackgroundHostAddresses(status);
  if (status === 'newer-host') {
    return (
      <div
        role="status"
        className="flex items-center gap-1.5 text-xs text-muted-foreground [-webkit-app-region:no-drag]"
        title={t`A newer version of OpenKnowledge is running. Update this app to use it.`}
      >
        <CircleArrowUp className="size-3.5" aria-hidden />
        <span>
          <Trans>Update this app to use the newer version</Trans>
        </span>
      </div>
    );
  }
  if (status === 'unverified' || status === 'shutdown-unconfirmed') {
    return (
      <div
        role="status"
        className="flex items-center gap-1.5 text-xs text-muted-foreground [-webkit-app-region:no-drag]"
        title={backgroundHostSafetyNotice(addresses?.logPath)}
      >
        <CircleAlert className="size-3.5" aria-hidden />
        <span>
          {status === 'shutdown-unconfirmed' ? (
            <Trans>Couldn't restart folder sync and AI tools</Trans>
          ) : (
            <Trans>Couldn't verify folder sync and AI tools</Trans>
          )}
        </span>
      </div>
    );
  }
  if (status !== 'could-not-start') return null;
  const shown = startingAgain ? t`Starting` : backgroundHostCouldNotStartNotice();
  return (
    <HandsFocusOnWhenRemoved>
      <PageSaysBackgroundProcessNeedsYou />
      <AnnounceText text={shown} announce={announce} />
      <CircleAlert className="size-3.5" aria-hidden />
      <span>{shown}</span>
      <Button
        size="sm"
        variant="outline"
        className="h-6 px-2 text-xs aria-disabled:opacity-50"
        aria-disabled={startingAgain || undefined}
        onClick={() => {
          if (startingAgain) return;
          setStartingAgain(true);
          void startBackgroundHost()
            .catch((error: unknown) => {
              console.warn('[background-host] Try again could not start it', error);
            })
            .finally(() => setStartingAgain(false));
        }}
      >
        <Trans>Try again</Trans>
      </Button>
      <Button
        size="sm"
        variant="ghost"
        className="h-6 px-2 text-xs"
        onClick={() => {
          void showBackgroundHostLog().catch((error: unknown) => {
            console.warn('[background-host] Show log could not reveal the log', error);
          });
        }}
      >
        <Trans>Show log</Trans>
      </Button>
    </HandsFocusOnWhenRemoved>
  );
}
