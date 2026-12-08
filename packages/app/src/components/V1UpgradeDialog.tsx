import { Trans, useLingui } from '@lingui/react/macro';
import {
  ArrowUpRight,
  CheckCircle2,
  CircleAlert,
  Folder,
  GitBranch,
  type LucideIcon,
  Settings2,
  SquareTerminal,
  XIcon,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@/components/ui/dialog';
import { Progress } from '@/components/ui/progress';
import { Spinner } from '@/components/ui/spinner';
import { V1UpgradeArt } from '@/components/V1UpgradeArt';
import type {
  OkV1UpgradeErrorCode,
  OkV1UpgradeOptInFailure,
  OkV1UpgradeSnapshot,
} from '@/lib/desktop-bridge-types';
import { useRelaunchInFlight } from '@/lib/relaunch-store';
import {
  dismissV1UpgradeToast,
  restoreV1UpgradeDialogFocus,
  startV1UpgradeOptIn,
} from '@/lib/v1-upgrade-store';

type LocalV1ErrorCode = 'busy' | 'not-available' | 'start-failed' | 'relaunch-failed';

interface V1UpgradeDialogProps {
  snapshot: OkV1UpgradeSnapshot | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface V1UpgradeDialogBodyProps {
  snapshot: OkV1UpgradeSnapshot;
  onOpenChange: (open: boolean) => void;
}

interface BeforeRowProps {
  readonly icon: LucideIcon;
  readonly title: ReactNode;
  readonly children?: ReactNode;
}

function BeforeRow({ icon: Icon, title, children }: BeforeRowProps) {
  return (
    <li className="flex items-start gap-3">
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-foreground"
      >
        <Icon className="size-4" />
      </span>
      <div className={children ? 'min-w-0 pt-px' : 'min-w-0 self-center'}>
        <p className="text-sm leading-snug font-medium text-foreground">{title}</p>
        {children ? (
          <p className="mt-0.5 text-1sm leading-normal text-muted-foreground">{children}</p>
        ) : null}
      </div>
    </li>
  );
}

const V1_UPGRADE_DIALOG_EYEBROW_ID = 'v1-upgrade-dialog-eyebrow';
const V1_UPGRADE_DIALOG_TAGLINE_ID = 'v1-upgrade-dialog-tagline';

const INLINE_CODE = 'rounded bg-muted px-1.25 py-px font-mono text-xs text-foreground';

interface PendingRelaunchState {
  readonly phase: 'ready' | 'error';
  readonly atSnapshot: OkV1UpgradeSnapshot;
}

function V1UpgradeDialogInner({ snapshot, onOpenChange }: V1UpgradeDialogBodyProps) {
  const { t } = useLingui();
  const [pendingRelaunch, setPendingRelaunch] = useState<PendingRelaunchState | null>(null);
  const [localErrorCode, setLocalErrorCode] = useState<LocalV1ErrorCode | null>(null);
  const relaunchInFlight = useRelaunchInFlight();

  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const openExternal = (url: string) => {
    if (!bridge) return;
    void bridge.shell.openExternal(url).catch((err: unknown) => {
      console.warn('[v1-upgrade-dialog] openExternal failed', err);
    });
  };

  const resolveErrorMessage = (
    code: OkV1UpgradeErrorCode | LocalV1ErrorCode | null,
  ): string | null => {
    if (code === null) return null;
    switch (code) {
      case 'busy':
        return t`Another update check is already running. Try again in a moment.`;
      case 'not-available':
        return t`OpenKnowledge 1.0 is currently unavailable for in-app download.`;
      case 'start-failed':
        return t`Couldn't start the 1.0 download.`;
      case 'feed-mismatch':
        return t`The update feed did not offer a matching OpenKnowledge 1.0 build, so nothing was installed. Download it manually from openknowledge.com/download.`;
      case 'already-staged':
        return t`Another update is already ready to install. Restart first, then upgrade to 1.0.`;
      case 'download-failed':
        return t`Couldn't download OpenKnowledge 1.0. Try again or download it manually.`;
      case 'relaunch-failed':
        return t`Couldn't restart to install OpenKnowledge 1.0. Download it manually or quit and reopen the app.`;
      case 'timeout':
        return t`Timed out checking for OpenKnowledge 1.0. Try again or download it manually.`;
      default: {
        const _exhaustive: never = code;
        return _exhaustive;
      }
    }
  };

  const handleOptInFailure = (reason: OkV1UpgradeOptInFailure): void => {
    switch (reason) {
      case 'manual-download-required':
        openExternal(snapshot.manualDownloadUrl);
        return;
      case 'busy':
        setLocalErrorCode('busy');
        return;
      case 'not-available':
        setLocalErrorCode('not-available');
        return;
      default: {
        const _exhaustive: never = reason;
        void _exhaustive;
      }
    }
  };

  const localRelaunchActive =
    localErrorCode === null &&
    pendingRelaunch !== null &&
    (pendingRelaunch.phase === 'ready'
      ? snapshot.phase === 'ready'
      : snapshot === pendingRelaunch.atSnapshot);
  const isRelaunching = relaunchInFlight || localRelaunchActive;
  const isBusy = snapshot.phase === 'checking' || snapshot.phase === 'downloading' || isRelaunching;
  const isReady = snapshot.phase === 'ready';
  const isRelaunchRetry = snapshot.phase === 'error' && snapshot.errorCode === 'relaunch-failed';
  const activeErrorCode: OkV1UpgradeErrorCode | LocalV1ErrorCode | null =
    localErrorCode ?? (snapshot.phase === 'error' ? snapshot.errorCode : null);
  const isAlreadyStaged = activeErrorCode === 'already-staged';
  const secondaryDeclines = !(isBusy || isReady || isAlreadyStaged);
  const errorMessage = resolveErrorMessage(activeErrorCode);
  const progressValue = snapshot.progressPercent ?? 0;

  const liveAnnouncement =
    snapshot.phase === 'checking' || snapshot.phase === 'downloading'
      ? t`Downloading OpenKnowledge 1.0`
      : isReady
        ? t`OpenKnowledge 1.0 is downloaded and ready to install.`
        : '';

  const handlePrimaryAction = async () => {
    setLocalErrorCode(null);
    if (isReady || isRelaunchRetry) {
      if (!bridge) return;
      setPendingRelaunch({
        phase: isReady ? 'ready' : 'error',
        atSnapshot: snapshot,
      });
      try {
        await bridge.update.relaunchNow();
      } catch (err: unknown) {
        console.warn('[v1-upgrade-dialog] relaunchNow failed', err);
        setPendingRelaunch(null);
        setLocalErrorCode('relaunch-failed');
      }
      return;
    }

    if (!snapshot.canInstallInApp) {
      openExternal(snapshot.manualDownloadUrl);
      return;
    }

    try {
      const result = await startV1UpgradeOptIn();
      if (result && !result.ok) {
        handleOptInFailure(result.reason);
      }
    } catch (err: unknown) {
      console.warn('[v1-upgrade-dialog] optInV1Upgrade failed', err);
      setLocalErrorCode('start-failed');
    }
  };

  const isDownloadPhase = snapshot.phase === 'checking' || snapshot.phase === 'downloading';

  return (
    <>
      <span className="sr-only" aria-live="polite" data-testid="v1-upgrade-live-status">
        {liveAnnouncement}
      </span>
      <div className="relative -mx-3 -mt-3 flex h-46 shrink-0 overflow-hidden rounded-lg border bg-linear-155 from-primary/10 from-10% to-primary/15">
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-[radial-gradient(color-mix(in_oklab,var(--primary)_18%,transparent)_1px,transparent_1px)] bg-size-[12px_12px] [mask-image:radial-gradient(ellipse_62%_95%_at_14%_50%,transparent_32%,var(--primary)_78%)] rtl:[mask-image:radial-gradient(ellipse_62%_95%_at_86%_50%,transparent_32%,var(--primary)_78%)]"
        />
        <div className="relative z-[1] flex w-53 shrink-0 flex-col justify-center ps-5.5">
          <p
            id={V1_UPGRADE_DIALOG_EYEBROW_ID}
            className="mb-2 font-mono text-2xs font-medium tracking-[0.06em] text-[oklch(from_var(--primary)_calc(l_-_0.08)_c_h)] uppercase dark:text-primary"
          >
            <Trans>OpenKnowledge 1.0</Trans>
          </p>
          <DialogTitle className="text-2xl leading-[1.15] font-light tracking-[-0.025em] text-foreground">
            <span id={V1_UPGRADE_DIALOG_TAGLINE_ID}>
              <Trans>Built for you, ready for your team.</Trans>
            </span>
          </DialogTitle>
        </div>
        <V1UpgradeArt variant="poster" className="absolute start-57 top-8.5" />
      </div>

      <DialogBody className="flex flex-col gap-4.5 py-0.5">
        <section aria-labelledby="v1-upgrade-before-heading" className="flex flex-col gap-2.5">
          <h3
            id="v1-upgrade-before-heading"
            className="font-mono text-2xs font-normal tracking-[0.06em] text-muted-foreground uppercase"
          >
            <Trans>Migration at a glance</Trans>
          </h3>
          <ul className="flex flex-col gap-3.5">
            <BeforeRow icon={Folder} title={<Trans>Your files stay where they are</Trans>}>
              <Trans>An AI agent will help register your projects as 1.0 brains.</Trans>
            </BeforeRow>
            <BeforeRow icon={Settings2} title={<Trans>Settings start fresh</Trans>}>
              <Trans>Set them again in the new app.</Trans>
            </BeforeRow>
            <BeforeRow
              icon={GitBranch}
              title={<Trans>Git sync is replaced by OpenKnowledge Cloud</Trans>}
            >
              {snapshot.hasGitProjects ? (
                <Trans>New cloud brains also power real-time collaboration.</Trans>
              ) : null}
            </BeforeRow>
            <BeforeRow icon={SquareTerminal} title={<Trans>The CLI is renamed</Trans>}>
              <Trans>
                <code className={INLINE_CODE}>ok</code> becomes{' '}
                <code className={INLINE_CODE}>open-knowledge</code>.
              </Trans>
            </BeforeRow>
          </ul>
        </section>

        {isReady ? (
          <div
            className="flex items-start gap-2 text-xs text-foreground"
            data-testid="v1-upgrade-ready"
          >
            <CheckCircle2 aria-hidden="true" className="mt-px size-3.5 shrink-0 text-success" />
            <span className="leading-snug">
              {snapshot.autoInstallOnAppQuit ? (
                <Trans>
                  OpenKnowledge 1.0 is downloaded. It installs when you restart now or the next time
                  you quit.
                </Trans>
              ) : (
                <Trans>OpenKnowledge 1.0 is downloaded and ready to install.</Trans>
              )}
            </span>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            className="flex items-start gap-2 text-xs text-foreground"
            data-testid="v1-upgrade-error"
          >
            <CircleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0 text-destructive" />
            <div className="flex min-w-0 flex-col items-start gap-2.5">
              <p className="leading-snug">{errorMessage}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => openExternal(snapshot.manualDownloadUrl)}
                data-testid="v1-upgrade-manual-download"
              >
                <Trans>Download manually</Trans>
                <ArrowUpRight
                  aria-hidden="true"
                  data-icon="inline-end"
                  className="size-3.5 rtl:-scale-x-100"
                />
              </Button>
            </div>
          </div>
        ) : null}
      </DialogBody>

      <DialogFooter className="sm:flex-wrap sm:items-center">
        {isDownloadPhase ? (
          <div
            className="flex min-w-0 flex-1 flex-col gap-1.5 sm:me-4"
            data-testid="v1-upgrade-progress"
          >
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span id="v1-upgrade-progress-label" className="truncate">
                {snapshot.phase === 'checking' ? (
                  <Trans>Checking OpenKnowledge 1.0</Trans>
                ) : (
                  <Trans>Downloading OpenKnowledge 1.0</Trans>
                )}
              </span>
              {snapshot.phase === 'downloading' ? (
                <span className="font-mono tabular-nums">{progressValue}%</span>
              ) : null}
            </div>
            <Progress
              aria-labelledby="v1-upgrade-progress-label"
              value={snapshot.phase === 'downloading' ? progressValue : undefined}
              indeterminateFillPercent={snapshot.phase === 'checking' ? 25 : undefined}
            />
          </div>
        ) : (
          <Button
            type="button"
            variant="link-muted"
            size="sm"
            onClick={() => openExternal(snapshot.migrationGuideUrl)}
            data-testid="v1-upgrade-migration-guide"
            className="-ms-1 h-auto gap-0.5 self-start rounded-md px-1 font-sans! text-xs font-semibold normal-case! underline decoration-border underline-offset-3 hover:decoration-current sm:me-auto sm:self-auto"
          >
            <span>
              <Trans>
                What you <strong className="font-semibold">need to know</strong>
              </Trans>
            </span>
            <ArrowUpRight aria-hidden="true" className="size-3 rtl:-scale-x-100" />
          </Button>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              if (secondaryDeclines) dismissV1UpgradeToast();
              onOpenChange(false);
            }}
            data-testid="v1-upgrade-cancel"
          >
            {secondaryDeclines ? <Trans>Not now</Trans> : <Trans>Close</Trans>}
          </Button>
          {!isAlreadyStaged ? (
            <Button
              type="button"
              disabled={isBusy}
              onClick={() => {
                void handlePrimaryAction();
              }}
              data-testid="v1-upgrade-primary"
            >
              {isBusy ? (
                <>
                  <Spinner aria-hidden="true" />
                  {isRelaunching ? <Trans>Restarting</Trans> : <Trans>Downloading</Trans>}
                </>
              ) : isReady || isRelaunchRetry ? (
                <Trans>Restart &amp; Install 1.0</Trans>
              ) : !snapshot.canInstallInApp ? (
                <>
                  <Trans>Download 1.0</Trans>
                  <ArrowUpRight aria-hidden="true" className="size-3.5 rtl:-scale-x-100" />
                </>
              ) : snapshot.phase === 'error' ? (
                <Trans>Retry</Trans>
              ) : (
                <Trans>Upgrade now</Trans>
              )}
            </Button>
          ) : null}
        </div>
      </DialogFooter>
      <DialogClose asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="absolute end-5 top-5 z-10 bg-card hover:bg-muted dark:hover:bg-muted"
          data-testid="v1-upgrade-close"
        >
          <XIcon aria-hidden="true" />
          <span className="sr-only">
            <Trans>Close</Trans>
          </span>
        </Button>
      </DialogClose>
    </>
  );
}

export function V1UpgradeDialog({ snapshot, open, onOpenChange }: V1UpgradeDialogProps) {
  if (!snapshot?.availableVersion) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="gap-5 sm:max-w-130"
        showCloseButton={false}
        aria-describedby={undefined}
        aria-labelledby={`${V1_UPGRADE_DIALOG_EYEBROW_ID} ${V1_UPGRADE_DIALOG_TAGLINE_ID}`}
        data-testid="v1-upgrade-dialog"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreV1UpgradeDialogFocus();
        }}
      >
        <V1UpgradeDialogInner snapshot={snapshot} onOpenChange={onOpenChange} />
      </DialogContent>
    </Dialog>
  );
}
