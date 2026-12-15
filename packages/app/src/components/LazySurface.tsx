import { useLingui } from '@lingui/react/macro';
import { type ReactNode, Suspense, useState } from 'react';
import { createPortal } from 'react-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { useChunkLoadFailureCopy } from '@/components/ChunkFailureFallback';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogAction,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Spinner } from '@/components/ui/spinner';
import { useDeferredAnnouncement } from '@/hooks/use-deferred-announcement';
import { isChunkLoadError } from '@/lib/chunk-load-error';

const LOADING_NOTE_DELAY_MS = 150;

function LazySurfaceBoundary({
  loading,
  failure,
  children,
}: {
  loading: ReactNode;
  failure: ReactNode;
  children: ReactNode;
}) {
  return (
    <ErrorBoundary
      fallbackRender={({ error }) => {
        if (!isChunkLoadError(error)) throw error;
        return failure;
      }}
    >
      <Suspense fallback={loading}>{children}</Suspense>
    </ErrorBoundary>
  );
}

function LoadingNote({ className }: { className: string }) {
  const { t } = useLingui();
  const shown = useDeferredAnnouncement(LOADING_NOTE_DELAY_MS);
  return (
    <div role="status" aria-live="polite">
      {shown ? (
        <div className={className} data-testid="lazy-surface-loading">
          <Spinner aria-hidden="true" />
          <span className="sr-only">{t`Loading`}</span>
        </div>
      ) : null}
    </div>
  );
}

function OverlayLoading() {
  return createPortal(
    <LoadingNote className="pointer-events-none fixed inset-x-0 top-1/2 z-50 mx-auto flex w-fit -translate-y-1/2 items-center rounded-lg bg-popover p-2 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10" />,
    document.body,
  );
}

function OverlayLoadFailure({ open, onDismiss }: { open: boolean; onDismiss: () => void }) {
  const { t } = useLingui();
  const copy = useChunkLoadFailureCopy();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onDismiss();
      }}
    >
      <DialogContent data-testid="lazy-surface-load-error">
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.hint}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogAction onClick={() => window.location.reload()}>{t`Reload`}</DialogAction>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PanelLoadFailure() {
  const { t } = useLingui();
  const copy = useChunkLoadFailureCopy();
  return (
    <div
      role="alert"
      className="flex flex-col gap-1 px-4 py-3 text-xs"
      data-testid="lazy-surface-load-error"
    >
      <p className="text-destructive">{copy.title}</p>
      <p className="text-muted-foreground">{copy.hint}</p>
      <Button
        variant="outline"
        size="sm"
        className="mt-1 self-start"
        onClick={() => window.location.reload()}
      >
        {t`Reload`}
      </Button>
    </div>
  );
}

export function LazyOverlay({
  open,
  onDismiss,
  children,
}: {
  open: boolean;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  if (!open && !opened) return null;
  return (
    <LazySurfaceBoundary
      loading={open ? <OverlayLoading /> : null}
      failure={<OverlayLoadFailure open={open} onDismiss={onDismiss} />}
    >
      {children}
    </LazySurfaceBoundary>
  );
}

function PanelLoading() {
  return <LoadingNote className="flex items-center px-4 py-3 text-xs text-muted-foreground" />;
}

export function LazyPanel({ loading, children }: { loading?: ReactNode; children: ReactNode }) {
  return (
    <LazySurfaceBoundary
      loading={loading === undefined ? <PanelLoading /> : loading}
      failure={<PanelLoadFailure />}
    >
      {children}
    </LazySurfaceBoundary>
  );
}
