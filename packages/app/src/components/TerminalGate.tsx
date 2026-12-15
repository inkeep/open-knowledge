import { useLingui } from '@lingui/react/macro';
import { Suspense } from 'react';
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';
import { Button } from '@/components/ui/base-button';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import type { TerminalCommandId } from './handoff/terminal-command-events';
import type { TerminalLaunchIntent } from './handoff/terminal-launch-events';
import type { TerminalRerunOffer } from './TerminalPanel';
import { TerminalStartingNotice } from './TerminalStartingNotice';

const TerminalPanel = lazyWithPreload(() =>
  import('./TerminalPanel').then((m) => ({ default: m.TerminalPanel })),
);

interface TerminalGateProps {
  readonly bridge: OkDesktopBridge;
  readonly onClose?: () => void;
  readonly onExit?: (info: { readonly exitCode: number; readonly signal: number | null }) => void;
  readonly onTitleChange?: (title: string) => void;
  readonly launch?: TerminalLaunchIntent | null;
  readonly commandId?: TerminalCommandId | null;
  readonly adoptPtyId?: string | null;
  readonly adoptFolder?: string | null;
  readonly cwd?: string | null;
  readonly rerun?: TerminalRerunOffer | null;
  readonly onPtyId?: (ptyId: string | null) => void;
}

export function TerminalGate({
  bridge,
  onClose,
  onExit,
  onTitleChange,
  launch = null,
  commandId = null,
  adoptPtyId = null,
  adoptFolder = null,
  cwd = null,
  rerun = null,
  onPtyId,
}: TerminalGateProps) {
  return (
    <ErrorBoundary
      fallbackRender={(props) => <TerminalErrorFallback {...props} />}
      onError={(error, info) => {
        console.error(
          '[TerminalGate] rendered fallback for the terminal panel',
          error,
          info.componentStack,
        );
      }}
    >
      <Suspense fallback={<TerminalStartingNotice />}>
        <TerminalPanel
          bridge={bridge}
          className="h-full"
          onClose={onClose}
          onExit={onExit}
          onTitleChange={onTitleChange}
          launch={launch}
          commandId={commandId}
          adoptPtyId={adoptPtyId}
          adoptFolder={adoptFolder}
          cwd={cwd}
          rerun={rerun}
          onPtyId={onPtyId}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

function TerminalErrorFallback({ error }: FallbackProps) {
  const { t } = useLingui();
  const message = isChunkLoadError(error)
    ? chunkLoadCopy().summary
    : t`Something went wrong starting the terminal.`;
  return (
    <section
      aria-label={t`Terminal failed to load`}
      className="flex h-full w-full flex-col items-center justify-center gap-3 bg-background p-6 text-center"
      role="alert"
    >
      <p className="max-w-sm text-sm text-foreground">{message}</p>
      <Button onClick={() => window.location.reload()}>{t`Reload`}</Button>
    </section>
  );
}
