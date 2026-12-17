import type { BaseUIEvent } from '@base-ui/react/types';
import { APP_DOWNLOAD_PAGE_URL } from '@inkeep/openknowledge-core/cloud-constants';
import { Trans } from '@lingui/react/macro';
import { Monitor } from 'lucide-react';
import {
  type KeyboardEvent,
  type SyntheticEvent,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import { OUTLINE_NAV_EVENT } from '@/components/OutlinePanel';
import { buttonVariants } from '@/components/ui/base-button';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from '@/components/ui/base-popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { TextLink } from '@/components/ui/text-link';
import { currentDocumentIndex, subscribeDocumentIndex } from '@/editor/page-list-cache';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import {
  getBrowserBrainId,
  getControlPlane,
  subscribeBrowserBrain,
} from '@/lib/brain-capabilities';
import { cloudDesktopHandoffUrl, isCloudDesktopBrowser } from '@/lib/cloud-desktop-handoff';
import { anchorFromHash, docPathFromHash } from '@/lib/doc-hash';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { cn } from '@/lib/utils';

const DESKTOP_LINK_STYLE = { variant: 'ghost', size: 'icon' } as const;

const OPEN_IN_DESKTOP_DOWNLOAD_URL = `${APP_DOWNLOAD_PAGE_URL}?utm_content=open-in-desktop`;

const NOT_INSTALLED_HINT_DELAY_MS = 2500;

function showHintUntilHandedOff(onStillHere: () => void, onHandedOff: () => void): () => void {
  const stop = () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('pagehide', handOff);
    window.removeEventListener('blur', handOff);
  };
  const handOff = () => {
    stop();
    onHandedOff();
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') handOff();
  };
  const timer = setTimeout(() => {
    if (document.visibilityState === 'visible') onStillHere();
  }, NOT_INSTALLED_HINT_DELAY_MS);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('pagehide', handOff);
  window.addEventListener('blur', handOff);
  return stop;
}

function subscribeLocation(listener: () => void): () => void {
  const events = [OUTLINE_NAV_EVENT, 'popstate'];
  for (const event of events) window.addEventListener(event, listener);
  const unsubscribeRoute = subscribeRoute(listener);
  return () => {
    for (const event of events) window.removeEventListener(event, listener);
    unsubscribeRoute();
  };
}

function locationSnapshot(): string {
  return currentRoute();
}

function leaveSpaceToTheLink(event: BaseUIEvent<KeyboardEvent<Element>>) {
  if (event.key === ' ') event.preventBaseUIHandler();
}

export function OpenInDesktopButton({ doc }: { doc: string | null }) {
  const hash = useSyncExternalStore(subscribeLocation, locationSnapshot, () => '');
  const brainId = useSyncExternalStore(subscribeBrowserBrain, getBrowserBrainId, getBrowserBrainId);
  const documentIndex = useSyncExternalStore(
    subscribeDocumentIndex,
    currentDocumentIndex,
    currentDocumentIndex,
  );
  const settingUp = usePresentedPendingBrain() !== null;
  const [attempt, setAttempt] = useState(0);
  const [notInstalled, setNotInstalled] = useState(false);
  const downloadRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (attempt === 0) return;
    return showHintUntilHandedOff(
      () => {
        flushSync(() => setNotInstalled(true));
        downloadRef.current?.focus();
      },
      () => setNotInstalled(false),
    );
  }, [attempt]);
  if (
    settingUp ||
    window.okDesktop ||
    getControlPlane().kind !== 'cloud' ||
    !isCloudDesktopBrowser(navigator)
  )
    return null;
  const path = doc === null ? null : (documentIndex.listedPath(doc) ?? null);
  const currentUrl = (currentHash = currentRoute()) =>
    cloudDesktopHandoffUrl(
      window.location.origin,
      brainId,
      path,
      path !== null && docPathFromHash(currentHash) === path ? anchorFromHash(currentHash) : null,
    );
  const href = currentUrl(hash);
  if (href === null) return null;
  const refreshTarget = (event: SyntheticEvent<HTMLAnchorElement>) => {
    const next = currentUrl();
    if (next === null) event.preventDefault();
    else event.currentTarget.href = next;
  };
  return (
    <Popover
      onOpenChange={(open, details) => {
        if (details.reason === 'trigger-press') {
          setNotInstalled(false);
          setAttempt((count) => count + 1);
          if (!open) details.cancel();
        } else if (!open) {
          setAttempt(0);
        }
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              nativeButton={false}
              role="link"
              onKeyDown={leaveSpaceToTheLink}
              onKeyUp={leaveSpaceToTheLink}
              render={
                <a // oxlint-disable-line jsx-a11y/anchor-has-content -- Base UI's render merges the tooltip trigger's children into this anchor.
                  href={href}
                  data-variant={DESKTOP_LINK_STYLE.variant}
                  className={cn(
                    buttonVariants(DESKTOP_LINK_STYLE),
                    'size-7 hover:bg-accent text-muted-foreground pointer-coarse:size-10',
                  )}
                  onClick={refreshTarget}
                  onAuxClick={refreshTarget}
                  onContextMenu={refreshTarget}
                  onPointerDown={refreshTarget}
                  onFocus={refreshTarget}
                  onKeyDown={refreshTarget}
                />
              }
            />
          }
        >
          <Monitor aria-hidden="true" className="size-4" />
          <span className="sr-only">
            <Trans>Open in Desktop</Trans>
          </span>
        </TooltipTrigger>
        <TooltipContent>
          <Trans>Open in Desktop</Trans>
        </TooltipContent>
      </Tooltip>
      <PopoverContent align="end" initialFocus={false}>
        <PopoverTitle>
          {notInstalled ? (
            <Trans>Open in Desktop</Trans>
          ) : (
            <Trans>Opening in the desktop app</Trans>
          )}
        </PopoverTitle>
        <PopoverDescription>
          <Trans>
            Don't have it?{' '}
            <TextLink ref={downloadRef} href={OPEN_IN_DESKTOP_DOWNLOAD_URL} external>
              Download the app
            </TextLink>
          </Trans>
          <span aria-live="polite">
            {notInstalled ? (
              <span className="mt-1 block">
                <Trans>Looks like the desktop app isn't installed yet.</Trans>
              </span>
            ) : null}
          </span>
        </PopoverDescription>
      </PopoverContent>
    </Popover>
  );
}
