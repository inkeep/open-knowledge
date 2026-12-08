import { Trans, useLingui } from '@lingui/react/macro';
import { ArrowRight, PartyPopper, Sparkle, X } from 'lucide-react';
import {
  Component,
  type ErrorInfo,
  lazy,
  type MouseEvent,
  type ReactNode,
  Suspense,
  useState,
} from 'react';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { V1UpgradeArt } from '@/components/V1UpgradeArt';
import { useRelaunchInFlight } from '@/lib/relaunch-store';
import { useSingleFileMode } from '@/lib/single-file-mode';
import {
  closeV1UpgradeDialog,
  dismissV1UpgradeToast,
  openV1UpgradeDialog,
  setV1UpgradeDialogOpen,
  shouldShowV1AboutCard,
  shouldShowV1CornerToast,
  shouldShowV1HelpCallout,
  useV1UpgradeState,
} from '@/lib/v1-upgrade-store';

const LazyV1UpgradeDialog = lazy(() =>
  import('@/components/V1UpgradeDialog').then((mod) => ({ default: mod.V1UpgradeDialog })),
);

class V1UpgradeDialogBoundary extends Component<
  { readonly children: ReactNode },
  { readonly failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.warn('[v1-upgrade-dialog] failed to load or render', error, info.componentStack);
    closeV1UpgradeDialog();
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

export function V1UpgradeDialogHost() {
  const { snapshot, dialogOpen, dialogEverOpened } = useV1UpgradeState();
  if (!dialogEverOpened && !dialogOpen) return null;
  return (
    <V1UpgradeDialogBoundary>
      <Suspense fallback={null}>
        <LazyV1UpgradeDialog
          snapshot={snapshot}
          open={dialogOpen}
          onOpenChange={setV1UpgradeDialogOpen}
        />
      </Suspense>
    </V1UpgradeDialogBoundary>
  );
}

export function V1UpgradeCornerToast() {
  const { t } = useLingui();
  const { snapshot } = useV1UpgradeState();
  if (!shouldShowV1CornerToast(snapshot) || !snapshot) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="v1-upgrade-corner-toast"
      className="floating-card-surface relative w-70 max-w-full shrink-0 overflow-hidden rounded-xl text-card-foreground"
    >
      <div aria-hidden="true" className="relative flex h-22 items-end bg-primary/10 px-8.5">
        <div className="absolute inset-0 bg-[radial-gradient(color-mix(in_oklab,var(--primary)_14%,transparent)_1px,transparent_1px)] bg-size-[12px_12px]" />
        <div className="absolute inset-x-0 bottom-0 h-13 bg-linear-to-b from-transparent to-card to-92%" />
        <V1UpgradeArt variant="card" />
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="absolute end-1.5 top-1.5 z-10 text-muted-foreground hover:bg-card/60 hover:text-foreground dark:hover:bg-card/60"
        aria-label={t`Dismiss OpenKnowledge 1.0 notice`}
        onClick={() => dismissV1UpgradeToast()}
        data-testid="v1-upgrade-toast-close"
      >
        <X aria-hidden="true" className="size-3.5" />
      </Button>
      <div className="flex flex-col items-start gap-1.5 p-4">
        <h2 className="flex items-center gap-2 text-sm leading-snug font-medium text-foreground">
          <PartyPopper aria-hidden="true" className="size-4 shrink-0 text-primary" />
          <Trans>OpenKnowledge 1.0 is here!</Trans>
        </h2>
        <ul className="flex flex-col gap-1 text-xs leading-normal text-muted-foreground">
          <li className="flex items-center gap-2">
            <span aria-hidden="true" className="size-1 shrink-0 rounded-full bg-current" />
            <Trans>Live collaboration</Trans>
          </li>
          <li className="flex items-center gap-2">
            <span aria-hidden="true" className="size-1 shrink-0 rounded-full bg-current" />
            <Trans>Cloud storage</Trans>
          </li>
          <li className="flex items-center gap-2">
            <span aria-hidden="true" className="size-1 shrink-0 rounded-full bg-current" />
            <Trans>Team management</Trans>
          </li>
        </ul>
        <Button
          type="button"
          className="mt-2 w-full"
          onClick={() => openV1UpgradeDialog()}
          data-testid="v1-upgrade-toast-review"
        >
          <Trans>Upgrade to 1.0</Trans>
          <ArrowRight
            aria-hidden="true"
            data-icon="inline-end"
            className="size-3.5 rtl:-scale-x-100"
          />
        </Button>
      </div>
    </div>
  );
}

function useV1UpgradeRestart(
  openDialogInstead: (trigger: HTMLElement) => void = openV1UpgradeDialog,
) {
  const relaunchInFlight = useRelaunchInFlight();
  const { snapshot } = useV1UpgradeState();
  const [restarting, setRestarting] = useState(false);

  const restart = async (trigger: HTMLElement) => {
    const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
    if (!bridge) return;
    setRestarting(true);
    try {
      await bridge.update.relaunchNow();
    } catch (err: unknown) {
      console.warn('[v1-upgrade] relaunchNow failed', err);
      setRestarting(false);
      openDialogInstead(trigger);
    }
  };

  return { busy: (restarting && snapshot?.phase === 'ready') || relaunchInFlight, restart };
}

export function V1UpgradeReadyNotice() {
  const { t } = useLingui();
  const { snapshot, dialogOpen } = useV1UpgradeState();
  const { busy, restart } = useV1UpgradeRestart();
  const [dismissed, setDismissed] = useState(false);
  if (!snapshot?.availableVersion || snapshot.phase !== 'ready' || dialogOpen || dismissed) {
    return null;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="v1-upgrade-ready-notice"
      className="floating-card-surface relative flex w-fit max-w-full flex-col gap-2 py-2 ps-3 pe-9 text-xs text-muted-foreground"
    >
      <span className="min-w-0 leading-snug wrap-anywhere">
        <Trans>OpenKnowledge 1.0 is downloaded.</Trans>
      </span>
      <div className="absolute end-1.5 top-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-5 shrink-0 text-muted-foreground hover:text-sidebar-foreground"
          aria-label={t`Dismiss notice`}
          onClick={() => setDismissed(true)}
          data-testid="v1-upgrade-ready-notice-dismiss"
        >
          <X aria-hidden="true" className="size-3" />
        </Button>
      </div>
      <div className="flex ps-1">
        <Button
          type="button"
          variant="link-muted"
          disabled={busy}
          onClick={(event) => {
            void restart(event.currentTarget);
          }}
          data-testid="v1-upgrade-ready-notice-restart"
          className="h-auto gap-1.5 p-0 text-xs font-medium underline decoration-muted-foreground/40 underline-offset-2 hover:text-sidebar-foreground hover:decoration-sidebar-foreground"
        >
          {busy ? <Spinner aria-hidden="true" className="size-3" /> : null}
          <Trans>Restart to get started</Trans>
        </Button>
      </div>
    </div>
  );
}

interface V1UpgradeCalloutProps {
  readonly ready: boolean;
  readonly busy: boolean;
  readonly testId: string;
  readonly onSelect: (event: MouseEvent<HTMLButtonElement>) => void;
}

function V1UpgradeCallout({ ready, busy, testId, onSelect }: V1UpgradeCalloutProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      disabled={busy}
      onClick={onSelect}
      data-testid={testId}
      className="h-auto w-full justify-start gap-2.5 rounded-lg p-2.5 text-start font-normal whitespace-normal"
    >
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary"
      >
        <Sparkle className="size-4" />
      </span>
      {ready ? (
        <span className="flex min-w-0 items-center gap-1.5 text-1sm leading-4 text-foreground">
          {busy ? <Spinner aria-hidden="true" className="size-3 shrink-0" /> : null}
          <Trans>Restart to get started</Trans>
        </span>
      ) : (
        <span className="flex min-w-0 flex-col gap-1">
          <span className="text-1sm leading-4 text-foreground">
            <Trans>Upgrade to 1.0</Trans>
          </span>
          <span className="flex items-center gap-1 text-xs leading-4 text-muted-foreground">
            <Trans>Learn more</Trans>
            {busy ? (
              <Spinner aria-hidden="true" className="size-3" />
            ) : (
              <ArrowRight aria-hidden="true" className="size-3 rtl:-scale-x-100" />
            )}
          </span>
        </span>
      )}
    </Button>
  );
}

export function V1UpgradeHelpCallout({ onBeforeOpen }: { readonly onBeforeOpen: () => void }) {
  const { snapshot } = useV1UpgradeState();
  const openDialog = () => {
    onBeforeOpen();
    openV1UpgradeDialog();
  };
  const { busy, restart } = useV1UpgradeRestart(openDialog);
  const windowShowsCornerCard = !useSingleFileMode();
  if (!shouldShowV1HelpCallout(snapshot, { windowShowsCornerCard }) || !snapshot) return null;
  const ready = snapshot.phase === 'ready';

  return (
    <div className="mt-3 border-t pt-2">
      <V1UpgradeCallout
        ready={ready}
        busy={busy}
        testId="v1-upgrade-help-callout"
        onSelect={(event) => {
          if (ready) {
            void restart(event.currentTarget);
            return;
          }
          openDialog();
        }}
      />
    </div>
  );
}

export function V1UpgradeAboutCard() {
  const { snapshot } = useV1UpgradeState();
  const { busy, restart } = useV1UpgradeRestart();
  if (!shouldShowV1AboutCard(snapshot) || !snapshot) return null;
  const ready = snapshot.phase === 'ready';

  return (
    <div data-testid="v1-upgrade-about-card" className="rounded-lg border p-1">
      <V1UpgradeCallout
        ready={ready}
        busy={busy}
        testId="v1-upgrade-about-review"
        onSelect={(event) => {
          if (ready) {
            void restart(event.currentTarget);
            return;
          }
          openV1UpgradeDialog();
        }}
      />
    </div>
  );
}
