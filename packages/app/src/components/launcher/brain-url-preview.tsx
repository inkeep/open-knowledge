import { Trans } from '@lingui/react/macro';
import { useEffect, useEffectEvent, useState } from 'react';
import { FieldDescription } from '@/components/ui/base-field';
import { Spinner } from '@/components/ui/spinner';
import { TextLinkButton } from '@/components/ui/text-link';
import { cn } from '@/lib/utils';
import type { AliasPreviewResult } from './web-launcher-data';

const ALIAS_PREVIEW_DELAY_MS = 250;

export const URL_LINE_HEIGHT = 'min-h-5';

export type AliasLookup = (
  input: { readonly workspaceId: string; readonly name: string },
  signal: AbortSignal,
) => Promise<AliasPreviewResult>;

type AliasPreview =
  | { readonly status: 'idle' }
  | { readonly status: 'checking'; readonly key: string }
  | { readonly status: 'ready'; readonly key: string; readonly alias: string }
  | { readonly status: 'failed' | 'forbidden' | 'unavailable'; readonly key: string };

export type CurrentAliasPreview =
  | { readonly status: 'idle' | 'checking' | 'failed' | 'forbidden' | 'unavailable' }
  | { readonly status: 'ready' | 'resumed'; readonly alias: string };

export function useBrainAliasPreview(
  lookup: AliasLookup,
  workspaceId: string | null,
  name: string,
  resumedAlias: string | null,
  onSignedOut: () => void,
  onRefused: () => void,
): {
  readonly preview: CurrentAliasPreview;
  readonly check: string;
  readonly refresh: () => void;
} {
  const [preview, setPreview] = useState<AliasPreview>({ status: 'idle' });
  const [round, setRound] = useState(0);
  const look = useEffectEvent(lookup);
  const signedOut = useEffectEvent(onSignedOut);
  const refused = useEffectEvent(onRefused);
  const key =
    workspaceId === null || name === '' || resumedAlias !== null
      ? ''
      : `${workspaceId}\u0000${name}\u0000${round}`;
  useEffect(() => {
    if (workspaceId === null || key === '') {
      setPreview({ status: 'idle' });
      return;
    }
    setPreview({ status: 'checking', key });
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void look({ workspaceId, name }, controller.signal).then((result) => {
        if (controller.signal.aborted) return;
        if (result.ok) setPreview({ status: 'ready', key, alias: result.alias });
        else if (result.reason === 'signed-out') {
          setPreview({ status: 'failed', key });
          signedOut();
        } else {
          setPreview({ status: result.reason, key });
          if (result.reason === 'forbidden' || result.reason === 'unavailable') refused();
        }
      });
    }, ALIAS_PREVIEW_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [workspaceId, name, key]);
  const current: CurrentAliasPreview =
    resumedAlias !== null
      ? { status: 'resumed', alias: resumedAlias }
      : key === ''
        ? { status: 'idle' }
        : preview.status === 'idle' || preview.key !== key
          ? { status: 'checking' }
          : preview;
  return { preview: current, check: key, refresh: () => setRound((value) => value + 1) };
}

export function BrainUrlAnnouncement({
  text,
  testId,
}: {
  readonly text: string | null;
  readonly testId: string;
}) {
  return (
    <p aria-live="polite" className="sr-only" data-testid={testId}>
      {text}
    </p>
  );
}

export function BrainUrlPreview({
  id,
  status,
  prefix,
  alias,
  retry,
  testId,
}: {
  readonly id: string;
  readonly status: CurrentAliasPreview['status'];
  readonly prefix: string;
  readonly alias: string | null;
  readonly retry: () => void;
  readonly testId: string;
}) {
  const url = (
    <span dir="rtl" className="min-w-0 truncate">
      <bdi dir="ltr">
        {prefix}
        {alias === null ? null : <span className="text-foreground">{alias}</span>}
      </bdi>
    </span>
  );
  return (
    <FieldDescription
      id={id}
      render={<div />}
      className={cn(URL_LINE_HEIGHT, 'flex items-center')}
      data-testid={testId}
    >
      {status === 'unavailable' ? (
        <span className="text-destructive">
          <Trans>This workspace is no longer available.</Trans>
        </span>
      ) : status === 'forbidden' ? (
        <span className="text-destructive">
          <Trans>You don't have permission to create brains in this workspace.</Trans>
        </span>
      ) : status === 'failed' ? (
        <span className="text-destructive">
          <Trans>Couldn't check the URL.</Trans>{' '}
          <TextLinkButton onClick={retry}>
            <Trans>Try again</Trans>
          </TextLinkButton>
        </span>
      ) : (
        <span
          className="flex min-w-0 items-center gap-1"
          title={alias === null ? undefined : prefix + alias}
        >
          <Trans>
            URL:{' '}
            <bdi dir="ltr" translate="no" className="flex min-w-0">
              {url}
            </bdi>
          </Trans>
          {status === 'checking' ? (
            <>
              <Spinner aria-hidden="true" className="size-3 shrink-0" />
              <span className="sr-only">
                <Trans>Checking the URL</Trans>
              </span>
            </>
          ) : null}
        </span>
      )}
    </FieldDescription>
  );
}
