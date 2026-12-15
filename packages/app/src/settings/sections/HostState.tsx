import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans as TranslatedNotice } from '@lingui/react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { PageSaysBackgroundProcessNeedsYou } from '@/cloud-web/desktop-window/background-process-message';
import { type Announce, AnnounceText } from '@/components/LiveAnnouncement';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/base-button';
import {
  backgroundHostCouldNotStartNotice,
  backgroundHostSafetyMessage,
  backgroundHostSafetyNotice,
  showBackgroundHostLog,
  startBackgroundHost,
  useBackgroundHostAddresses,
} from '@/lib/background-host-status';
import { okProductName } from '@/lib/channel-cli-copy';

function SafetyNotice({
  status,
  announce,
}: {
  status: 'unverified' | 'shutdown-unconfirmed';
  announce: Announce;
}) {
  const { t } = useLingui();
  const logPath = useBackgroundHostAddresses(status)?.logPath;
  const message = backgroundHostSafetyMessage(logPath);
  const values = logPath
    ? { ...message.values, logPath: <bdi dir="ltr">{logPath}</bdi> }
    : message.values;
  const title =
    status === 'unverified'
      ? t`Couldn't verify folder sync and AI tools`
      : t`Couldn't restart folder sync and AI tools`;
  return (
    <>
      <AnnounceText text={`${title} ${backgroundHostSafetyNotice(null)}`} announce={announce} />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="wrap-anywhere">
        <p>
          <TranslatedNotice id={message.id} message={message.message} values={values} />
        </p>
      </AlertDescription>
    </>
  );
}

function CouldNotStartNotice({ announce }: { announce: Announce }) {
  const notice = backgroundHostCouldNotStartNotice();
  const [attempt, setAttempt] = useState<'idle' | 'starting' | 'failed'>('idle');
  const start = async () => {
    setAttempt('starting');
    try {
      await startBackgroundHost();
      setAttempt('idle');
    } catch (error) {
      console.warn('[background-host] Try again could not start it', error);
      setAttempt('failed');
    }
  };
  return (
    <Alert role="group" className="text-start">
      <AnnounceText text={notice} announce={announce} />
      <AlertTitle>{notice}</AlertTitle>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          variant="outline-mono"
          size="sm"
          disabled={attempt === 'starting'}
          focusableWhenDisabled
          onClick={start}
        >
          <Trans>Try again</Trans>
        </Button>
        <Button
          variant="ghost-mono"
          size="sm"
          onClick={() => {
            void showBackgroundHostLog().catch((error: unknown) => {
              console.warn('[background-host] Show log could not reveal the log', error);
            });
          }}
        >
          <Trans>Show log</Trans>
        </Button>
      </div>
      {attempt === 'failed' && (
        <p role="alert" className="mt-2 text-sm text-destructive">
          <Trans>OpenKnowledge couldn't start. Try again, or check the log.</Trans>
        </p>
      )}
    </Alert>
  );
}

function NewerHostNotice({ announce }: { announce: Announce }) {
  const { t } = useLingui();
  const productName = okProductName();
  const notice = t`A newer version of ${productName} is running. Update this app to use it.`;
  return (
    <>
      <AnnounceText text={notice} announce={announce} />
      <AlertTitle>{notice}</AlertTitle>
    </>
  );
}

export function HostState({
  status,
  announce,
}: {
  status: Exclude<BackgroundHostStatus, 'running'>;
  announce: Announce;
}) {
  const { t } = useLingui();
  if (status === 'connecting') {
    const starting = t`Starting`;
    return (
      <p className="text-sm text-muted-foreground">
        <AnnounceText text={starting} announce={announce} />
        {starting}
      </p>
    );
  }
  return (
    <>
      <PageSaysBackgroundProcessNeedsYou />
      {status === 'could-not-start' ? (
        <CouldNotStartNotice announce={announce} />
      ) : (
        <Alert role="group" className="text-start">
          {status === 'newer-host' ? (
            <NewerHostNotice announce={announce} />
          ) : (
            <SafetyNotice status={status} announce={announce} />
          )}
        </Alert>
      )}
    </>
  );
}
