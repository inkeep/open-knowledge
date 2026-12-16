import { t } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import { Trans } from '@lingui/react/macro';
import { useEffect, useState } from 'react';
import { AppUpdateRequiredBanner } from '@/components/AppUpdateRequiredBanner';
import { HEADER_BANNER_CODE_CLASS, HeaderBanner } from '@/components/HeaderBanner';
import { NoticeActionControl } from '@/components/notice-card';
import { useDocumentContext } from '@/editor/DocumentContext';
import { useAppUpdateRequired } from '@/lib/app-update-required';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { okCliCommandName, okCliRunsFolderCommands, okProductName } from '@/lib/channel-cli-copy';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { type CollabUrlError, isCloudAuthRejection } from '@/lib/use-collab-url';

const GRACE_PERIOD_MS = 500;

type BannerMode = 'hidden' | 'retrying' | 'terminal';

export function computeBannerMode(
  collabUrl: string | null,
  collabTerminal: boolean,
  graceElapsed: boolean,
): BannerMode {
  if (collabTerminal) return 'terminal';
  if (collabUrl !== null) return 'hidden';
  return graceElapsed ? 'retrying' : 'hidden';
}

type CollabError = CollabUrlError | null;

export function isNoCollabServerError(err: CollabError): boolean {
  return err?.kind === 'null-collab';
}

export function describeError(err: CollabError): string {
  if (err === null) return t`no response`;
  if (err.kind === 'null-collab') return t`the server responded but server.lock has no port yet`;
  if (err.code === 'network') {
    if (!okCliRunsFolderCommands()) return t`network error`;
    const cliCommand = okCliCommandName();
    return t`network error (is \`${cliCommand} start\` running?)`;
  }
  if (err.code === 'invalid-body') return t`The server returned invalid connection information`;
  const code = err.code;
  return t`The server returned HTTP ${code}`;
}

export function cloudConnectingCopy(err: CollabError): string {
  if (err === null) return t`Connecting to the cloud…`;
  if (isCloudAuthRejection(err))
    return t`You're signed out of this brain. Sign in again to reconnect.`;
  return t`Can't reach the cloud. Retrying automatically.`;
}

export function cloudGaveUpCopy(err: CollabError): string {
  if (isCloudAuthRejection(err))
    return t`You're signed out of this brain. Sign in again to reconnect.`;
  return t`The cloud kept answering with an error. Try again in a moment.`;
}

export function ConnectingBanner() {
  useLingui();
  const { collabUrl, collabTerminal, collabLastError, retryCollab } = useDocumentContext();
  const [graceElapsed, setGraceElapsed] = useState(false);
  const updateRequired = useAppUpdateRequired();

  useEffect(() => {
    if (collabUrl !== null || collabTerminal) {
      setGraceElapsed(false);
      return;
    }
    const timer = setTimeout(() => setGraceElapsed(true), GRACE_PERIOD_MS);
    return () => clearTimeout(timer);
  }, [collabUrl, collabTerminal]);

  if (updateRequired) return <AppUpdateRequiredBanner />;

  const mode = computeBannerMode(collabUrl, collabTerminal, graceElapsed);

  if (mode === 'hidden') return null;

  if (mode === 'terminal') {
    const isNoCollabServer = isNoCollabServerError(collabLastError);
    const errorDetail = describeError(collabLastError);
    const cliCommand = okCliCommandName();
    const productName = okProductName();
    return (
      <HeaderBanner
        severity="destructive"
        actions={
          <NoticeActionControl
            variant="outline"
            action={{ kind: 'retry', onSelect: retryCollab }}
          />
        }
      >
        {!okCliRunsFolderCommands() ? (
          isNoCollabServer ? (
            <Trans>No collab server for this worktree. Reopen the brain.</Trans>
          ) : (
            <Trans>
              Couldn't reach collab server — {errorDetail}. Try quitting and reopening {productName}
              .
            </Trans>
          )
        ) : isNoCollabServer ? (
          <Trans>
            No collab server for this worktree — run{' '}
            <code className={HEADER_BANNER_CODE_CLASS}>{cliCommand} start</code> here, or reopen the
            brain.
          </Trans>
        ) : isDesktopPage() ? (
          <Trans>
            Couldn't reach collab server — {errorDetail}. Try quitting and reopening {productName},
            or collect logs with{' '}
            <code className={HEADER_BANNER_CODE_CLASS}>{cliCommand} diagnose bundle</code>.
          </Trans>
        ) : (
          <Trans>
            Couldn't reach collab server — {errorDetail}. Try restarting{' '}
            <code className={HEADER_BANNER_CODE_CLASS}>{cliCommand} start</code>, or collect logs
            with <code className={HEADER_BANNER_CODE_CLASS}>{cliCommand} diagnose bundle</code>.
          </Trans>
        )}
      </HeaderBanner>
    );
  }

  if (isCloudBrain()) {
    return (
      <HeaderBanner
        severity="info"
        actions={
          collabLastError !== null ? (
            <NoticeActionControl
              variant="outline"
              action={{ kind: 'retry', onSelect: retryCollab }}
            />
          ) : undefined
        }
      >
        {cloudConnectingCopy(collabLastError)}
      </HeaderBanner>
    );
  }

  return (
    <HeaderBanner severity="info">
      <Trans>Connecting — waiting for collab server</Trans>
    </HeaderBanner>
  );
}
