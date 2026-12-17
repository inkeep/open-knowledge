import {
  type ListedBrain,
  type MeasureRecord,
  PLAN_STORAGE_MEASURE_IDS,
  type PlanStorageMeasureId,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { HardDriveIcon } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { PersonAvatar } from '@/components/PersonAvatar';
import { Button } from '@/components/ui/base-button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { TextLink } from '@/components/ui/text-link';
import { formatLocalizedDecimalByteSize } from '@/lib/byte-size';
import { billingOffered } from '@/lib/cloud-brain-catalog';
import { CLOUD_LINKS } from '@/lib/cloud-links';
import type { PlanOffers } from '@/lib/plan-offers';
import { workspaceStorageReading, workspaceUsageAnswer } from '@/lib/workspace-storage-notice';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsRowLabel,
  SettingsRowTruncatedText,
} from '@/settings/kit/settings-action-row';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import { SettingsLinkRow, SettingsList } from '@/settings/kit/settings-list-row';
import { SettingsMeterRowSkeleton } from '@/settings/kit/settings-meter-row';
import { SettingsNavButton } from '@/settings/kit/settings-nav-button';
import {
  SettingsSectionLayout,
  SettingsSectionStack,
} from '@/settings/kit/settings-section-layout';
import { SettingsStorageMeterRow } from '@/settings/kit/settings-storage-meter-row';
import { SettingsSearchLoading } from '@/settings/search/settings-search';
import { isSubscribed } from '@/settings/sections/billing-view';
import { isPlainActivation, switchToBrain } from './brain-switch';
import { ShellLoadError } from './ShellLoadError';
import { SETTINGS_GENERAL_SECTION, WORKSPACE_BILLING_SECTION } from './settings-sections';
import { shellQueries } from './shell-data';
import type { ShellWorkspace } from './shell-lists';
import { type StorageRemedy, storageRemedy } from './storage-remedy';

type WorkspaceRead = Exclude<PublicApiOutputs['workspaces']['get'], { kind: 'unknown' }>;

const PENDING_ROWS = ['first', 'second', 'third'] as const;

type StorageSort = 'total' | PlanStorageMeasureId;

const STORAGE_SORTS: readonly StorageSort[] = ['total', ...PLAN_STORAGE_MEASURE_IDS];

function usedBytes(row: ListedBrain, measure: PlanStorageMeasureId): number {
  return row.usage?.[measure].used ?? 0;
}

function bytes(value: number): string {
  return formatLocalizedDecimalByteSize(value);
}

function BrainRowsPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SettingsActionGroup>
          {PENDING_ROWS.map((row) => (
            <SettingsActionRowSkeleton key={row} />
          ))}
        </SettingsActionGroup>
      </div>
    </SettingsSearchLoading>
  );
}

export function StoragePlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-4">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <Skeleton className="h-5 w-32" />
        <SettingsActionGroup>
          <SettingsMeterRowSkeleton />
          <SettingsMeterRowSkeleton />
        </SettingsActionGroup>
      </div>
    </SettingsSearchLoading>
  );
}

function raiseLimitsSentence(
  workspace: ShellWorkspace,
  remedy: Exclude<StorageRemedy, 'none'>,
): ReactNode {
  const toSales = remedy === 'talk-to-sales';
  if (!billingOffered(workspace))
    return toSales ? (
      <Trans>Ask a workspace owner to talk to sales</Trans>
    ) : (
      <Trans>Ask a workspace owner to upgrade the plan</Trans>
    );
  if (!toSales) return <Trans>To raise these limits, upgrade the plan</Trans>;
  return (
    <Trans>
      To raise these limits, <TextLink href={CLOUD_LINKS.talkToSales}>talk to sales</TextLink>
    </Trans>
  );
}

function RaiseLimitsRow({
  workspace,
  entry,
  plans,
  showSales,
}: {
  readonly workspace: ShellWorkspace;
  readonly entry: WorkspaceRead;
  readonly plans: PlanOffers | undefined;
  readonly showSales: boolean;
}) {
  const planRemedy = storageRemedy(entry, plans);
  const remedy = planRemedy === 'talk-to-sales' && !showSales ? 'none' : planRemedy;
  if (remedy === 'none') return null;
  const upgrade =
    remedy === 'upgrade' && billingOffered(workspace) ? (
      <SettingsNavButton
        render={
          <Link
            to="/$workspace/~/settings/$"
            params={{ workspace: workspace.alias, _splat: WORKSPACE_BILLING_SECTION.id }}
          />
        }
      >
        <Trans>Upgrade</Trans>
      </SettingsNavButton>
    ) : null;
  return (
    <SettingsActionRow entry={null} action={upgrade}>
      <SettingsRowLabel label={raiseLimitsSentence(workspace, remedy)} />
    </SettingsActionRow>
  );
}

function rowAmounts(row: ListedBrain) {
  const sizes = {
    documentStorage: bytes(usedBytes(row, 'documentStorage')),
    assetStorage: bytes(usedBytes(row, 'assetStorage')),
  } satisfies MeasureRecord<PlanStorageMeasureId, string>;
  const textSize = sizes.documentStorage;
  const assetSize = sizes.assetStorage;
  return (
    <Trans>
      {textSize} documents · {assetSize} assets
    </Trans>
  );
}

function BrainStorageRow({
  workspace,
  brain,
  refresh,
}: {
  readonly workspace: ShellWorkspace;
  readonly brain: ListedBrain;
  readonly refresh: () => unknown;
}) {
  const router = useRouter();
  return (
    <SettingsLinkRow
      value={rowAmounts(brain)}
      render={
        <Link
          to="/$workspace/$brain/"
          params={{ workspace: workspace.alias, brain: brain.alias }}
          search={{ settings: SETTINGS_GENERAL_SECTION }}
          onClick={(event) => {
            if (!isPlainActivation(event)) return;
            event.preventDefault();
            void switchToBrain(router, {
              workspace: workspace.alias,
              brain: brain.alias,
              name: brain.name,
              refreshBrains: refresh,
              focus: 'heading',
              settingsSection: SETTINGS_GENERAL_SECTION,
              returnFocusTo: event.currentTarget,
            });
          }}
        />
      }
    >
      <SettingsRowLabel
        label={<SettingsRowTruncatedText>{brain.name}</SettingsRowTruncatedText>}
        description={<BrainOwners owners={brain.owners} none={<Trans>No owner</Trans>} />}
      />
    </SettingsLinkRow>
  );
}

const OWNER_AVATARS_SHOWN = 3;

type Owner = { readonly id: string; readonly name: string; readonly image: string | null };

function OwnerAvatars({ owners }: { readonly owners: readonly Owner[] }) {
  return (
    <span aria-hidden="true" className="flex shrink-0 items-center -space-x-1.5">
      {owners.slice(0, OWNER_AVATARS_SHOWN).map((person) => (
        <span key={person.id} className="flex rounded-full ring-2 ring-background">
          <PersonAvatar seed={person.id} name={person.name} image={person.image} />
        </span>
      ))}
    </span>
  );
}

function OwnerNames({ owners }: { readonly owners: readonly Owner[] }) {
  return owners.map((person) => <span key={person.id}>{person.name}</span>);
}

function useOwnerSummary(owners: readonly Owner[]) {
  const { i18n } = useLingui();
  return {
    allNames: new Intl.ListFormat(i18n.locale, { style: 'long', type: 'conjunction' }).format(
      owners.map((person) => person.name),
    ),
    otherOwners: new Intl.NumberFormat(i18n.locale).format(owners.length - 1),
  };
}

function BrainOwners({
  owners,
  none,
}: {
  readonly owners: readonly Owner[];
  readonly none: ReactNode;
}) {
  const { allNames: names, otherOwners } = useOwnerSummary(owners);
  const ownerCount = owners.length;
  const [firstOwner] = owners;
  if (firstOwner === undefined) return <span className="block truncate">{none}</span>;
  const firstName = firstOwner.name;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Tooltip>
        <TooltipTrigger render={<span />}>
          <OwnerAvatars owners={owners} />
        </TooltipTrigger>
        <TooltipContent>
          <span className="flex flex-col gap-0.5">
            <span className="font-medium">
              <Plural value={ownerCount} one="Owner" other="Owners" />
            </span>
            <OwnerNames owners={owners} />
          </span>
        </TooltipContent>
      </Tooltip>
      <span aria-hidden="true" className="min-w-0 truncate">
        {firstName}
      </span>
      {ownerCount > 1 ? (
        <span aria-hidden="true" className="shrink-0">
          <Trans>+{otherOwners}</Trans>
        </span>
      ) : null}
      <span className="sr-only">
        <Trans>Owned by {names}</Trans>
      </span>
    </span>
  );
}

function StorageSortSelect({
  sort,
  onSortChange,
}: {
  readonly sort: StorageSort;
  readonly onSortChange: (sort: StorageSort) => void;
}) {
  const { t } = useLingui();
  const measureLabels = {
    documentStorage: t`Documents`,
    assetStorage: t`Assets`,
  } satisfies MeasureRecord<PlanStorageMeasureId, string>;
  const label = (choice: StorageSort) =>
    choice === 'total' ? t`Largest first` : measureLabels[choice];
  return (
    <Select<StorageSort>
      value={sort}
      onValueChange={(next) => {
        if (next !== null) onSortChange(next);
      }}
    >
      <SelectTrigger aria-label={t`Sort brains by`} variant="inline">
        <SelectValue>{label(sort)}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {STORAGE_SORTS.map((choice) => (
          <SelectItem key={choice} value={choice}>
            {label(choice)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function distinctBrains(pages: readonly { readonly items: readonly ListedBrain[] }[]) {
  const seen = new Set<string>();
  return pages.flatMap((page) =>
    page.items.filter((brain) => {
      if (seen.has(brain.id)) return false;
      seen.add(brain.id);
      return true;
    }),
  );
}

type BrainStorageRowsRead = ReturnType<typeof useBrainStorageRows>;

function useBrainStorageRows(accountId: string, workspaceId: string, sort: StorageSort) {
  const largest = useInfiniteQuery(
    shellQueries(accountId).largestBrains(workspaceId, sort === 'total' ? 'size' : sort),
  );
  return {
    rows: largest.data === undefined ? undefined : distinctBrains(largest.data.pages),
    failed: largest.isError,
    refresh: () => largest.refetch(),
    more: largest.hasNextPage
      ? {
          loading: largest.fetchStatus !== 'idle',
          failed: largest.isFetchNextPageError,
          load: () => largest.fetchNextPage({ cancelRefetch: false }),
        }
      : null,
  };
}

function MoreBrainRows({
  more,
}: {
  readonly more: {
    readonly loading: boolean;
    readonly failed: boolean;
    readonly load: () => unknown;
  };
}) {
  if (more.failed)
    return (
      <ShellLoadError
        message={<Trans>This section couldn't be loaded.</Trans>}
        onRetry={() => void more.load()}
      />
    );
  return (
    <div className="flex justify-center py-2">
      <Button
        variant="ghost"
        size="sm"
        aria-disabled={more.loading || undefined}
        onClick={() => {
          if (!more.loading) void more.load();
        }}
      >
        {more.loading ? <Spinner aria-hidden="true" /> : null}
        <span>
          <Trans>Load more</Trans>
        </span>
      </Button>
    </div>
  );
}

function ByBrain({
  workspace,
  sort,
  onSortChange,
  read: { rows, failed, refresh, more },
}: {
  readonly workspace: ShellWorkspace;
  readonly sort: StorageSort;
  readonly onSortChange: (sort: StorageSort) => void;
  readonly read: BrainStorageRowsRead;
}) {
  return (
    <SettingsSectionLayout
      entry="storage.byBrain"
      searchUnit="whole"
      description={
        <>
          <Trans>Deleting a brain frees its space at once.</Trans>{' '}
          <Trans>The totals above also count any brain you can't open.</Trans>
        </>
      }
      action={
        sort !== 'total' || (rows !== undefined && (rows.length > 1 || more !== null)) ? (
          <StorageSortSelect sort={sort} onSortChange={onSortChange} />
        ) : undefined
      }
    >
      {rows !== undefined ? (
        <>
          <BrainStorageRows workspace={workspace} rows={rows} refresh={refresh} />
          {more === null ? null : <MoreBrainRows more={more} />}
        </>
      ) : failed ? (
        <ShellLoadError
          message={<Trans>This section couldn't be loaded.</Trans>}
          onRetry={() => void refresh()}
        />
      ) : (
        <BrainRowsPlaceholder />
      )}
    </SettingsSectionLayout>
  );
}

function BrainStorageRows({
  workspace,
  rows,
  refresh,
}: {
  readonly workspace: ShellWorkspace;
  readonly rows: readonly ListedBrain[];
  readonly refresh: () => unknown;
}) {
  const { t } = useLingui();
  if (rows.length === 0)
    return (
      <SettingsEmpty
        icon={HardDriveIcon}
        title={<Trans>No brains to show</Trans>}
        description={<Trans>Each brain you can open shows up here with the storage it uses.</Trans>}
      />
    );
  return (
    <SettingsList label={t`Storage by brain`}>
      {rows.map((row) => (
        <BrainStorageRow key={row.id} workspace={workspace} brain={row} refresh={refresh} />
      ))}
    </SettingsList>
  );
}

export function SettingsStorage({
  accountId,
  workspace,
}: {
  readonly accountId: string;
  readonly workspace: ShellWorkspace;
}) {
  const { t } = useLingui();
  const queries = shellQueries(accountId);
  const usage = useQuery(queries.workspaceUsage(workspace.workspaceId));
  const plans = useQuery(queries.planOffers());
  const [sort, setSort] = useState<StorageSort>('total');
  const brainRows = useBrainStorageRows(accountId, workspace.workspaceId, sort);
  const entry = usage.data;
  if (entry === undefined)
    return usage.isError ? (
      <ShellLoadError
        message={<Trans>Storage couldn't be loaded.</Trans>}
        onRetry={() => void usage.refetch()}
      />
    ) : (
      <StoragePlaceholder />
    );
  const totals = workspaceUsageAnswer(entry);
  const reading = workspaceStorageReading(accountId, totals);
  const showSales = isSubscribed(entry) && (reading.status === 'near' || reading.status === 'over');
  const meters = {
    documentStorage: { label: t`Documents`, description: t`Pages and other editable files` },
    assetStorage: { label: t`Assets`, description: t`Images, videos, PDFs and other uploads` },
  } satisfies MeasureRecord<PlanStorageMeasureId, { label: string; description: string }>;
  return (
    <SettingsSectionStack>
      <SettingsSectionLayout
        entry="storage.planLimits"
        searchUnit="whole"
        description={
          <>
            <Trans>Totals update within an hour of a change.</Trans>{' '}
            <Trans>Edit history and deleted documents and assets don't count.</Trans>
          </>
        }
      >
        <SettingsActionGroup>
          {PLAN_STORAGE_MEASURE_IDS.map((measure) => (
            <SettingsStorageMeterRow
              key={measure}
              label={meters[measure].label}
              description={meters[measure].description}
              amount={totals[measure]}
            />
          ))}
          <RaiseLimitsRow
            workspace={workspace}
            entry={entry}
            plans={plans.data}
            showSales={showSales}
          />
        </SettingsActionGroup>
      </SettingsSectionLayout>
      <ByBrain workspace={workspace} sort={sort} onSortChange={setSort} read={brainRows} />
    </SettingsSectionStack>
  );
}
