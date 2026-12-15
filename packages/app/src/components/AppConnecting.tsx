import { Trans, useLingui } from '@lingui/react/macro';
import { CloudOffIcon } from 'lucide-react';
import { ConnectingBanner, cloudGaveUpCopy } from '@/components/ConnectingBanner';
import { Button } from '@/components/ui/base-button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/base-empty';
import { ElectronDragStrip } from '@/components/ui/electron-drag-strip';
import { useDocumentContext } from '@/editor/DocumentContext';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';

function CloudGaveUp() {
  const { t } = useLingui();
  const { collabLastError, retryCollab } = useDocumentContext();
  return (
    <Empty role="alert" className="h-dvh p-8">
      <ElectronDragStrip testId="cloud-gave-up-drag-strip" />
      <EmptyHeader>
        <EmptyMedia
          variant="icon"
          className="size-11 rounded-xl text-muted-foreground [&_svg:not([class*='size-'])]:size-5.5"
        >
          <CloudOffIcon aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle
          render={<h1>{t`Couldn't open this brain`}</h1>}
          className="font-semibold text-lg"
        />
        <EmptyDescription>{cloudGaveUpCopy(collabLastError)}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row flex-wrap justify-center gap-2">
        <Button onClick={retryCollab}>
          <Trans>Try again</Trans>
        </Button>
        <Button
          variant="ghost-mono"
          onClick={() => emitLocalMenuAction('report-bug', { launcherBorne: false })}
        >
          <Trans>Report a problem</Trans>
        </Button>
      </EmptyContent>
    </Empty>
  );
}

export function AppConnecting() {
  const { collabTerminal } = useDocumentContext();
  if (collabTerminal && isCloudBrain()) return <CloudGaveUp />;
  return <ConnectingBanner />;
}
