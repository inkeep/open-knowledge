import type { SITE_PAGE_STATUSES } from '@inkeep/openknowledge-core/public-api-values';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery } from '@tanstack/react-query';
import { GlobeIcon, MoreHorizontalIcon } from 'lucide-react';
import { type ReactNode, type RefObject, useRef, useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import { PersonAvatar } from '@/components/PersonAvatar';
import { StatusDot } from '@/components/publish/publish-status';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLinkItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { TableBody, TableCell, TableRow } from '@/components/ui/table';
import { copyLinkWithToast } from '@/lib/copy-text-with-toast';
import { BrainActionError, brainActionOptions, sitePageUnpublish } from '@/lib/data/brain-actions';
import { brainSettingsAccess } from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { brainReadOptions, brainSitePagesReadOptions } from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { namedMessage, type ProseMessage } from '@/lib/named-message';
import type { SitePage } from '@/lib/publish/site-api';
import { unpublishOutcomeOf } from '@/lib/publish/unpublish-outcome';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { compareTimes } from '@/lib/time';
import { absoluteTime, timeBefore } from '@/lib/time-display';
import { toast } from '@/lib/toast';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import {
  SettingsTable,
  SettingsTableActionsHead,
  SettingsTableHead,
  SettingsTableHeader,
} from '@/settings/kit/settings-table';
import type { SettingsSectionProblem } from './BrainGeneralSection';
import { BrainPublishedPagesPlaceholder } from './BrainSectionPlaceholders';

type ShownStatus = 'live' | 'publishing' | 'failed';

const SHOWN_STATUS: ReadonlyMap<string, ShownStatus | null> = new Map(
  Object.entries({
    published: 'live',
    publishing: 'publishing',
    failed: 'failed',
    unpublished: null,
    taken_down: null,
  } satisfies Record<(typeof SITE_PAGE_STATUSES)[number], ShownStatus | null>),
);
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

export interface BrainPublishedPagesSectionProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
}

interface ListedPage {
  readonly page: SitePage;
  readonly status: ShownStatus;
}

function listedPages(pages: readonly SitePage[]): ListedPage[] {
  return pages
    .flatMap((page) => {
      const known = SHOWN_STATUS.get(page.status);
      const status = known === undefined ? (page.liveSnapshotId === null ? null : 'live') : known;
      return status === null ? [] : [{ page, status }];
    })
    .toSorted((a, b) => compareTimes(b.page.publishedAt, a.page.publishedAt));
}

function lastPublishedLabel(publishedAt: string, locale: string, now: number): string {
  return timeBefore(publishedAt, locale, now, { within: RECENT_MS }) ?? '';
}

export function BrainPublishedPagesSection({
  host,
  scope,
  unavailable,
}: BrainPublishedPagesSectionProps) {
  const brain = useQuery(brainReadOptions(host, scope));
  const sitePages = useQuery(brainSitePagesReadOptions(host, scope));
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const [request, setRequest] = useState<UnpublishRequest | null>(null);
  const access = brainSettingsAccess(brain.data);
  if (brain.data === undefined && brain.isError)
    return unavailable({ retry: () => void brain.refetch() });
  if (sitePages.data === undefined && sitePages.isError)
    return unavailable({ retry: () => void sitePages.refetch() });
  if (brain.data === undefined || sitePages.data === undefined || access.status === 'pending')
    return <BrainPublishedPagesPlaceholder />;
  const pages = listedPages(sitePages.data.items);
  return (
    <SettingsSectionLayout entry="published.pages" searchUnit="whole" hideTitle>
      {pages.length === 0 ? (
        <SettingsEmpty
          icon={GlobeIcon}
          title={<Trans>No published pages yet</Trans>}
          description={
            access.allowsAction('brains.site.pages.unpublish') ? (
              <Trans>Pages you publish from the editor show up here.</Trans>
            ) : (
              <Trans>Pages published from this brain show up here.</Trans>
            )
          }
        />
      ) : (
        <PublishedPagesTable
          scope={scope}
          pages={pages}
          now={sitePages.dataUpdatedAt}
          canUnpublish={access.allowsAction('brains.site.pages.unpublish')}
          triggers={triggers}
          askUnpublish={(page) =>
            setRequest((current) => ({
              page,
              trigger: triggers.current.get(page.id),
              open: true,
              attempt: (current?.attempt ?? 0) + 1,
            }))
          }
        />
      )}
      {request === null ? null : (
        <UnpublishConfirmation
          key={request.attempt}
          host={host}
          scope={scope}
          request={request}
          close={() => setRequest((current) => current && { ...current, open: false })}
        />
      )}
    </SettingsSectionLayout>
  );
}

interface UnpublishRequest {
  readonly page: SitePage;
  readonly trigger: HTMLButtonElement | undefined;
  readonly open: boolean;
  readonly attempt: number;
}

function PublishedPagesTable({
  scope,
  pages,
  now,
  canUnpublish,
  triggers,
  askUnpublish,
}: {
  readonly scope: SettingsLayerScope<'project'>;
  readonly pages: readonly ListedPage[];
  readonly now: number;
  readonly canUnpublish: boolean;
  readonly triggers: RefObject<Map<string, HTMLButtonElement>>;
  readonly askUnpublish: (page: SitePage) => void;
}) {
  return (
    <SettingsTable caption={<Trans>Published pages</Trans>}>
      <SettingsTableHeader>
        <SettingsTableHead className="w-full min-w-40">
          <Trans>Name</Trans>
        </SettingsTableHead>
        <SettingsTableHead>
          <Trans>Last published</Trans>
        </SettingsTableHead>
        <SettingsTableHead>
          <Trans>Status</Trans>
        </SettingsTableHead>
        <SettingsTableHead>
          <Trans>Published by</Trans>
        </SettingsTableHead>
        <SettingsTableActionsHead>
          <Trans>More actions</Trans>
        </SettingsTableActionsHead>
      </SettingsTableHeader>
      <TableBody>
        {pages.map(({ page, status }) => (
          <PublishedPageRow
            key={page.id}
            page={page}
            status={status}
            now={now}
            accountId={scope.accountId}
            canUnpublish={canUnpublish}
            triggerRef={(element) => {
              if (element === null) triggers.current.delete(page.id);
              else triggers.current.set(page.id, element);
            }}
            onUnpublish={() => askUnpublish(page)}
          />
        ))}
      </TableBody>
    </SettingsTable>
  );
}

function useUnpublishFailure(title: string) {
  const { t } = useLingui();
  return (error: unknown): ProseMessage | null => {
    if (!(error instanceof BrainActionError))
      return namedMessage(msg({ message: "Couldn't unpublish {title}. Try again." }), { title });
    switch (error.failure.kind) {
      case 'superseded':
      case 'hidden':
        return null;
      case 'refused':
        return t`You can't unpublish this page.`;
      case 'unanswered':
      case 'unconfirmed':
        return t`It isn't clear whether the page was unpublished. Reload the page to check.`;
      case 'misaddressed':
      case 'busy':
      case 'outdated':
      case 'declined':
      case 'failed':
        return namedMessage(msg({ message: "Couldn't unpublish {title}. Try again." }), { title });
    }
  };
}

function UnpublishConfirmation({
  host,
  scope,
  request,
  close,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly request: UnpublishRequest;
  readonly close: () => void;
}) {
  const { t } = useLingui();
  const title = request.page.title;
  const failureMessage = useUnpublishFailure(title);
  const triggerLeaving = useRef(false);
  const unpublish = useMutation<SitePage | undefined, Error, string>({
    ...brainActionOptions(host, sitePageUnpublish, scope),
    onSuccess: (answer) => {
      const outcome = unpublishOutcomeOf(answer);
      triggerLeaving.current = outcome === 'unpublished';
      if (triggerLeaving.current)
        toast.show({
          title: renderLocalizedMessage(msg({ message: '{title} unpublished' }), {
            title: renderEntityName(title),
          }),
          tone: 'success',
        });
      else if (outcome === 'still-live')
        toast.show({
          title: t`The page was published again in the meantime, so it stays live.`,
          tone: 'warning',
        });
      else
        toast.show({
          title: t`It isn't clear whether the page was unpublished. Reload the page to check.`,
          tone: 'warning',
        });
      close();
    },
    onError: (error) => {
      if (!(error instanceof BrainActionError) || error.failure.kind !== 'hidden') return;
      toast.show({ title: t`This brain is no longer available.`, tone: 'info' });
      close();
    },
  });
  return (
    <ConfirmationDialog
      open={request.open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={renderLocalizedMessage(msg({ message: 'Unpublish {title}?' }), {
        title: renderEntityName(title),
      })}
      description={t`Visitors will see a not-found page within a few minutes. The address stays reserved for this page.`}
      action={t`Unpublish`}
      pendingAction={t`Unpublishing`}
      destructive
      pending={unpublish.isPending}
      failure={unpublish.isError ? failureMessage(unpublish.error) : null}
      onConfirm={() => unpublish.mutate(request.page.id)}
      finalFocus={() => triggerOrArrivalHeading(triggerLeaving.current ? null : request.trigger)}
    />
  );
}

function PublishedPageRow({
  page,
  status,
  now,
  accountId,
  canUnpublish,
  triggerRef,
  onUnpublish,
}: {
  readonly page: SitePage;
  readonly status: ShownStatus;
  readonly now: number;
  readonly accountId: string;
  readonly canUnpublish: boolean;
  readonly triggerRef: (element: HTMLButtonElement | null) => void;
  readonly onUnpublish: () => void;
}) {
  const { t, i18n } = useLingui();
  const label = page.title;
  const live = page.liveSnapshotId !== null;
  const publishedAt = page.publishedAt;
  return (
    <TableRow noHover>
      <TableCell className="max-w-0 min-w-40">
        <span className="block truncate font-medium">{page.title}</span>
        {page.documentPath === null ? null : (
          <span
            className="block truncate text-muted-foreground text-xs"
            title={page.documentPath}
            data-testid="published-page-location"
          >
            {page.documentPath}
          </span>
        )}
      </TableCell>
      <TableCell>
        {publishedAt === null ? null : (
          <time
            className="text-muted-foreground"
            dateTime={page.publishedAt ?? undefined}
            title={absoluteTime(publishedAt, i18n.locale, 'longDateTime', now) ?? undefined}
          >
            {lastPublishedLabel(publishedAt, i18n.locale, now)}
          </time>
        )}
      </TableCell>
      <TableCell>
        <PageStatus status={status} />
      </TableCell>
      <TableCell>
        {page.publishedBy === null ? null : (
          <span className="inline-flex min-w-0 items-center gap-2">
            <PersonAvatar
              seed={page.publishedBy.userId}
              name={page.publishedBy.name}
              image={page.publishedBy.image}
              className="size-6"
            />
            <span className="truncate">
              {page.publishedBy.userId === accountId ? t`You` : page.publishedBy.name}
            </span>
          </span>
        )}
      </TableCell>
      <TableCell
        // oxlint-disable-next-line shadcn/no-restyle -- The actions column holds an icon button, so its cell is compact to keep the row height. TableCell has no compact variant yet.
        className="py-1.5 pe-2 text-end"
      >
        {live ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  ref={triggerRef}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t`Actions for ${label}`}
                />
              }
            >
              <MoreHorizontalIcon aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuItem onClick={() => copyLinkWithToast(page.url)}>
                <Trans>Copy link</Trans>
              </DropdownMenuItem>
              <DropdownMenuLinkItem href={page.url} target="_blank" rel="noopener noreferrer">
                <Trans>Open page</Trans>
              </DropdownMenuLinkItem>
              {canUnpublish ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onClick={onUnpublish}>
                    <Trans>Unpublish</Trans>
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

function PageStatus({ status }: { readonly status: ShownStatus }) {
  const { t } = useLingui();
  const labels: Record<ShownStatus, string> = {
    live: t`Live`,
    publishing: t`Publishing`,
    failed: t`Publish failed`,
  };
  return (
    <span className="inline-flex items-center gap-2" data-status={status}>
      <StatusDot state={status} />
      {labels[status]}
    </span>
  );
}
