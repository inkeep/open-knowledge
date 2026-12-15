import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { t } from '@lingui/core/macro';
import { useEffect, useLayoutEffect, useSyncExternalStore } from 'react';
import { clients } from '@/lib/data/clients/installed-clients';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { toast, toastId } from '@/lib/toast';
import { backgroundProcessNeedsYou } from './background-process-status';
import { startBackgroundProcess } from './window-background-host';
import { windowBridge } from './window-bridge';

const MESSAGE_TOAST_ID = toastId('background-process-needs-you');

export function backgroundProcessNeedsYouTitle(): string {
  return t`Can't open a brain on this computer right now`;
}

export function tryBackgroundProcessAgain(): void {
  startBackgroundProcess(windowBridge()).catch((error: unknown) => {
    console.warn('[background-process] Try again could not start it', error);
  });
}

export function reportBackgroundProcessProblem(): void {
  emitLocalMenuAction('report-bug');
}

export function showBackgroundProcessMessage(): void {
  if (aPageSaysIt()) return;
  toast.show({
    title: t`OpenKnowledge can't open a brain on this computer right now.`,
    tone: 'error',
    id: MESSAGE_TOAST_ID,
    scope: 'window',
    lifetime: { kind: 'until-cleared' },
    actions: {
      main: {
        kind: 'retry',
        label: t`Try again`,
        onSelect: tryBackgroundProcessAgain,
        completion: 'keep',
      },
      others: [
        {
          key: 'report',
          kind: 'act',
          label: t`Report a problem`,
          onSelect: reportBackgroundProcessProblem,
          completion: 'keep',
        },
      ],
    },
  });
}

function backgroundProcessStatus(): BackgroundHostStatus | null {
  return clients().thisComputer?.backgroundProcess.current() ?? null;
}

function subscribeToBackgroundProcess(listener: () => void): () => void {
  return clients().thisComputer?.backgroundProcess.subscribe(listener) ?? (() => {});
}

export function useBackgroundProcessStatus(): BackgroundHostStatus | null {
  return useSyncExternalStore(
    subscribeToBackgroundProcess,
    backgroundProcessStatus,
    backgroundProcessStatus,
  );
}

export function useBackgroundProcessNeedsYou(): boolean {
  return backgroundProcessNeedsYou(useBackgroundProcessStatus());
}

// precedent #project-scope-as-one-unit app-wide: counts the mounted pages that say the background process needs the person, so it follows mounts, not projects
let pagesSayingIt = 0;
const pageListeners = new Set<() => void>();

function countPageSayingIt(change: 1 | -1): void {
  pagesSayingIt += change;
  for (const listener of pageListeners) listener();
}

function aPageSaysIt(): boolean {
  return pagesSayingIt > 0;
}

function subscribeToPagesSayingIt(listener: () => void): () => void {
  pageListeners.add(listener);
  return () => {
    pageListeners.delete(listener);
  };
}

export function usePageSaysBackgroundProcessNeedsYou(): void {
  useLayoutEffect(() => {
    countPageSayingIt(1);
    toast.clear(MESSAGE_TOAST_ID);
    return () => countPageSayingIt(-1);
  }, []);
}

export function PageSaysBackgroundProcessNeedsYou() {
  usePageSaysBackgroundProcessNeedsYou();
  return null;
}

export function BackgroundProcessMessage() {
  const needsYou = useBackgroundProcessNeedsYou();
  const pageSaysIt = useSyncExternalStore(subscribeToPagesSayingIt, aPageSaysIt, aPageSaysIt);
  const shown = needsYou && !pageSaysIt;
  useEffect(() => {
    if (!shown) return;
    showBackgroundProcessMessage();
    return () => {
      toast.clear(MESSAGE_TOAST_ID);
    };
  }, [shown]);
  return null;
}
