import { type ReactNode, useId } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import {
  SettingsSearchLoading,
  SettingsSearchRow,
  SettingsSearchText,
  useSettingsEntry,
  useSettingsEntryText,
  useSettingsRevealRef,
} from '@/settings/search/settings-search';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';
import {
  SETTINGS_GROUP_CLASS,
  SETTINGS_ROW_BOX_CLASS,
  SETTINGS_ROW_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_TEXT_CLASS,
} from './settings-row-classes';
import { SettingsRowNote } from './settings-row-note';
import { useViewOnlyRowFocus } from './settings-view-only-focus';

export function SettingsActionGroup({ children }: { readonly children: ReactNode }) {
  return <div className={`${SETTINGS_GROUP_CLASS} empty:hidden`}>{children}</div>;
}

export function SettingsActionRow({
  entry,
  children,
  action,
}: {
  readonly entry: SettingsSearchEntryId | null;
  readonly children: ReactNode;
  readonly action: ReactNode;
}) {
  return (
    <SettingsSearchRow entry={entry}>
      <ActionRowFrame action={action}>{children}</ActionRowFrame>
    </SettingsSearchRow>
  );
}

function ActionRowFrame({
  children,
  action,
}: {
  readonly children: ReactNode;
  readonly action: ReactNode;
}) {
  const reveal = useSettingsRevealRef();
  return (
    <div ref={reveal} className={`${SETTINGS_ROW_CLASS} has-[[data-status-below]]:pb-9`}>
      <div className={SETTINGS_ROW_TEXT_CLASS}>{children}</div>
      {action}
    </div>
  );
}

export function SettingsSearchedText({ children }: { readonly children: ReactNode }) {
  return typeof children === 'string' ? <SettingsSearchText text={children} /> : children;
}

function EntryLabel() {
  const entry = useSettingsEntry();
  return entry === null ? null : <EntryLabelText entry={entry} />;
}

function EntryLabelText({ entry }: { readonly entry: SettingsSearchEntryId }) {
  return <SettingsSearchText text={useSettingsEntryText(entry).label} />;
}

function RowDescription({
  id,
  children,
}: {
  readonly id: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <span id={id} className={SETTINGS_ROW_DESCRIPTION_CLASS}>
      <SettingsSearchedText>{children}</SettingsSearchedText>
    </span>
  );
}

function EntryDescription({
  id,
  entry,
}: {
  readonly id: string | undefined;
  readonly entry: SettingsSearchEntryId;
}) {
  const { description } = useSettingsEntryText(entry);
  return description === undefined ? null : <RowDescription id={id}>{description}</RowDescription>;
}

export function SettingsRowLabel({
  id,
  label,
  description,
  descriptionId,
}: {
  readonly descriptionId?: string;
  readonly id?: string;
  readonly label?: ReactNode;
  readonly description?: ReactNode;
}) {
  const entry = useSettingsEntry();
  return (
    <>
      <span id={id} className="text-sm leading-snug font-medium">
        {label === undefined ? (
          <EntryLabel />
        ) : (
          <SettingsSearchedText>{label}</SettingsSearchedText>
        )}
      </span>
      {description !== undefined ? (
        <RowDescription id={descriptionId}>{description}</RowDescription>
      ) : entry === null ? null : (
        <EntryDescription id={descriptionId} entry={entry} />
      )}
    </>
  );
}

export function SettingsRowTruncatedText({ children }: { readonly children: string }) {
  return (
    <span title={children} className="block min-w-0 truncate">
      {children}
    </span>
  );
}

export function SettingsRowValue({
  id,
  children,
}: {
  readonly id?: string;
  readonly children: ReactNode;
}) {
  return (
    <span id={id} className="min-w-0 text-end text-sm text-muted-foreground wrap-anywhere">
      <bdi>{children}</bdi>
    </span>
  );
}

export function SettingsActionRowSkeleton({
  value = 'long',
}: {
  readonly value?: 'long' | 'short';
}) {
  return (
    <SettingsSearchLoading>
      <div className={`flex items-center justify-between gap-4 ${SETTINGS_ROW_BOX_CLASS}`}>
        <Skeleton className="h-4 w-24" />
        <Skeleton className={value === 'long' ? 'h-4 w-40' : 'h-4 w-16'} />
      </div>
    </SettingsSearchLoading>
  );
}

export type SettingsReadOnlyRowProps = (
  | { readonly entry: SettingsSearchEntryId; readonly label?: never }
  | { readonly entry: null; readonly label: ReactNode }
) & {
  readonly description?: ReactNode;
  readonly children: ReactNode;
};

export function SettingsReadOnlyRow({
  entry,
  label,
  description,
  children,
}: SettingsReadOnlyRowProps) {
  return (
    <SettingsActionRow entry={entry} action={<SettingsRowValue>{children}</SettingsRowValue>}>
      <SettingsRowLabel label={label} description={description} />
    </SettingsActionRow>
  );
}

interface ViewOnlyRowProps {
  readonly label?: ReactNode;
  readonly description?: ReactNode;
  readonly value: ReactNode;
  readonly note?: ReactNode;
  readonly status?: (id: string) => ReactNode;
}

export function SettingsViewOnlyRow({
  entry,
  ...row
}: ViewOnlyRowProps & { readonly entry: SettingsSearchEntryId | null }) {
  return (
    <SettingsSearchRow entry={entry}>
      <ViewOnlyRow {...row} />
    </SettingsSearchRow>
  );
}

function ViewOnlyRow({ label, description, value, note, status }: ViewOnlyRowProps) {
  const focusRow = useViewOnlyRowFocus();
  const labelId = useId();
  const valueId = useId();
  const noteId = useId();
  const statusId = useId();
  const describedBy = [
    valueId,
    note === undefined ? null : noteId,
    status === undefined ? null : statusId,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    // biome-ignore lint/a11y/useSemanticElements: a <fieldset> groups form controls and draws form chrome, while this row holds a value the reader cannot change and takes focus when its control goes away.
    <div
      ref={focusRow}
      role="group"
      tabIndex={-1}
      aria-labelledby={labelId}
      aria-describedby={describedBy}
      className="focus-visible:rounded-md focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-hidden"
    >
      <SettingsActionRow
        entry={null}
        action={
          <div className="flex min-w-0 flex-col items-stretch gap-1 text-end">
            <SettingsRowValue id={valueId}>{value}</SettingsRowValue>
            {status?.(statusId)}
          </div>
        }
      >
        <SettingsRowLabel id={labelId} label={label} description={description} />
        {note === undefined ? null : <SettingsRowNote id={noteId}>{note}</SettingsRowNote>}
      </SettingsActionRow>
    </div>
  );
}
