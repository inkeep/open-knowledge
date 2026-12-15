import { Trans } from '@lingui/react/macro';
import { useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { HeaderBanner } from '@/components/HeaderBanner';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { pagesThatArrived, writingLanded } from '@/lib/writing-move-outcome';
import { DiscardSetupWriting } from './DiscardSetupWriting';
import { downloadWritingLeftOnDevice } from './pending-writing-download';
import { moveSetupWriting, type WritingAwaitingMove } from './setup-writing-move';

function contentAfterNotice(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-slot="shell-content"]');
}

export function SetupWritingNoticeBody({
  accountId,
  writing,
}: {
  accountId: string;
  writing: WritingAwaitingMove;
}) {
  const [moving, setMoving] = useState(false);
  const name = writing.name;
  const move = async () => {
    if (moving) return;
    setMoving(true);
    const outcome = await moveSetupWriting(accountId, writing, writing.carriedTo);
    setMoving(false);
    if (pagesThatArrived(outcome).length > 0) emitDocumentsChanged(['files']);
    if (writingLanded(outcome)) contentAfterNotice()?.focus({ preventScroll: true });
  };
  return (
    <HeaderBanner
      severity="warning"
      testId="setup-writing-notice"
      actions={
        <>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => downloadWritingLeftOnDevice(accountId, writing.brainId, name)}
          >
            <Trans>Download</Trans>
          </Button>
          <DiscardSetupWriting
            accountId={accountId}
            writing={writing}
            size="sm"
            variant="ghost"
            focusAfterDiscard={contentAfterNotice}
          />
          <Button
            size="sm"
            variant="outline"
            aria-disabled={moving || undefined}
            onClick={() => void move()}
          >
            {moving ? <Spinner aria-hidden="true" className="size-3" /> : null}
            <span>
              <Trans>Move it here</Trans>
            </span>
          </Button>
        </>
      }
    >
      <Trans>
        Your writing from the earlier {renderEntityName(name)} setup is still on this device.
      </Trans>
    </HeaderBanner>
  );
}
