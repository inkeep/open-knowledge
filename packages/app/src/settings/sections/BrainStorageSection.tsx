import {
  type MeasureRecord,
  type MeasureUsage,
  PLAN_STORAGE_MEASURE_IDS,
  type PlanStorageMeasureId,
} from '@inkeep/openknowledge-core/public-api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CircleAlertIcon,
  FileIcon,
  FileTextIcon,
  type LucideIcon,
  MoreHorizontalIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { type ReactElement, type ReactNode, useRef, useState } from 'react';
import { shellQueries } from '@/cloud-web/shell-data';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { renderEntityName, renderFilePath } from '@/components/entity-name';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLinkItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/base-toggle-group';
import { TableBody, TableCell, TableRow } from '@/components/ui/table';
import { TextLinkButton } from '@/components/ui/text-link';
import { capacityNotice } from '@/lib/brain-capacity-notice';
import { useBrainStorageFull } from '@/lib/brain-storage-store';
import { formatLocalizedDecimalByteSize } from '@/lib/byte-size';
import {
  BrainActionError,
  brainActionOptions,
  brainActionOutcomeUnknown,
  type PathDeleteAction,
  type PathTrashAnswer,
  pathDeleteForGood,
  pathTrash,
  pendingBrainAction,
} from '@/lib/data/brain-actions';
import { patchCachedReads } from '@/lib/data/cached-reads';
import { usePendingActionInputs } from '@/lib/data/pending-action-inputs';
import { isPublicApiResourceMissing } from '@/lib/data/public-api-resource';
import { brainSettingsAccess } from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import {
  brainReadOptions,
  brainUsageReadOptions,
  type LargestFileKind,
  type LargestFiles,
  largestFilesOfKindKey,
  largestFilesOptions,
} from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { messageContent, type ProseMessage } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { workspaceUsageAnswer } from '@/lib/workspace-storage-notice';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import { type RowRemovalFocus, useRowRemovalFocus } from '@/settings/kit/row-removal-focus';
import { SettingsActionGroup, SettingsReadOnlyRow } from '@/settings/kit/settings-action-row';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import { SettingsMeterRow } from '@/settings/kit/settings-meter-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import {
  SettingsMeterSwatch,
  SettingsStackedMeterRow,
} from '@/settings/kit/settings-stacked-meter-row';
import type { StorageAmount } from '@/settings/kit/settings-storage-meter-row';
import {
  SettingsTable,
  SettingsTableActionsHead,
  SettingsTableHead,
  SettingsTableHeader,
  SettingsTableSkeleton,
} from '@/settings/kit/settings-table';
import type { SettingsSectionProblem } from './BrainGeneralSection';
import { BrainCapacitySkeleton, WorkspaceCapacitySkeleton } from './BrainSectionPlaceholders';
import {
  type BrainShare,
  brainShare,
  type StorageItemRow,
  spaceSegments,
  storageItemRows,
  workspaceShareView,
} from './brain-storage-view';

type BrainScope = SettingsLayerScope<'project'>;

const LARGEST_ITEMS_SHOWN = 5;

export interface BrainStorageSectionProps {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly workspaceName: string;
  readonly workspaceStorageLink: ReactNode;
  readonly fileLink: (hash: string) => ReactElement;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
}

export function BrainStorageSection({
  host,
  scope,
  workspaceName,
  workspaceStorageLink,
  fileLink,
  unavailable,
}: BrainStorageSectionProps) {
  const brain = useQuery(brainReadOptions(host, scope));
  const access = brainSettingsAccess(brain.data);
  const canDelete = access.status === 'known' && access.allowsAction('brains.documents.delete');
  return (
    <>
      <BrainCapacity
        host={host}
        scope={scope}
        workspaceName={workspaceName}
        canEdit={canDelete}
        unavailable={unavailable}
      />
      <WorkspaceCapacity
        host={host}
        scope={scope}
        workspaceName={workspaceName}
        link={workspaceStorageLink}
        unavailable={unavailable}
      />
      <LargestItems
        host={host}
        scope={scope}
        canDelete={canDelete}
        fileLink={fileLink}
        unavailable={unavailable}
      />
    </>
  );
}

function BrainCapacity({
  host,
  scope,
  workspaceName,
  canEdit,
  unavailable,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly workspaceName: string;
  readonly canEdit: boolean;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
}) {
  const { t, i18n } = useLingui();
  const read = useQuery(brainUsageReadOptions(host, scope));
  const usage = read.data;
  if (usage === null) return null;
  const database = usage?.databaseStorage;
  const limit =
    database?.limit == null ? undefined : formatLocalizedDecimalByteSize(database.limit);
  const uploadLimit =
    usage?.retainedAssetStorage.limit == null
      ? undefined
      : formatLocalizedDecimalByteSize(usage.retainedAssetStorage.limit);
  const body = () => {
    if (usage === undefined)
      return read.isError ? (
        unavailable({ retry: () => void read.refetch() })
      ) : (
        <div aria-busy="true">
          <span className="sr-only">
            <Trans>Loading</Trans>
          </span>
          <BrainCapacitySkeleton />
        </div>
      );
    const segments = spaceSegments(usage);
    const used = formatLocalizedDecimalByteSize(usage.databaseStorage.used);
    const amount = limit === undefined ? t`${used} used` : t`${used} of ${limit}`;
    const parts = new Intl.ListFormat(i18n.locale, { style: 'long', type: 'unit' }).format(
      segments.map((segment) => {
        const label = t(segment.label);
        const size = formatLocalizedDecimalByteSize(segment.bytes);
        return t`${label} ${size}`;
      }),
    );
    return (
      <SettingsActionGroup>
        <SettingsStackedMeterRow
          label={t`Used`}
          value={amount}
          valueText={t`${amount}: ${parts}`}
          max={usage.databaseStorage.limit ?? usage.databaseStorage.used}
          segments={segments.map((segment) => ({
            key: segment.key,
            value: segment.bytes,
            className: segment.color,
          }))}
        />
        {segments.map((segment) => (
          <SettingsReadOnlyRow
            entry={null}
            key={segment.key}
            label={
              <span className="flex items-center gap-2">
                <SettingsMeterSwatch className={segment.color} />
                {t(segment.label)}
              </span>
            }
            description={t(segment.description)}
          >
            <span className="tabular-nums">{formatLocalizedDecimalByteSize(segment.bytes)}</span>
          </SettingsReadOnlyRow>
        ))}
        <RetainedAssetsMeterRow retained={usage.retainedAssetStorage} />
      </SettingsActionGroup>
    );
  };
  return (
    <SettingsSectionLayout
      entry="brainStorage.brainCapacity"
      searchUnit="whole"
      description={
        limit === undefined ? undefined : uploadLimit === undefined ? (
          <Trans>
            Each brain can hold up to {limit}. This limit is separate from{' '}
            {renderEntityName(workspaceName)}'s plan and cannot be raised.
          </Trans>
        ) : (
          <Trans>
            Each brain can hold up to {limit} of pages, history and other brain data, and up to{' '}
            {uploadLimit} of uploads. These limits are separate from{' '}
            {renderEntityName(workspaceName)}'s plan and cannot be raised.
          </Trans>
        )
      }
    >
      {database === undefined ? null : (
        <BrainCapacityNotice database={database} canEdit={canEdit} />
      )}
      {usage === undefined ? null : <UploadLimitNotice retained={usage.retainedAssetStorage} />}
      {body()}
    </SettingsSectionLayout>
  );
}

function RetainedAssetsMeterRow({ retained }: { readonly retained: MeasureUsage }) {
  const { t } = useLingui();
  const used = formatLocalizedDecimalByteSize(retained.used);
  const limit = retained.limit === null ? null : formatLocalizedDecimalByteSize(retained.limit);
  const amount = limit === null ? t`${used} used` : t`${used} of ${limit}`;
  return (
    <SettingsMeterRow
      label={t`Uploaded`}
      description={t`Uploads, with earlier versions and deleted uploads not yet erased`}
      meter={
        retained.limit === null
          ? undefined
          : { value: Math.min(retained.used, retained.limit), max: Math.max(retained.limit, 1) }
      }
      exceeded={retained.status === 'over'}
      value={amount}
      valueText={amount}
    />
  );
}

function BrainCapacityNotice({
  database,
  canEdit,
}: {
  readonly database: MeasureUsage;
  readonly canEdit: boolean;
}) {
  const refusedForStorage = useBrainStorageFull();
  const notice = capacityNotice(database, refusedForStorage);
  if (notice === null) return null;
  if (notice.kind === 'full')
    return (
      <Alert variant="destructive" role="alert">
        <CircleAlertIcon aria-hidden="true" />
        <AlertDescription>
          {canEdit ? (
            <Trans>
              This brain is full. Keep this window open so you don't lose unsaved changes. Delete
              pages and empty the trash to free space, or start a new brain for more room.
            </Trans>
          ) : (
            <Trans>This brain is full. Ask a brain Owner or Editor to free space.</Trans>
          )}
        </AlertDescription>
      </Alert>
    );
  const { percent } = notice;
  return (
    <Alert role="status">
      <TriangleAlertIcon aria-hidden="true" />
      <AlertDescription>
        {canEdit ? (
          <Trans>
            This brain is {percent}% full. To free space, delete pages you no longer need and empty
            the trash, or move new work to another brain.
          </Trans>
        ) : (
          <Trans>This brain is {percent}% full.</Trans>
        )}
      </AlertDescription>
    </Alert>
  );
}

function UploadLimitNotice({ retained }: { readonly retained: MeasureUsage }) {
  if (retained.status !== 'near' && retained.status !== 'over') return null;
  if (retained.limit === null) return null;
  const used = formatLocalizedDecimalByteSize(retained.used);
  const limit = formatLocalizedDecimalByteSize(retained.limit);
  const reached = retained.status === 'over';
  return (
    <Alert variant={reached ? 'destructive' : 'default'} role={reached ? 'alert' : 'status'}>
      <TriangleAlertIcon aria-hidden="true" />
      <AlertTitle>
        {reached ? (
          <Trans>This brain has reached the {limit} brain storage limit</Trans>
        ) : (
          <Trans>This brain is close to the {limit} brain storage limit</Trans>
        )}
      </AlertTitle>
      <AlertDescription>
        {reached ? (
          <Trans>
            New uploads are refused. {used} uploaded, counting deleted assets and earlier versions.
          </Trans>
        ) : (
          <Trans>{used} uploaded, counting deleted assets and earlier versions.</Trans>
        )}
      </AlertDescription>
    </Alert>
  );
}

function WorkspaceCapacity({
  host,
  scope,
  workspaceName,
  link,
  unavailable,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly workspaceName: string;
  readonly link: ReactNode;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
}) {
  const { t } = useLingui();
  const usage = useQuery(shellQueries(scope.accountId).workspaceUsage(scope.workspaceId));
  const brain = useQuery(brainUsageReadOptions(host, scope));
  if (isPublicApiResourceMissing(usage.error)) return null;
  const totals = usage.data === undefined ? undefined : workspaceUsageAnswer(usage.data);
  const meters = {
    documentStorage: { label: t`Documents`, description: t`Pages and other editable files` },
    assetStorage: { label: t`Assets`, description: t`Images, videos, PDFs and other uploads` },
  } satisfies MeasureRecord<PlanStorageMeasureId, { label: string; description: string }>;
  return (
    <SettingsSectionLayout
      entry="brainStorage.workspaceCapacity"
      searchUnit="whole"
      description={
        <Trans>
          Shared by every brain in {renderEntityName(workspaceName)}. Only current documents and
          assets count, not history or trash.
        </Trans>
      }
      action={link}
    >
      {totals !== undefined ? (
        <SettingsActionGroup>
          {PLAN_STORAGE_MEASURE_IDS.map((measure) => (
            <WorkspaceShareMeterRow
              key={measure}
              label={meters[measure].label}
              description={meters[measure].description}
              amount={totals[measure]}
              brain={brainShare(brain.data ?? undefined, measure)}
            />
          ))}
        </SettingsActionGroup>
      ) : usage.isError ? (
        unavailable({ retry: () => void usage.refetch() })
      ) : (
        <div aria-busy="true">
          <span className="sr-only">
            <Trans>Loading</Trans>
          </span>
          <WorkspaceCapacitySkeleton />
        </div>
      )}
    </SettingsSectionLayout>
  );
}

function WorkspaceShareMeterRow({
  label,
  description,
  amount,
  brain,
}: {
  readonly label: string;
  readonly description: string;
  readonly amount: StorageAmount | undefined;
  readonly brain: BrainShare;
}) {
  const { i18n } = useLingui();
  if (amount === undefined) return null;
  const view = workspaceShareView(i18n, amount, brain);
  const { overage } = view;
  const value = (
    <span data-meter-value className="flex items-center gap-2">
      {view.amount}
      {overage === null ? null : (
        <Badge variant="destructive">
          <Trans>{overage} over</Trans>
        </Badge>
      )}
    </span>
  );
  if (view.meter === null)
    return (
      <SettingsMeterRow
        label={label}
        description={description}
        value={value}
        valueText={view.valueText}
      />
    );
  return (
    <SettingsStackedMeterRow
      label={label}
      description={description}
      value={value}
      valueText={view.valueText}
      max={view.meter.max}
      segments={view.meter.segments}
      legend={
        view.legend.length === 0 ? undefined : (
          <div className="mt-1 flex flex-wrap items-center gap-x-5 gap-y-1 text-1sm leading-normal text-muted-foreground">
            {view.legend.map((item) => (
              <span key={item.key} data-legend={item.key} className="flex items-center gap-2">
                <SettingsMeterSwatch className={item.color} />
                <span>{item.label}</span>
                <span
                  className={cn(
                    'tabular-nums',
                    item.key === 'brain' && 'font-medium text-foreground',
                  )}
                >
                  {formatLocalizedDecimalByteSize(item.bytes)}
                </span>
              </span>
            ))}
          </div>
        )
      }
    />
  );
}

function isItemKind(value: unknown): value is LargestFileKind {
  return value === 'documents' || value === 'assets';
}

const ITEM_ICONS: Readonly<Record<LargestFileKind, LucideIcon>> = {
  documents: FileTextIcon,
  assets: FileIcon,
};

interface ShownItems {
  readonly kind: LargestFileKind;
  readonly expanded: boolean;
}

function LargestItems({
  host,
  scope,
  canDelete,
  fileLink,
  unavailable,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly canDelete: boolean;
  readonly fileLink: (hash: string) => ReactElement;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
}) {
  const { t } = useLingui();
  const [shown, setShown] = useState<ShownItems>({ kind: 'documents', expanded: false });
  const [request, setRequest] = useState<DeleteRequest | null>(null);
  const itemsRead = largestFilesOptions(host, scope, shown.kind);
  const items = useQuery(itemsRead);
  const leaving = usePendingActionInputs(
    pendingBrainAction(pathTrash, scope, itemsRead.queryKey),
  ).map((target) => target.id);
  const removalFocus = useRowRemovalFocus((neighbor) =>
    triggerOrArrivalHeading(neighbor?.querySelector('button')),
  );
  const body = () => {
    if (items.data === undefined)
      return items.isError ? (
        unavailable({ retry: () => void items.refetch() })
      ) : (
        <div aria-busy="true">
          <span className="sr-only">
            <Trans>Loading</Trans>
          </span>
          <SettingsTableSkeleton />
        </div>
      );
    const rows = storageItemRows(shown.kind, items.data.items).filter(
      (row) => !leaving.includes(row.target.id),
    );
    if (rows.length === 0)
      return shown.kind === 'documents' ? (
        <SettingsEmpty
          icon={FileTextIcon}
          title={<Trans>No documents yet</Trans>}
          description={<Trans>The largest pages and other editable files show up here.</Trans>}
        />
      ) : (
        <SettingsEmpty
          icon={FileIcon}
          title={<Trans>No assets yet</Trans>}
          description={<Trans>The largest uploaded files show up here.</Trans>}
        />
      );
    return (
      <ItemsTable
        key={shown.kind}
        host={host}
        scope={scope}
        kind={shown.kind}
        rows={rows}
        expanded={shown.expanded}
        expand={() => setShown((current) => ({ ...current, expanded: true }))}
        canDelete={canDelete}
        fileLink={fileLink}
        removalFocus={removalFocus}
        requestDelete={(row, trigger) =>
          setRequest((current) => ({
            row,
            trigger,
            open: true,
            attempt: (current?.attempt ?? 0) + 1,
          }))
        }
      />
    );
  };
  return (
    <SettingsSectionLayout
      entry="brainStorage.largest"
      searchUnit="whole"
      description={t`Sizes include each file's history.`}
      action={
        <ToggleGroup
          variant="segmented"
          size="sm"
          spacing={1}
          value={[shown.kind]}
          onValueChange={([value]) => {
            if (isItemKind(value)) setShown({ kind: value, expanded: false });
          }}
          aria-label={t`Documents or assets`}
          // oxlint-disable-next-line shadcn/no-restyle -- The segmented choice sits on a muted track, as the panel scope and settings field toggles do. ToggleGroup has no tracked variant yet.
          className="rounded-md bg-muted p-0.5 dark:bg-background"
        >
          <ToggleGroupItem value="documents">
            <Trans>Documents</Trans>
          </ToggleGroupItem>
          <ToggleGroupItem value="assets">
            <Trans>Assets</Trans>
          </ToggleGroupItem>
        </ToggleGroup>
      }
    >
      {body()}
      {request === null ? null : (
        <DeletePermanently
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

interface DeleteRequest {
  readonly row: StorageItemRow;
  readonly trigger: HTMLButtonElement | undefined;
  readonly open: boolean;
  readonly attempt: number;
}

function ItemsTable({
  host,
  scope,
  kind,
  rows,
  expanded,
  expand,
  canDelete,
  fileLink,
  removalFocus,
  requestDelete,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly kind: LargestFileKind;
  readonly rows: readonly StorageItemRow[];
  readonly expanded: boolean;
  readonly expand: () => void;
  readonly canDelete: boolean;
  readonly fileLink: (hash: string) => ReactElement;
  readonly removalFocus: RowRemovalFocus;
  readonly requestDelete: (row: StorageItemRow, trigger: HTMLButtonElement | undefined) => void;
}) {
  const { t } = useLingui();
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const [revealedPath, setRevealedPath] = useState<string | null>(null);
  const visible = expanded ? rows : rows.slice(0, LARGEST_ITEMS_SHOWN);
  const firstHidden = rows[visible.length];
  return (
    <SettingsTable caption={kind === 'documents' ? t`Largest documents` : t`Largest assets`}>
      <SettingsTableHeader>
        <SettingsTableHead className="w-full min-w-40">
          <Trans>Name</Trans>
        </SettingsTableHead>
        <SettingsTableHead className="text-end">
          <Trans>Size</Trans>
        </SettingsTableHead>
        <SettingsTableActionsHead>
          <Trans>Actions</Trans>
        </SettingsTableActionsHead>
      </SettingsTableHeader>
      <TableBody>
        {visible.map((row) => (
          <ItemRow
            key={row.path}
            host={host}
            scope={scope}
            kind={kind}
            row={row}
            focusOnMount={row.path === revealedPath}
            canDelete={canDelete}
            fileLink={fileLink}
            removalFocus={removalFocus}
            triggerRef={(element) => {
              if (element === null) triggers.current.delete(row.path);
              else triggers.current.set(row.path, element);
            }}
            onDelete={() => requestDelete(row, triggers.current.get(row.path))}
          />
        ))}
        {firstHidden === undefined ? null : (
          <TableRow noHover>
            <TableCell colSpan={3}>
              <TextLinkButton
                onClick={() => {
                  setRevealedPath(firstHidden.path);
                  expand();
                }}
              >
                {kind === 'documents' ? (
                  <Trans>Show more documents</Trans>
                ) : (
                  <Trans>Show more assets</Trans>
                )}
              </TextLinkButton>
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </SettingsTable>
  );
}

function focusElement(element: HTMLElement | null) {
  element?.focus();
}

function brainGone(error: Error): boolean {
  return error instanceof BrainActionError && error.failure.kind === 'hidden';
}

function alreadyGone(error: Error): boolean {
  return error instanceof BrainActionError && error.failure.kind === 'misaddressed';
}

function ItemRow({
  host,
  scope,
  kind,
  row,
  focusOnMount,
  canDelete,
  fileLink,
  removalFocus,
  triggerRef,
  onDelete,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly kind: LargestFileKind;
  readonly row: StorageItemRow;
  readonly focusOnMount: boolean;
  readonly canDelete: boolean;
  readonly fileLink: (hash: string) => ReactElement;
  readonly removalFocus: RowRemovalFocus;
  readonly triggerRef: (element: HTMLButtonElement | null) => void;
  readonly onDelete: () => void;
}) {
  const { t } = useLingui();
  const Icon = ITEM_ICONS[kind];
  const label = escapeNameForDisplay(row.path);
  const menu = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const trashFailure = usePathDeleteFailure(row.path, false);
  const returnTo = removalFocus.returnRef(row.path);
  const trash = useMutation<PathTrashAnswer | undefined, Error, PathDeleteAction>({
    ...brainActionOptions(host, pathTrash, scope),
    onSuccess: () => {
      toast.show({
        title: renderLocalizedMessage(msg({ message: '{label} moved to the trash' }), {
          label: renderFilePath(row.path),
        }),
        tone: 'success',
      });
    },
    onError: async (error) => {
      if (brainGone(error)) {
        toast.show({ title: t`This brain is no longer available.`, tone: 'info' });
        return;
      }
      const message = trashFailure(error);
      if (message !== null) toast.show({ title: messageContent(message), tone: 'error' });
      if (alreadyGone(error))
        await patchCachedReads<LargestFiles>(
          client,
          largestFilesOfKindKey(scope, kind),
          (read) => ({ ...read, items: read.items.filter((item) => item.id !== row.target.id) }),
        );
      else if (!brainActionOutcomeUnknown(error)) removalFocus.rowReturns(row.path);
    },
  });
  return (
    <TableRow ref={removalFocus.rowRef(row.path, menu)} noHover>
      <TableCell className="max-w-0 min-w-40">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            <Icon className="size-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <span
              ref={focusOnMount ? focusElement : undefined}
              tabIndex={focusOnMount ? -1 : undefined}
              className="block truncate font-medium outline-none"
            >
              {row.title}
            </span>
            <span className="block truncate text-muted-foreground text-xs" title={label}>
              {label}
            </span>
          </div>
        </div>
      </TableCell>
      <TableCell>
        <span className="block whitespace-nowrap text-end text-muted-foreground tabular-nums">
          {formatLocalizedDecimalByteSize(row.bytes)}
        </span>
      </TableCell>
      <TableCell
        // oxlint-disable-next-line shadcn/no-restyle -- The actions column holds an icon button, so its cell is compact to keep the row height. TableCell has no compact variant yet.
        className="py-1.5 pe-2 text-end"
      >
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                ref={(element) => {
                  triggerRef(element);
                  returnTo?.(element);
                }}
                variant="ghost"
                size="icon-sm"
                disabled={trash.isPending}
                focusableWhenDisabled
                aria-label={t`Actions for ${label}`}
              />
            }
          >
            <MoreHorizontalIcon aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent ref={menu} align="end" className="min-w-44">
            <DropdownMenuLinkItem closeOnClick render={fileLink(row.hash)}>
              <Trans>Open</Trans>
            </DropdownMenuLinkItem>
            {canDelete ? (
              <>
                <DropdownMenuItem onClick={() => trash.mutate(row.target)}>
                  <Trans>Move to Trash</Trans>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={onDelete}>
                  <Trans>Permanently delete</Trans>
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </TableCell>
    </TableRow>
  );
}

function usePathDeleteFailure(path: string, permanent: boolean) {
  const { t } = useLingui();
  const failure = (descriptor: MessageDescriptor) => ({
    text: { ...descriptor, values: { name: escapeNameForDisplay(path) } },
    rich: renderLocalizedMessage(descriptor, { name: renderFilePath(path) }),
  });
  return (error: unknown): ProseMessage | null => {
    const tryAgain = permanent
      ? failure(msg({ message: "Couldn't permanently delete {name}. Try again." }))
      : failure(msg({ message: "Couldn't move {name} to the trash. Try again." }));
    if (!(error instanceof BrainActionError)) return tryAgain;
    switch (error.failure.kind) {
      case 'superseded':
      case 'hidden':
        return null;
      case 'refused':
        return t`You can't delete files in this brain.`;
      case 'misaddressed':
        return failure(msg({ message: '{name} is no longer in this brain.' }));
      case 'unanswered':
      case 'unconfirmed':
        return permanent
          ? failure(
              msg({
                message: "It isn't clear whether {name} was deleted. Reload the page to check.",
              }),
            )
          : failure(
              msg({
                message:
                  "It isn't clear whether {name} was moved to the trash. Reload the page to check.",
              }),
            );
      case 'declined':
      case 'busy':
      case 'outdated':
      case 'failed':
        return tryAgain;
    }
  };
}

function DeletePermanently({
  host,
  scope,
  request,
  close,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: BrainScope;
  readonly request: DeleteRequest;
  readonly close: () => void;
}) {
  const { t } = useLingui();
  const { row } = request;
  const name = renderFilePath(row.path);
  const failureMessage = usePathDeleteFailure(row.path, true);
  const remove = useMutation({
    ...brainActionOptions(host, pathDeleteForGood, scope),
    onSuccess: () => {
      toast.show({
        title: renderLocalizedMessage(msg({ message: '{name} permanently deleted' }), {
          name,
        }),
        tone: 'success',
      });
      close();
    },
    onError: (error) => {
      if (!brainGone(error)) return;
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
      title={<Trans>Permanently delete {name}?</Trans>}
      description={
        <Trans>{name} will be permanently deleted. You can’t restore it after this.</Trans>
      }
      action={t`Permanently delete`}
      pendingAction={t`Deleting`}
      destructive
      pending={remove.isPending}
      failure={remove.isError ? failureMessage(remove.error) : null}
      onConfirm={() => remove.mutate(row.target)}
      finalFocus={() => triggerOrArrivalHeading(request.trigger)}
    />
  );
}
