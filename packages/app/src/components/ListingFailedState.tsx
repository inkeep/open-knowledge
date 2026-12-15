import { Trans } from '@lingui/react/macro';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from '@/components/ui/base-empty';
import { type Announce, AnnounceText } from './LiveAnnouncement';
import type { ListingRefreshOutcome } from './PageListContext';

interface ListingFailedStateProps {
  message: string;
  onRetry: () => Promise<ListingRefreshOutcome>;
  canClaimFocus: boolean;
  onLeave: (heldFocus: boolean) => void;
  announce: Announce;
}

export function ListingFailedState({
  message,
  onRetry,
  canClaimFocus,
  onLeave,
  announce,
}: ListingFailedStateProps) {
  const stateRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const [retrying, setRetrying] = useState(false);
  const [failedRetries, setFailedRetries] = useState(0);

  useEffect(() => {
    if (canClaimFocus) retryRef.current?.focus();
  }, [canClaimFocus]);

  useLayoutEffect(() => {
    const state = stateRef.current;
    return () => onLeave(state?.contains(document.activeElement) ?? false);
  }, [onLeave]);

  function retry() {
    if (retrying) return;
    setRetrying(true);
    void onRetry().then((outcome) => {
      setRetrying(false);
      if (outcome === 'failed') setFailedRetries((count) => count + 1);
    });
  }

  return (
    <Empty
      ref={stateRef}
      role="region"
      aria-labelledby={titleId}
      data-slot="listing-failed-state"
      className="h-full gap-8 p-8"
    >
      <AnnounceText key={failedRetries} text={message} announce={announce} />
      <EmptyHeader className="max-w-md gap-1">
        <EmptyTitle
          render={
            <h2 id={titleId}>
              <Trans>Couldn't open document</Trans>
            </h2>
          }
          className="text-2xl font-normal"
        />
        <EmptyDescription>{message}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          ref={retryRef}
          variant="default"
          className="aria-disabled:opacity-50"
          aria-disabled={retrying || undefined}
          onClick={retry}
        >
          {retrying ? <Trans>Retrying</Trans> : <Trans>Try again</Trans>}
        </Button>
      </EmptyContent>
    </Empty>
  );
}
