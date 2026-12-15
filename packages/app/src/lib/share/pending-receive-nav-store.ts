import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import { type DocumentPath, newPagePath } from '@inkeep/openknowledge-core/document-path';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { docPathFromHash, isContentRootHash } from '@/lib/doc-hash';

export type PendingReceiveNav =
  | { readonly kind: 'doc'; readonly path: DocumentPath }
  | { readonly kind: 'folder'; readonly path: string };

export interface PendingReceiveNavStore {
  arm(nav: PendingReceiveNav): void;
  clear(): void;
  getSnapshot(): PendingReceiveNav | null;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

function normalizeFolder(path: string): string {
  return path.replace(/^\/+|\/+$/g, '');
}

export function hashSelectsPendingNav(hash: string, armed: PendingReceiveNav): boolean {
  if (armed.kind === 'doc') return docPathFromHash(hash) === armed.path;
  if (isContentRootHash(hash)) return normalizeFolder(armed.path) === '';
  const route = parseDocRoute(hash);
  return (
    route?.kind === 'folder' && normalizeFolder(route.folderPath) === normalizeFolder(armed.path)
  );
}

export function createPendingReceiveNavStore(): PendingReceiveNavStore {
  let current: PendingReceiveNav | null = null;
  const listeners = new Set<() => void>();
  let unsubscribeRoute: (() => void) | null = null;

  function notify(): void {
    for (const l of listeners) l();
  }

  function setCurrent(next: PendingReceiveNav | null): void {
    if (current === next) return;
    current = next;
    notify();
  }

  function onHashChange(): void {
    if (current === null) return;
    if (hashSelectsPendingNav(currentRoute(), current)) return;
    setCurrent(null);
  }

  function ensureHashListener(): void {
    if (unsubscribeRoute !== null || typeof window === 'undefined') return;
    unsubscribeRoute = subscribeRoute(onHashChange);
  }

  return {
    arm(nav): void {
      ensureHashListener();
      setCurrent(nav);
    },
    clear(): void {
      setCurrent(null);
    },
    getSnapshot(): PendingReceiveNav | null {
      return current;
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose(): void {
      unsubscribeRoute?.();
      unsubscribeRoute = null;
      setCurrent(null);
    },
  };
}

export const pendingReceiveNavStore: PendingReceiveNavStore = createPendingReceiveNavStore();

export function matchesShareReceiveMiss(
  activeTarget: ResolvedNavigationTarget | null,
  armed: PendingReceiveNav | null,
): PendingReceiveNav | null {
  if (activeTarget?.kind !== 'missing' || armed?.kind !== 'doc') return null;
  return newPagePath(activeTarget.target) === armed.path ? armed : null;
}
