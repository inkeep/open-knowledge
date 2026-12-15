import { type ReactNode, useEffect, useRef, useSyncExternalStore } from 'react';
import { FILE_VIEWER_REGION_SELECTOR } from '@/components/file-viewer-region';
import { registerBrainScopeReset } from '@/lib/brain-scope';

interface PreviewHost {
  readonly path: string;
  readonly element: HTMLElement;
}

let host: PreviewHost | null = null;
let previewOpenFor: string | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function publish(next: PreviewHost | null): void {
  host = next;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function snapshot(): PreviewHost | null {
  return host;
}

registerBrainScopeReset(() => {
  host = null;
  previewOpenFor = null;
  notify();
});

export function FileVersionPreviewHost({ path, children }: { path: string; children: ReactNode }) {
  const covered = useFileVersionPreviewOpen(path);
  const viewer = useRef<HTMLDivElement>(null);
  const wasCovered = useRef(covered);
  useEffect(() => {
    const uncovered = wasCovered.current && !covered;
    wasCovered.current = covered;
    const active = document.activeElement;
    if (!uncovered || (active !== null && active !== document.body)) return;
    const named = viewer.current?.querySelector<HTMLElement>(FILE_VIEWER_REGION_SELECTOR);
    (named ?? viewer.current)?.focus();
  }, [covered]);
  return (
    <div className="relative h-full min-h-0">
      <div
        ref={viewer}
        data-file-live-viewer=""
        tabIndex={-1}
        inert={covered}
        className="h-full min-h-0"
      >
        {children}
      </div>
      <div
        data-file-version-preview-host=""
        className="absolute inset-0 z-20 empty:hidden"
        ref={(element) => {
          if (element === null) return;
          publish({ path, element });
          return () => {
            if (host?.element === element) publish(null);
          };
        }}
      />
    </div>
  );
}

function useFileVersionPreviewOpen(path: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => previewOpenFor === path,
    () => false,
  );
}

export function useFileVersionPreviewHost(path: string): HTMLElement | null {
  const current = useSyncExternalStore(subscribe, snapshot, snapshot);
  return current?.path === path ? current.element : null;
}

export function useCoversFileViewer(path: string, open: boolean): void {
  useEffect(() => {
    if (!open) return;
    previewOpenFor = path;
    notify();
    return () => {
      if (previewOpenFor !== path) return;
      previewOpenFor = null;
      notify();
    };
  }, [path, open]);
}
