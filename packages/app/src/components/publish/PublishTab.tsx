import type { ReceivedWarning } from '@inkeep/openknowledge-core/public-api';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { Trans, useLingui } from '@lingui/react/macro';
import { ExternalLink } from 'lucide-react';
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import type * as Y from 'yjs';
import { CopyButton } from '@/components/copy/CopyButton';
import { CopyFailureLine } from '@/components/copy/CopyFailureLine';
import { useCopyAction } from '@/components/copy/use-copy';
import { renderEntityName } from '@/components/entity-name';
import { Button, buttonVariants } from '@/components/ui/base-button';
import {
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { TextLinkButton } from '@/components/ui/text-link';
import { useMentionName } from '@/hooks/use-mention-name';
import { pageTitleOf } from '@/lib/listed-entry';
import type { PageSummary } from '@/lib/publish/page-summary';
import type { SitePage } from '@/lib/publish/site-api';
import { timeAgo } from '@/lib/time-display';
import { cn } from '@/lib/utils';
import { type PublishDocument, usePublishCopy } from './PublishSite';
import type { BuildWarnings, PublishAttempt } from './publish-attempt-state';
import type { PublishAccess } from './publish-site-state';
import { StatusDot } from './publish-status';
import { type LiveEdits, publishTabActionsOf } from './publish-tab-state';

export type PublishTabFocus = 'unpublish' | 'primary' | null;

const PREVIEW_LINE_WIDTHS = ['w-11/12', 'w-4/5', 'w-5/6', 'w-3/5'] as const;

function useLiveEdits(source: Y.Text | null, liveSourceHash: string | null): LiveEdits {
  const [measured, setMeasured] = useState<{
    readonly source: Y.Text;
    readonly sourceHash: string;
  } | null>(null);

  useEffect(() => {
    if (source === null || liveSourceHash === null) return;
    let latest = 0;
    let shown = true;
    const measure = () => {
      latest += 1;
      const turn = latest;
      void sha256Hex(new TextEncoder().encode(source.toString())).then((sourceHash) => {
        if (shown && turn === latest) setMeasured({ source, sourceHash });
      });
    };
    measure();
    source.observe(measure);
    return () => {
      shown = false;
      source.unobserve(measure);
    };
  }, [source, liveSourceHash]);

  if (source === null || liveSourceHash === null) return 'unknown';
  if (measured === null || measured.source !== source) return 'pending';
  return measured.sourceHash === liveSourceHash ? 'current' : 'edited';
}

function PageAddress({ url }: { url: string }) {
  const { t } = useLingui();
  const addressId = useId();
  const copy = useCopyAction(url, { valueId: addressId });
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <Input
          id={addressId}
          readOnly
          value={url}
          aria-label={t`Page address`}
          data-testid="publish-page-address"
          className="h-8 min-w-0 flex-1 font-mono text-xs"
          onFocus={(event) => {
            const input = event.currentTarget;
            input.select();
            input.scrollLeft = 0;
          }}
        />
        <CopyButton action={copy} label={t`Copy link`} size="icon-sm" />
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={t`Open page`}
          data-testid="publish-open-page"
          className={cn(buttonVariants({ variant: 'ghost', size: 'icon-sm' }))}
        >
          <ExternalLink aria-hidden="true" className="size-4" />
        </a>
      </div>
      <CopyFailureLine action={copy} />
    </div>
  );
}

function LiveStatus({
  page,
  failed,
  now,
  edited,
}: {
  page: Pick<SitePage, 'publishedAt'>;
  failed: boolean;
  now: number;
  edited: boolean;
}) {
  const { t, i18n } = useLingui();
  const published = page.publishedAt === null ? null : timeAgo(page.publishedAt, i18n.locale, now);
  return (
    <div className="flex flex-col gap-0.5">
      <p role="status" className="flex items-center gap-2 text-sm" data-testid="publish-status">
        <StatusDot state={failed ? 'failed' : 'live'} />
        <span>{published === null ? t`Live` : t`Live · Published ${published}`}</span>
      </p>
      {edited ? (
        <p className="ps-4 text-muted-foreground text-xs" data-testid="publish-edited">
          <Trans>Edited since the last publish.</Trans>
        </p>
      ) : null}
    </div>
  );
}

export function PublishWarnings({ warnings }: { warnings: BuildWarnings }) {
  const { t, i18n } = useLingui();
  function warningLine(warning: ReceivedWarning): string {
    switch (warning.code) {
      case 'site_link_unavailable':
        return t`Some links are shown as plain text on the published page. Review the page before sharing.`;
      case 'site_html_hidden':
        return t`HTML tags are left out of the published page, and a whole HTML block shows a short note instead.`;
      case 'site_component_unsupported':
        return t`Some components show only their text on the published page.`;
      case 'site_comment_hidden':
        return t`Comments are not published.`;
      case 'site_callout_color_dropped':
        return t`Callouts with a custom color show their type's color on the published page.`;
      case 'site_asset_download_refused':
        return i18n.locale === 'en'
          ? warning.detail
          : t`A file is not published, because a browser cannot show its type.`;
      default:
        return warning.detail;
    }
  }
  if (warnings === 'unread' || warnings.length === 0) return null;
  const english = new Set(
    warnings.flatMap((warning) => {
      const line = warningLine(warning);
      return i18n.locale !== 'en' && line === warning.detail ? [line] : [];
    }),
  );
  const lines = new Set(warnings.map(warningLine));
  return (
    <div className="space-y-1">
      <h3 className="font-medium text-sm">
        <Trans>Changes in the published page</Trans>
      </h3>
      <ul className="list-disc ps-5 text-muted-foreground text-sm" data-testid="publish-warnings">
        {[...lines].slice(0, 20).map((line) => (
          <li key={line} lang={english.has(line) ? 'en' : undefined}>
            {line}
          </li>
        ))}
      </ul>
    </div>
  );
}

function AttemptMessage({ attempt }: { attempt: PublishAttempt }) {
  const copy = usePublishCopy();
  if (attempt.kind === 'failed')
    return (
      <p
        role="alert"
        className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive text-sm"
        data-testid="publish-failure"
      >
        {copy.messageForFailure(attempt.failure)}
      </p>
    );
  if (attempt.kind === 'unconfirmed')
    return (
      <p
        className="rounded-md border px-3 py-2 text-muted-foreground text-sm"
        data-testid="publish-unconfirmed"
      >
        {copy.unconfirmed}
      </p>
    );
  return null;
}

function PagePreview({ publish }: { publish: PublishDocument }) {
  const { t } = useLingui();
  const nameOf = useMentionName(true, { showLoading: false });
  const fallbackTitle =
    publish.documentPath === null ? t`Untitled` : pageTitleOf(publish.documentPath);
  const [summary, setSummary] = useState<PageSummary | null>(null);
  const summarize = useEffectEvent(() => publish.summarize(nameOf));
  const fallbackSummary = useEffectEvent(
    (): PageSummary => ({ title: fallbackTitle, description: '' }),
  );

  useEffect(() => {
    let shown = true;
    summarize().then(
      (next) => {
        if (shown) setSummary(next);
      },
      (error: unknown) => {
        console.warn(
          '[publish] the page preview could not be drawn',
          error instanceof Error ? `${error.name}: ${error.message}` : typeof error,
        );
        if (shown) setSummary(fallbackSummary());
      },
    );
    return () => {
      shown = false;
    };
  }, []);

  return (
    <div
      aria-hidden="true"
      data-testid="publish-preview"
      className="h-54 shrink-0 overflow-hidden rounded-lg border bg-background [mask-image:linear-gradient(black_45%,transparent)]"
    >
      <div className="flex h-5.5 items-center gap-1.25 border-b bg-muted px-2.5">
        <span className="size-1.75 rounded-full bg-muted-foreground/30" />
        <span className="size-1.75 rounded-full bg-muted-foreground/30" />
        <span className="size-1.75 rounded-full bg-muted-foreground/30" />
      </div>
      <div className="flex h-7.5 items-center border-b px-3.5 text-muted-foreground text-xs">
        <span className="truncate">{summary?.title}</span>
      </div>
      <div className="flex flex-col gap-1.5 px-10 pt-4.5">
        {summary === null ? (
          <Skeleton className="mb-0.5 h-6 w-48" />
        ) : (
          <p className="mb-0.5 font-bold text-foreground text-xl tracking-tight">{summary.title}</p>
        )}
        {summary !== null && summary.description !== '' ? (
          <p className="text-foreground/80 text-xs/relaxed">{summary.description}</p>
        ) : (
          PREVIEW_LINE_WIDTHS.map((width) => (
            <span key={width} className={`h-2 rounded-sm bg-muted ${width}`} />
          ))
        )}
      </div>
    </div>
  );
}

function SiteAccessBody({
  access,
  onRetry,
}: {
  access: Extract<PublishAccess, { kind: 'loading' | 'unreadable' }>;
  onRetry: () => void;
}) {
  const { t } = useLingui();
  const copy = usePublishCopy();
  const [retried, setRetried] = useState(false);
  if (access.kind === 'loading')
    return (
      <div className="flex flex-col gap-2 py-1" role="status" aria-busy="true">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-8 w-full" />
      </div>
    );
  const message = copy.messageForRead(access.reason);
  return (
    <p className="text-muted-foreground text-sm" data-testid="publish-read-failure">
      {message}{' '}
      <TextLinkButton
        className="inline-flex items-center gap-1"
        aria-disabled={access.retrying || undefined}
        onClick={() => {
          if (access.retrying) return;
          setRetried(true);
          onRetry();
        }}
      >
        {access.retrying ? <Spinner aria-hidden="true" className="size-3" /> : null}
        <span>
          <Trans>Try again</Trans>
        </span>
      </TextLinkButton>
      <span role="status" className="sr-only">
        {access.retrying ? t`Loading` : retried ? message : ''}
      </span>
    </p>
  );
}

export function PublishTab({
  publish,
  initialFocus,
  onUnpublish,
}: {
  publish: PublishDocument;
  initialFocus: PublishTabFocus;
  onUnpublish: () => void;
}) {
  const { t } = useLingui();
  const copy = usePublishCopy();
  const nameOf = useMentionName(true, { showLoading: false });
  const [openedAt] = useState(() => Date.now());
  const primaryRef = useRef<HTMLButtonElement>(null);
  const unpublishRef = useRef<HTMLButtonElement>(null);
  const { page, isLive, attempt, access } = publish;
  const forbidden = access.kind === 'refused';
  const permissionDescriptionId = useId();
  const unpublishDescriptionId = useId();
  const liveView = isLive && page !== null;
  const edits = useLiveEdits(publish.source, isLive && page !== null ? page.liveSourceHash : null);
  const { primary, unpublish } = publishTabActionsOf({ attempt, liveView, edits });
  const primaryForbidden = forbidden && primary.kind !== 'reload';
  const showsPrimary = primary.kind !== 'none';
  const failed = attempt.kind === 'failed';
  const live = attempt.kind === 'live' ? attempt : null;
  const measuring = edits === 'pending';
  const showedPrimary = useRef(showsPrimary);
  const shownAccess = useRef(access.kind);
  const placedInitialFocus = useRef(false);

  useLayoutEffect(() => {
    if (initialFocus === null || placedInitialFocus.current) return;
    const unpublishTarget = initialFocus === 'unpublish' ? unpublishRef.current : null;
    if (unpublishTarget === null && measuring) return;
    placedInitialFocus.current = true;
    (unpublishTarget ?? primaryRef.current)?.focus();
  }, [initialFocus, measuring]);

  useLayoutEffect(() => {
    const hidden = showedPrimary.current && !showsPrimary;
    showedPrimary.current = showsPrimary;
    if (hidden && document.activeElement === document.body) unpublishRef.current?.focus();
  }, [showsPrimary]);

  useLayoutEffect(() => {
    const replaced =
      shownAccess.current === 'unreadable' &&
      (access.kind === 'ready' || access.kind === 'refused');
    shownAccess.current = access.kind;
    if (replaced && document.activeElement === document.body)
      (primaryRef.current ?? unpublishRef.current)?.focus();
  }, [access.kind]);

  if (access.kind === 'loading' || access.kind === 'unreadable')
    return (
      <DialogBody className="flex flex-col gap-3 pt-1" data-testid="publish-tab">
        <SiteAccessBody access={access} onRetry={publish.reread} />
      </DialogBody>
    );

  return (
    <>
      <DialogBody
        className="flex flex-col gap-3 pt-1"
        data-testid="publish-tab"
        data-attempt={attempt.kind}
        data-edits={liveView ? edits : undefined}
      >
        {liveView ? (
          <>
            <LiveStatus
              page={page}
              failed={failed}
              now={Math.max(openedAt, live?.at ?? 0)}
              edited={edits === 'edited'}
            />
            <PageAddress url={page.url} />
            <AttemptMessage attempt={attempt} />
            {live === null ? null : <PublishWarnings warnings={live.warnings} />}
          </>
        ) : (
          <>
            <div className="flex flex-col gap-0.5">
              <p className="font-medium text-sm">
                <Trans>Publish to web</Trans>
              </p>
              <p className="text-1sm text-muted-foreground">
                <Trans>Anyone with the link can view this page.</Trans>
              </p>
            </div>
            <PagePreview publish={publish} />
            <p role="status" className="sr-only" data-testid="publish-progress-status">
              {primary.kind === 'publishing' ? t`Publishing.` : ''}
            </p>
            <AttemptMessage attempt={attempt} />
          </>
        )}
      </DialogBody>
      <DialogFooter>
        {forbidden ? (
          <>
            <span id={permissionDescriptionId} className="sr-only">
              {copy.ownersOnly}
            </span>
            <span id={unpublishDescriptionId} className="sr-only">
              {copy.ownersOnlyUnpublish}
            </span>
          </>
        ) : null}
        {unpublish === 'none' ? null : (
          <Tooltip disabled={!forbidden}>
            <TooltipTrigger
              render={
                <Button
                  ref={unpublishRef}
                  type="button"
                  variant="destructive"
                  disabled={forbidden || unpublish === 'blocked'}
                  focusableWhenDisabled
                  aria-describedby={forbidden ? unpublishDescriptionId : undefined}
                  onClick={onUnpublish}
                  className="data-disabled:pointer-events-auto data-disabled:hover:bg-destructive/10! data-disabled:active:translate-y-0! dark:data-disabled:hover:bg-destructive/20! sm:me-auto"
                  data-testid="publish-unpublish"
                />
              }
            >
              <Trans>Unpublish</Trans>
            </TooltipTrigger>
            <TooltipContent>{copy.ownersOnlyUnpublish}</TooltipContent>
          </Tooltip>
        )}
        {primary.kind === 'none' ? null : (
          <Tooltip disabled={!primaryForbidden}>
            <TooltipTrigger
              render={
                <Button
                  ref={primaryRef}
                  type="button"
                  disabled={primaryForbidden || primary.kind === 'publishing'}
                  focusableWhenDisabled
                  aria-describedby={primaryForbidden ? permissionDescriptionId : undefined}
                  onClick={() => {
                    if (primary.kind === 'reload') window.location.reload();
                    else if (primary.kind !== 'publishing') publish.publish(primary.mode, nameOf);
                  }}
                  className="data-disabled:pointer-events-auto data-disabled:hover:bg-primary! data-disabled:active:translate-y-0!"
                  data-testid={primary.mode === 'changes' ? 'publish-changes' : 'publish-confirm'}
                />
              }
            >
              {primary.kind === 'publishing' ? (
                <>
                  <Spinner aria-hidden="true" className="size-4" />{' '}
                  <span>
                    <Trans>Publishing</Trans>
                  </span>
                </>
              ) : primary.kind === 'reload' ? (
                <span>
                  <Trans>Reload</Trans>
                </span>
              ) : primary.kind === 'retry' ? (
                <span>
                  <Trans>Try again</Trans>
                </span>
              ) : primary.mode === 'changes' ? (
                <span>
                  <Trans>Publish changes</Trans>
                </span>
              ) : (
                <span>
                  <Trans>Publish page</Trans>
                </span>
              )}
            </TooltipTrigger>
            <TooltipContent>{copy.ownersOnly}</TooltipContent>
          </Tooltip>
        )}
      </DialogFooter>
    </>
  );
}

export function UnpublishConfirm({
  publish,
  docTitle: name,
  onDone,
}: {
  publish: PublishDocument;
  docTitle: string;
  onDone: (unpublished: boolean) => void;
}) {
  const docTitle = renderEntityName(name);
  const { t } = useLingui();
  const [submitting, setSubmitting] = useState(false);
  const keepRef = useRef<HTMLButtonElement>(null);
  const descriptionId = useId();
  useEffect(() => {
    keepRef.current?.focus();
  }, []);
  useLayoutEffect(() => {
    if (!submitting && publish.access.kind !== 'ready') onDone(false);
  }, [submitting, publish.access.kind, onDone]);
  const confirm = async () => {
    if (submitting) return;
    setSubmitting(true);
    const outcome = await publish.unpublish().finally(() => setSubmitting(false));
    if (outcome !== 'not-done') onDone(outcome === 'unpublished');
  };
  return (
    <>
      <DialogHeader className="pe-8">
        <DialogTitle className="truncate">
          <Trans>Unpublish {docTitle}?</Trans>
        </DialogTitle>
      </DialogHeader>
      <DialogBody>
        <DialogDescription id={descriptionId} data-testid="unpublish-description">
          <Trans>
            Visitors will see a not-found page within a few minutes. The address stays reserved for
            this page.
          </Trans>
        </DialogDescription>
        <p role="status" className="sr-only" data-testid="unpublish-progress-status">
          {submitting ? t`Unpublishing` : ''}
        </p>
      </DialogBody>
      <DialogFooter>
        <Button
          ref={keepRef}
          type="button"
          variant="outline"
          aria-describedby={descriptionId}
          aria-disabled={submitting || undefined}
          className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
          onClick={() => {
            if (!submitting) onDone(false);
          }}
        >
          <Trans>Keep published</Trans>
        </Button>
        <Button
          type="button"
          variant="destructive"
          onClick={() => void confirm()}
          aria-disabled={submitting || undefined}
          className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
          data-testid="unpublish-confirm"
        >
          {submitting ? (
            <>
              <Spinner aria-hidden="true" className="size-4" />{' '}
              <span>
                <Trans>Unpublishing</Trans>
              </span>
            </>
          ) : (
            <span>
              <Trans>Unpublish</Trans>
            </span>
          )}
        </Button>
      </DialogFooter>
    </>
  );
}
