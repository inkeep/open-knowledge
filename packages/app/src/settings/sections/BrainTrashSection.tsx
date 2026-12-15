import type { OperationRefusalReason } from '@inkeep/openknowledge-core/public-api';
import { locateServedSkillPath } from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQueryClient } from '@tanstack/react-query';
import {
  FileIcon,
  FileTextIcon,
  FolderIcon,
  ImageIcon,
  type LucideIcon,
  RotateCcwIcon,
  SparklesIcon,
  Trash2Icon,
} from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useRef } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import {
  type ConfirmationRequest,
  confirmationReturnFocus,
  useConfirmationRequest,
} from '@/components/confirmation/confirmation-request';
import { renderEntityName, renderFilePath } from '@/components/entity-name';
import { formatRelativeTimeAt } from '@/components/timeline-time';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { TableBody, TableCell, TableRow } from '@/components/ui/table';
import { formatLocalizedDecimalByteSize } from '@/lib/byte-size';
import {
  forgetEveryTrashEntry,
  forgetTrashEntry,
  refusalSentence,
  restoreRefusalReason,
} from '@/lib/content-trash';
import { patchCachedReads } from '@/lib/data/cached-reads';
import { usePendingActionInputs } from '@/lib/data/pending-action-inputs';
import { folderSyncPausedMessage } from '@/lib/folder-sync-refusal';
import { namedMessage, type ProseMessage } from '@/lib/named-message';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { absoluteTime } from '@/lib/time-display';
import { toast } from '@/lib/toast';
import { type RowRemovalFocus, useRowRemovalFocus } from '@/settings/kit/row-removal-focus';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import {
  SettingsTable,
  SettingsTableActionsHead,
  SettingsTableHead,
  SettingsTableHeader,
} from '@/settings/kit/settings-table';
import {
  BrainActionError,
  brainActionOutcomeUnknown,
  pendingBrainAction,
} from '@/settings/root/brain-action';
import {
  type BrainTrash,
  type BrainTrashEmptyAnswer,
  type BrainTrashEntry,
  type BrainTrashRestoreAnswer,
  brainTrashKey,
  deleteBrainTrashEntry,
  emptyBrainTrash,
  restoreBrainTrashEntry,
  type UnreadableTrashEntry,
  useBrainTrashChanges,
  withoutTrashEntry,
} from '@/settings/root/brain-trash';
import { useKnownSettingsPlace, useSettingsPlace } from '@/settings/root/settings-root';
import { useBrainAction } from '@/settings/root/use-brain-action';
import { useBrainTrash } from '@/settings/root/use-brain-trash';
import type { SettingsSectionProblem } from './BrainGeneralSection';
import { BrainTrashPlaceholder } from './BrainSectionPlaceholders';

type ShownKind = 'folder' | 'page' | 'attachment' | 'skill' | 'file';

const KIND_ICONS: Readonly<Record<ShownKind, LucideIcon>> = {
  folder: FolderIcon,
  page: FileTextIcon,
  attachment: ImageIcon,
  skill: SparklesIcon,
  file: FileIcon,
};

interface ShownEntry {
  readonly entry: BrainTrashEntry;
  readonly name: string;
  readonly folder: string;
  readonly kind: ShownKind;
}

function lastSegment(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function folderOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

function shownKind(entry: BrainTrashEntry): ShownKind {
  switch (entry.kind) {
    case 'document':
      return 'page';
    case 'asset':
      return 'attachment';
    case 'folder':
      return locateServedSkillPath(`${entry.path}/SKILL.md`)?.rel === 'SKILL.md'
        ? 'skill'
        : 'folder';
    case 'unknown':
      return 'file';
  }
}

function shownEntries(entries: BrainTrash['items']): (ShownEntry | UnreadableTrashEntry)[] {
  return entries.map((entry) =>
    entry.kind === 'unreadable'
      ? entry
      : {
          entry,
          name: lastSegment(entry.path),
          folder: folderOf(entry.path),
          kind: shownKind(entry),
        },
  );
}

const ENDING_REFUSALS = [
  'trash_entry_stale',
  'already_exists',
  'reserved_name',
] as const satisfies readonly OperationRefusalReason[];

const EXPLAINED_RESTORE_REFUSALS = [
  ...ENDING_REFUSALS,
  'parent_deleted',
] as const satisfies readonly OperationRefusalReason[];

type ExplainedRestoreRefusal = (typeof EXPLAINED_RESTORE_REFUSALS)[number];

function explainedRestoreRefusal(error: BrainActionError): ExplainedRestoreRefusal | undefined {
  return EXPLAINED_RESTORE_REFUSALS.find((candidate) => candidate === error.refusal);
}

function endsTrashEntry(error: Error): boolean {
  if (!(error instanceof BrainActionError)) return false;
  return (
    error.failure.kind === 'misaddressed' ||
    ENDING_REFUSALS.some((candidate) => candidate === error.refusal)
  );
}

function isMisaddressed(error: Error): boolean {
  return error instanceof BrainActionError && error.failure.kind === 'misaddressed';
}

function trashItemCount(entries: readonly ShownEntry[]): number {
  return entries.reduce((total, shown) => total + Math.max(shown.entry.fileCount, 1), 0);
}

export interface BrainTrashSectionProps {
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
}

export function BrainTrashSection({ unavailable }: BrainTrashSectionProps) {
  const { t } = useLingui();
  const trash = useBrainTrash();
  const allows = useBrainTrashChanges();
  const place = useKnownSettingsPlace();
  const restoring = usePendingActionInputs(
    place === null ? null : pendingBrainAction(place, restoreBrainTrashEntry, brainTrashKey(place)),
  ).map((restore) => restore.entryId);
  const title = useRef<HTMLHeadingElement>(null);
  const removalFocus = useRowRemovalFocus(
    (neighbor) => neighbor?.querySelector<HTMLElement>('[tabindex="-1"]') ?? title.current,
  );
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const deleting = useConfirmationRequest<ShownEntry>();
  const emptying = useConfirmationRequest<TrashToEmpty>();
  const emptyTrigger = useRef<HTMLButtonElement>(null);
  if (trash.data === undefined && trash.isError)
    return unavailable({ retry: () => void trash.refetch() });
  if (trash.data === undefined) return <BrainTrashPlaceholder />;
  const { retentionDays } = trash.data;
  const offersChanges = allows('brains.trash.restore') && allows('brains.trash.delete');
  const entries = shownEntries(
    trash.data.items.filter(
      (entry) => entry.kind === 'unreadable' || !restoring.includes(entry.id),
    ),
  );
  const allReadable = entries.every((shown) => shown.kind !== 'unreadable');
  const canEmpty = entries.length > 0 && allows('brains.trash.empty') && allReadable;
  return (
    <SettingsSectionLayout
      entry="trash.deleted"
      searchUnit="whole"
      titleRef={title}
      description={t`${plural(retentionDays, {
        one: 'Items in the trash will be permanently deleted after # day.',
        other: 'Items in the trash will be permanently deleted after # days.',
      })}`}
      action={
        canEmpty ? (
          <Button
            ref={emptyTrigger}
            variant="destructive"
            size="sm"
            onClick={() =>
              emptying.ask(
                {
                  listedEntryIds: entries.map((shown) => shown.entry.id),
                  itemCount: trashItemCount(entries),
                },
                emptyTrigger.current,
              )
            }
          >
            <Trans>Empty trash</Trans>
          </Button>
        ) : undefined
      }
    >
      {entries.length === 0 ? (
        <SettingsEmpty
          icon={Trash2Icon}
          title={<Trans>Nothing in the trash</Trans>}
          description={<Trans>Deleted pages, folders, attachments and skills show up here.</Trans>}
        />
      ) : (
        <TrashTable
          entries={entries}
          now={trash.dataUpdatedAt}
          offersChanges={offersChanges}
          removalFocus={removalFocus}
          triggers={triggers}
          askDelete={deleting.ask}
        />
      )}
      {deleting.request === null ? null : (
        <DeleteConfirmation
          key={deleting.request.attempt}
          request={deleting.request}
          title={title}
          close={deleting.close}
          settle={deleting.settle}
        />
      )}
      {emptying.request === null ? null : (
        <EmptyConfirmation
          key={emptying.request.attempt}
          request={emptying.request}
          actionable={allReadable}
          title={title}
          close={emptying.close}
          settle={emptying.settle}
        />
      )}
    </SettingsSectionLayout>
  );
}

function TrashTable({
  entries,
  now,
  offersChanges,
  removalFocus,
  triggers,
  askDelete,
}: {
  readonly entries: readonly (ShownEntry | UnreadableTrashEntry)[];
  readonly now: number;
  readonly offersChanges: boolean;
  readonly removalFocus: RowRemovalFocus;
  readonly triggers: RefObject<Map<string, HTMLButtonElement>>;
  readonly askDelete: (shown: ShownEntry, trigger: HTMLElement | null) => void;
}) {
  return (
    <SettingsTable caption={<Trans>Trash</Trans>}>
      <SettingsTableHeader>
        <SettingsTableHead className="w-full min-w-40">
          <Trans>Name</Trans>
        </SettingsTableHead>
        <SettingsTableHead>
          <Trans>Deleted</Trans>
        </SettingsTableHead>
        <SettingsTableHead className="hidden text-end sm:table-cell">
          <Trans>Size</Trans>
        </SettingsTableHead>
        {offersChanges ? (
          <SettingsTableActionsHead>
            <Trans>Actions</Trans>
          </SettingsTableActionsHead>
        ) : null}
      </SettingsTableHeader>
      <TableBody>
        {entries.map((shown) =>
          shown.kind === 'unreadable' ? (
            <TableRow key={`unreadable-${shown.position}`} noHover>
              <TableCell colSpan={offersChanges ? 4 : 3} className="whitespace-normal">
                {unreadableAnswerGuidance()}
              </TableCell>
            </TableRow>
          ) : (
            <TrashRow
              key={`entry-${shown.entry.id}`}
              shown={shown}
              now={now}
              offersChanges={offersChanges}
              removalFocus={removalFocus}
              deleteRef={(element) => {
                if (element === null) triggers.current.delete(shown.entry.id);
                else triggers.current.set(shown.entry.id, element);
              }}
              onDelete={() => askDelete(shown, triggers.current.get(shown.entry.id) ?? null)}
            />
          ),
        )}
      </TableBody>
    </SettingsTable>
  );
}

function TrashRow({
  shown,
  now,
  offersChanges,
  removalFocus,
  deleteRef,
  onDelete,
}: {
  readonly shown: ShownEntry;
  readonly now: number;
  readonly offersChanges: boolean;
  readonly removalFocus: RowRemovalFocus;
  readonly deleteRef: (element: HTMLButtonElement | null) => void;
  readonly onDelete: () => void;
}) {
  const { t, i18n } = useLingui();
  const { entry, name, folder, kind } = shown;
  const Icon = KIND_ICONS[kind];
  const restore = useRestore(shown, removalFocus.rowReturns);
  const kindLabels: Record<ShownKind, string> = {
    folder: t`Folder`,
    page: t`Page`,
    attachment: t`Attachment`,
    skill: t`Skill`,
    file: t`File`,
  };
  const kindLabel = kindLabels[kind];
  return (
    <TableRow ref={removalFocus.rowRef(entry.id, null)} noHover>
      <TableCell className="max-w-0 min-w-40">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
            <Icon className="size-4" aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <span
              tabIndex={-1}
              className="block truncate rounded-sm focus-visible:outline-hidden focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              {renderEntityName(name)}
              {(kind === 'folder' && entry.fileCount > 0) ||
              (kind === 'file' && entry.fileCount > 1) ? (
                <span className="text-muted-foreground text-xs">
                  {' · '}
                  {t`${plural(entry.fileCount, { one: '# item', other: '# items' })}`}
                </span>
              ) : null}
            </span>
            <span className="block truncate text-muted-foreground text-xs" title={entry.path}>
              {folder === ''
                ? kindLabel
                : renderLocalizedMessage(msg({ message: '{kindLabel} · from {folder}/' }), {
                    kindLabel,
                    folder: renderEntityName(folder),
                  })}
            </span>
          </div>
        </div>
      </TableCell>
      <TableCell>
        <time
          className="whitespace-nowrap text-muted-foreground"
          dateTime={entry.deletedAt}
          title={absoluteTime(entry.deletedAt, i18n.locale, 'longDateTime', now) ?? undefined}
        >
          {formatRelativeTimeAt(entry.deletedAt, now, i18n.locale)}
        </time>
      </TableCell>
      <TableCell className="hidden sm:table-cell">
        {entry.bytes === null ? (
          <span className="sr-only">{t`Size not available`}</span>
        ) : (
          <span className="block whitespace-nowrap text-end text-muted-foreground tabular-nums">
            {formatLocalizedDecimalByteSize(entry.bytes)}
          </span>
        )}
      </TableCell>
      {offersChanges ? (
        <TableCell
          // oxlint-disable-next-line shadcn/no-restyle -- The actions column holds icon buttons, so its cell is compact to keep the row height. TableCell has no compact variant yet.
          className="py-1.5 pe-2 text-end"
        >
          <div className="inline-flex items-center gap-1">
            <Tooltip>
              <TooltipTrigger
                aria-label={t`Restore ${name}`}
                render={
                  <Button
                    ref={removalFocus.returnRef(entry.id)}
                    variant="ghost"
                    size="icon-sm"
                    disabled={restore.isPending}
                    focusableWhenDisabled
                    onClick={(event) => {
                      if (event.detail > 1) return;
                      restore.mutate({ entryId: entry.id });
                    }}
                  />
                }
              >
                <RotateCcwIcon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>
                <Trans>Restore</Trans>
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger
                aria-label={t`Permanently delete ${name}`}
                render={
                  <Button
                    ref={deleteRef}
                    variant="ghost"
                    size="icon-sm"
                    disabled={restore.isPending}
                    focusableWhenDisabled
                    onClick={onDelete}
                  />
                }
              >
                <Trash2Icon aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>
                <Trans>Permanently delete</Trans>
              </TooltipContent>
            </Tooltip>
          </div>
        </TableCell>
      ) : null}
    </TableRow>
  );
}

interface RestoreFailureToast {
  readonly tone: 'error' | 'warning' | 'info';
  readonly title: ReactNode;
  readonly description?: ReactNode;
}

function useRestoreFailure(shown: ShownEntry) {
  const { t } = useLingui();
  const { name, kind } = shown;
  return (error: Error): RestoreFailureToast | null => {
    const tryAgain = {
      tone: 'error',
      title: renderLocalizedMessage(msg({ message: "Couldn't restore {name}. Try again." }), {
        name: renderEntityName(name),
      }),
    } as const;
    const paused = folderSyncPausedMessage(error);
    if (paused !== undefined)
      return {
        tone: 'error',
        title: renderLocalizedMessage(msg({ message: "Couldn't restore {name}" }), {
          name: renderEntityName(name),
        }),
        description: paused,
      };
    if (!(error instanceof BrainActionError)) return tryAgain;
    const refusal = explainedRestoreRefusal(error);
    if (refusal !== undefined) {
      const title = renderLocalizedMessage(msg({ message: "Couldn't restore {name}" }), {
        name: renderEntityName(name),
      });
      switch (refusal) {
        case 'already_exists':
          return {
            tone: 'error',
            title,
            description:
              kind === 'skill'
                ? renderLocalizedMessage(
                    msg({
                      message:
                        'A skill named {name} already exists. Rename or delete it, then restore again.',
                    }),
                    { name: renderEntityName(name) },
                  )
                : t`Every name it could come back under is taken.`,
          };
        case 'parent_deleted':
          return {
            tone: 'error',
            title,
            description: t`The folder it was deleted from is no longer there. Bring that folder back, then restore again.`,
          };
        case 'trash_entry_stale':
          return { tone: 'error', title, description: t`It changed since this list loaded.` };
        case 'reserved_name':
          return {
            tone: 'error',
            title,
            description: t`It would come back as a credentials file, which the brain doesn't store.`,
          };
      }
    }
    const reason = restoreRefusalReason(error.cause);
    if (reason !== undefined)
      return {
        tone: 'error',
        title: renderLocalizedMessage(msg({ message: "Couldn't restore {name}" }), {
          name: renderEntityName(name),
        }),
        description: refusalSentence(reason),
      };
    switch (error.failure.kind) {
      case 'superseded':
        return null;
      case 'hidden':
        return { tone: 'info', title: t`This brain is no longer available.` };
      case 'refused':
        return {
          tone: 'error',
          title: renderLocalizedMessage(msg({ message: "Couldn't restore {name}" }), {
            name: renderEntityName(name),
          }),
          description: t`You can't restore items in this brain.`,
        };
      case 'misaddressed':
        return {
          tone: 'error',
          title: renderLocalizedMessage(msg({ message: "Couldn't restore {name}" }), {
            name: renderEntityName(name),
          }),
          description: t`It's no longer in the trash.`,
        };
      case 'unanswered':
      case 'unconfirmed':
        return {
          tone: 'warning',
          title: renderLocalizedMessage(msg({ message: 'There was a problem restoring {name}' }), {
            name: renderEntityName(name),
          }),
          description: t`Reload the page to check whether it was restored.`,
        };
      case 'declined':
      case 'busy':
      case 'failed':
        return tryAgain;
    }
  };
}

function useRestore(shown: ShownEntry, rowReturns: (entryId: string) => void) {
  const { t } = useLingui();
  const { name, entry } = shown;
  const restoreFailure = useRestoreFailure(shown);
  const client = useQueryClient();
  const trashKey = brainTrashKey(useSettingsPlace());
  const restored = (answer: BrainTrashRestoreAnswer | undefined) => {
    forgetTrashEntry(entry.id);
    if (answer?.filesMissing === true) {
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'Restored {name}' }), {
          name: renderEntityName(name),
        }),
        tone: 'warning',
        description: t`Some of its files were no longer in the trash.`,
      });
      return;
    }
    const landedAt = answer?.restoredPath ?? entry.path;
    if (landedAt === entry.path) {
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'Restored {name}' }), {
          name: renderEntityName(name),
        }),
        tone: 'success',
      });
      return;
    }
    const restoredName = lastSegment(landedAt);
    const restoredFolder = folderOf(landedAt);
    if (restoredFolder === folderOf(entry.path)) {
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'Restored {name} as {restoredName}' }), {
          name: renderEntityName(name),
          restoredName: renderEntityName(restoredName),
        }),
        tone: 'success',
        description: renderLocalizedMessage(
          msg({ message: 'The name {name} was already taken.' }),
          { name: renderEntityName(name) },
        ),
      });
      return;
    }
    toast.show({
      title:
        restoredFolder === ''
          ? renderLocalizedMessage(msg({ message: 'Restored {name} to the top level' }), {
              name: renderEntityName(name),
            })
          : renderLocalizedMessage(msg({ message: 'Restored {name} to {restoredFolder}' }), {
              restoredFolder: renderFilePath(`${restoredFolder}/`),
              name: renderEntityName(name),
            }),
      tone: 'success',
      description: t`The folder it was deleted from is no longer there.`,
    });
  };
  const failed = async (error: Error) => {
    if (endsTrashEntry(error)) forgetTrashEntry(entry.id);
    if (isMisaddressed(error))
      await patchCachedReads<BrainTrash>(client, trashKey, (trash) =>
        withoutTrashEntry(trash, entry.id),
      );
    else if (!brainActionOutcomeUnknown(error)) rowReturns(entry.id);
    const shownFailure = restoreFailure(error);
    if (shownFailure === null) return;
    toast.show(shownFailure);
  };
  return useBrainAction(restoreBrainTrashEntry, { onSuccess: restored, onError: failed });
}

function useDeleteFailure(name: string) {
  const { t } = useLingui();
  return (error: unknown): ProseMessage | null => {
    if (!(error instanceof BrainActionError))
      return namedMessage(msg({ message: "Couldn't permanently delete {name}. Try again." }), {
        name,
      });
    switch (error.failure.kind) {
      case 'superseded':
      case 'hidden':
        return null;
      case 'refused':
        return t`You can't delete items in this brain's trash.`;
      case 'misaddressed':
        return namedMessage(msg({ message: '{name} is no longer in the trash.' }), { name });
      case 'unanswered':
      case 'unconfirmed':
        return namedMessage(
          msg({ message: "It isn't clear whether {name} was deleted. Reload the page to check." }),
          { name },
        );
      case 'declined':
        return error.refusal === 'trash_entry_stale'
          ? namedMessage(
              msg({
                message: "Couldn't permanently delete {name}. It changed since this list loaded.",
              }),
              { name },
            )
          : namedMessage(msg({ message: "Couldn't permanently delete {name}. Try again." }), {
              name,
            });
      case 'busy':
      case 'failed':
        return namedMessage(msg({ message: "Couldn't permanently delete {name}. Try again." }), {
          name,
        });
    }
  };
}

function DeleteConfirmation({
  request,
  title,
  close,
  settle,
}: {
  readonly request: ConfirmationRequest<ShownEntry>;
  readonly title: RefObject<HTMLHeadingElement | null>;
  readonly close: () => void;
  readonly settle: () => void;
}) {
  const { t } = useLingui();
  const { name, entry, kind } = request.target;
  const failureMessage = useDeleteFailure(name);
  const endedFiles = useEndedEntryFiles();
  const remove = useBrainAction(deleteBrainTrashEntry, {
    onSuccess: () => {
      forgetTrashEntry(entry.id);
      toast.show({
        title: renderLocalizedMessage(msg({ message: '{name} permanently deleted' }), {
          name: renderEntityName(name),
        }),
        tone: 'success',
      });
      settle();
    },
    onError: (error) => {
      if (endsTrashEntry(error)) forgetTrashEntry(entry.id);
      if (!(error instanceof BrainActionError) || error.failure.kind !== 'hidden') return;
      toast.show({ title: t`This brain is no longer available.`, tone: 'info' });
      close();
    },
  });
  const itemCount = entry.fileCount;
  const folderDescription = (): string => {
    switch (endedFiles) {
      case 'kept-elsewhere':
        return t`${plural(itemCount, {
          one: 'This folder and the # item in it will be permanently deleted. You can’t restore them after this.',
          other:
            'This folder and the # items in it will be permanently deleted. You can’t restore them after this.',
        })}`;
      case 'all-deleted':
        return t`${plural(itemCount, {
          one: 'This folder and the # item in it will be permanently deleted. You can’t restore them after this. Pages and files are deleted for good.',
          other:
            'This folder and the # items in it will be permanently deleted. You can’t restore them after this. Pages and files are deleted for good.',
        })}`;
      case 'files-to-system-trash':
        return t`${plural(itemCount, {
          one: 'This folder and the # item in it will be permanently deleted. You can’t restore them after this. Pages are deleted for good. Files go to your system Trash where available; otherwise they’re deleted.',
          other:
            'This folder and the # items in it will be permanently deleted. You can’t restore them after this. Pages are deleted for good. Files go to your system Trash where available; otherwise they’re deleted.',
        })}`;
    }
  };
  const heldItemsDescription = (): string => {
    switch (endedFiles) {
      case 'kept-elsewhere':
        return t`${plural(itemCount, {
          one: 'This # item will be permanently deleted. You can’t restore it after this.',
          other: 'These # items will be permanently deleted. You can’t restore them after this.',
        })}`;
      case 'all-deleted':
        return t`${plural(itemCount, {
          one: 'This # item will be permanently deleted. You can’t restore it after this. Pages and files are deleted for good.',
          other:
            'These # items will be permanently deleted. You can’t restore them after this. Pages and files are deleted for good.',
        })}`;
      case 'files-to-system-trash':
        return t`${plural(itemCount, {
          one: 'This # item will be permanently deleted. You can’t restore it after this. Pages are deleted for good. Files go to your system Trash where available; otherwise they’re deleted.',
          other:
            'These # items will be permanently deleted. You can’t restore them after this. Pages are deleted for good. Files go to your system Trash where available; otherwise they’re deleted.',
        })}`;
    }
  };
  const itemDescription = () => {
    switch (endedFiles) {
      case 'kept-elsewhere':
        return renderLocalizedMessage(
          msg({
            message: '{name} will be permanently deleted. You can\u2019t restore it after this.',
          }),
          { name: renderEntityName(name) },
        );
      case 'all-deleted':
        return renderLocalizedMessage(
          msg({
            message:
              '{name} will be permanently deleted. You can\u2019t restore it after this. Pages and files are deleted for good.',
          }),
          { name: renderEntityName(name) },
        );
      case 'files-to-system-trash':
        return renderLocalizedMessage(
          msg({
            message:
              '{name} will be permanently deleted. You can\u2019t restore it after this. Pages are deleted for good. Files go to your system Trash where available; otherwise they\u2019re deleted.',
          }),
          { name: renderEntityName(name) },
        );
    }
  };
  const description = (): ReactNode => {
    if ((kind === 'folder' || kind === 'skill') && itemCount > 0) return folderDescription();
    if (kind === 'file' && itemCount > 1) return heldItemsDescription();
    return itemDescription();
  };
  return (
    <ConfirmationDialog
      open={request.open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={renderLocalizedMessage(msg({ message: 'Permanently delete {name}?' }), {
        name: renderEntityName(name),
      })}
      description={description()}
      action={t`Permanently delete`}
      pendingAction={t`Deleting`}
      destructive
      pending={remove.isPending}
      failure={remove.isError ? failureMessage(remove.error) : null}
      onConfirm={() => remove.mutate({ entryId: entry.id })}
      finalFocus={() => confirmationReturnFocus(request, title.current)}
    />
  );
}

function viewerOnWindows(): boolean {
  const platform = typeof window === 'undefined' ? undefined : window.okDesktop?.platform;
  if (platform !== undefined) return platform === 'win32';
  return typeof navigator !== 'undefined' && navigator.platform.startsWith('Win');
}

type EndedEntryFiles = 'kept-elsewhere' | 'all-deleted' | 'files-to-system-trash';

function useEndedEntryFiles(): EndedEntryFiles {
  const localTrash = useKnownSettingsPlace()?.brain.host === 'device';
  if (!localTrash) return 'kept-elsewhere';
  return viewerOnWindows() ? 'all-deleted' : 'files-to-system-trash';
}

function useEmptyFailure() {
  const { t } = useLingui();
  return (error: unknown): string | null => {
    if (!(error instanceof BrainActionError)) return t`Couldn't empty the trash. Try again.`;
    switch (error.failure.kind) {
      case 'superseded':
      case 'hidden':
        return null;
      case 'refused':
        return t`You can't empty this brain's trash.`;
      case 'unanswered':
      case 'unconfirmed':
        return t`It isn't clear whether the trash was emptied. Reload the page to check.`;
      case 'misaddressed':
      case 'busy':
      case 'declined':
      case 'failed':
        return t`Couldn't empty the trash. Try again.`;
    }
  };
}

interface TrashToEmpty {
  readonly listedEntryIds: readonly string[];
  readonly itemCount: number;
}

function EmptyConfirmation({
  request,
  actionable,
  title,
  close,
  settle,
}: {
  readonly request: ConfirmationRequest<TrashToEmpty>;
  readonly actionable: boolean;
  readonly title: RefObject<HTMLHeadingElement | null>;
  readonly close: () => void;
  readonly settle: () => void;
}) {
  const { t } = useLingui();
  const { listedEntryIds, itemCount } = request.target;
  const failureMessage = useEmptyFailure();
  const endedFiles = useEndedEntryFiles();
  const empty = useBrainAction(emptyBrainTrash, {
    onSuccess: (answer: BrainTrashEmptyAnswer | undefined) => {
      if (answer !== undefined && answer.failed > 0) {
        toast.show({
          title: t`Some items couldn't be deleted`,
          tone: 'warning',
          description: t`They're still in the trash. Try again.`,
        });
        close();
        return;
      }
      forgetEveryTrashEntry();
      toast.show({ title: t`Trash emptied`, tone: 'success' });
      settle();
    },
    onError: (error) => {
      if (!(error instanceof BrainActionError) || error.failure.kind !== 'hidden') return;
      toast.show({ title: t`This brain is no longer available.`, tone: 'info' });
      close();
    },
  });
  const unconfirmedAndStale = request.open && !actionable && empty.isIdle;
  useEffect(() => {
    if (unconfirmedAndStale) close();
  }, [unconfirmedAndStale, close]);
  const description = (): string => {
    switch (endedFiles) {
      case 'kept-elsewhere':
        return t`${plural(itemCount, {
          one: 'The item in the trash will be permanently deleted. You can’t restore it after this.',
          other: 'All # items will be permanently deleted. You can’t restore them after this.',
        })}`;
      case 'all-deleted':
        return t`${plural(itemCount, {
          one: 'The item in the trash will be permanently deleted. You can’t restore it after this. Pages and files are deleted for good.',
          other:
            'All # items will be permanently deleted. You can’t restore them after this. Pages and files are deleted for good.',
        })}`;
      case 'files-to-system-trash':
        return t`${plural(itemCount, {
          one: 'The item in the trash will be permanently deleted. You can’t restore it after this. Pages are deleted for good. Files go to your system Trash where available; otherwise they’re deleted.',
          other:
            'All # items will be permanently deleted. You can’t restore them after this. Pages are deleted for good. Files go to your system Trash where available; otherwise they’re deleted.',
        })}`;
    }
  };
  return (
    <ConfirmationDialog
      open={request.open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={t`Empty the trash?`}
      description={description()}
      action={t`Empty trash`}
      pendingAction={t`Emptying`}
      available={actionable}
      destructive
      pending={empty.isPending}
      failure={empty.isError ? failureMessage(empty.error) : null}
      onConfirm={() => empty.mutate({ listedEntryIds })}
      finalFocus={() => confirmationReturnFocus(request, title.current)}
    />
  );
}
