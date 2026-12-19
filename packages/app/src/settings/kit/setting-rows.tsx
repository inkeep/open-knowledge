import { can } from '@inkeep/openknowledge-core/public-api';
import {
  classifySettingSource,
  type SettingReading,
  settingNestedForm,
} from '@inkeep/openknowledge-core/settings';
import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useState } from 'react';
import type { FieldPathByValue, FieldValues } from 'react-hook-form';
import { isDesktopPage } from '@/lib/brain-capabilities';
import type { SettingsConfirmation } from '@/lib/data/settings-write';
import { isolatePath } from '@/lib/path-utils';
import type { SettingChange, SettingName, SettingValue } from '@/settings/root/setting-names';
import { useSetting } from '@/settings/root/use-setting';
import {
  SettingsSearchAbsent,
  SettingsSearchLoading,
  SettingsSearchRow,
  useSettingsEntryText,
} from '@/settings/search/settings-search';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';
import { settingRowWrite, useSavedCheck } from './settings-row-write';
import { useSettingsSection } from './settings-section';
import { NO_PICK, type SettingsSelectOption, SettingsSelectRowBody } from './settings-select-row';
import { SettingsSwitchRowBody } from './settings-switch-row';
import {
  SettingsTextEditRowBody,
  type SettingsTextEditRowBodyProps,
} from './settings-text-edit-row';
import {
  BlockedSettingNote,
  settingFileRepairMessage,
  UnusableSettingNote,
} from './unusable-setting-note';

const UNUSABLE_PICK = 'stored-value-not-in-use';

export function settingPick<Value>(
  entry: SettingReading<Value> | undefined,
  defaultPick: string,
  pick: (value: Value) => string,
): string {
  if (entry === undefined) return defaultPick;
  const source = classifySettingSource(entry.source);
  if (source === 'default') return defaultPick;
  return source === 'chosen' ? pick(entry.value) : UNUSABLE_PICK;
}

export function settingFieldPick(
  handle: { readonly unrecognized: unknown; readonly entry: unknown },
  pick: string,
): string {
  return handle.unrecognized !== undefined && handle.entry === undefined ? NO_PICK : pick;
}

export function useSettingNote(
  setting: SettingName,
  entry: SettingReading<unknown> | undefined,
  label: string,
  onReset?: () => void,
): ReactNode {
  const { t } = useLingui();
  if (entry?.problem !== undefined)
    return <BlockedSettingNote place={entry.problem} unusable={entry.source === 'unusable'} />;
  if (entry?.source === 'unusable')
    return (
      <UnusableSettingNote
        label={label}
        onReset={can(entry.capabilities, 'change') ? onReset : undefined}
      />
    );
  if (entry?.source === 'misplaced') {
    const nested = settingNestedForm(setting);
    return t`${setting} is written as one key, so it isn't read. Write it nested instead: ${nested}`;
  }
  return undefined;
}

export interface SettingSelectRowProps<TValues extends FieldValues, N extends SettingName> {
  readonly setting: N;
  readonly name: FieldPathByValue<TValues, string>;
  readonly entry: SettingsSearchEntryId;
  readonly description?: string;
  readonly options: readonly SettingsSelectOption[];
  readonly defaultOption?: SettingsSelectOption;
  readonly unlisted?: SettingsSelectOption;
  readonly intent: (picked: string) => SettingChange<N>;
  readonly onPick?: (pick: { readonly from: string; readonly to: string }) => void;
  readonly confirmation?: (picked: string) => SettingsConfirmation;
}

export function SettingUnanswered({
  handle,
}: {
  readonly handle: { readonly placeAnswered: boolean; readonly readFailed: boolean };
}) {
  return handle.placeAnswered || handle.readFailed ? (
    <SettingsSearchAbsent />
  ) : (
    <SettingsSearchLoading>{null}</SettingsSearchLoading>
  );
}

export function SettingSelectRow<TValues extends FieldValues, N extends SettingName>(
  props: SettingSelectRowProps<TValues, N>,
) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <NamedSelectRow {...props} />
    </SettingsSearchRow>
  );
}

function NamedSelectRow<TValues extends FieldValues, N extends SettingName>({
  setting,
  defaultOption,
  options,
  unlisted,
  ...row
}: SettingSelectRowProps<TValues, N>) {
  const { t } = useLingui();
  const section = useSettingsSection();
  const label = useSettingsEntryText(row.entry).label;
  const handle = useSetting(setting, {
    setting: label,
    location: section.location,
    open: section.open,
  });
  const write = useSavedCheck(settingRowWrite(handle));
  const note = useSettingNote(
    setting,
    defaultOption === undefined ? handle.entry : handle.answeredEntry,
    label,
    defaultOption === undefined ? () => write.commit({ kind: 'reset' }) : undefined,
  );
  const unrecognizedNote = isDesktopPage()
    ? t`This version of OpenKnowledge doesn't recognize the saved value, so the default is in effect. Choose a value, or update OpenKnowledge to use it.`
    : t`This version of OpenKnowledge doesn't recognize the saved value, so the default is in effect. Choose a value, or reload the page to get the latest version.`;
  if (
    handle.answeredEntry === undefined &&
    (handle.unrecognized === undefined || !handle.canChange)
  )
    return <SettingUnanswered handle={handle} />;
  return (
    <SettingsSelectRowBody
      {...row}
      options={defaultOption === undefined ? options : [defaultOption, ...options]}
      unlisted={defaultOption === undefined ? unlisted : { ...defaultOption, value: UNUSABLE_PICK }}
      placeholder={t`Choose a value`}
      note={handle.unrecognized === undefined ? note : unrecognizedNote}
      write={write}
      viewOnly={!handle.canChange}
    />
  );
}

type BooleanSettingName = {
  [N in SettingName]: SettingValue<N> extends boolean ? N : never;
}[SettingName];

export interface SettingSwitchRowProps<TValues extends FieldValues> {
  readonly setting: BooleanSettingName;
  readonly name: FieldPathByValue<TValues, boolean>;
  readonly entry: SettingsSearchEntryId;
  readonly description?: ReactNode;
  readonly badge?: ReactNode;
}

export function SettingSwitchRow<TValues extends FieldValues>(
  props: SettingSwitchRowProps<TValues>,
) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <NamedSwitchRow {...props} />
    </SettingsSearchRow>
  );
}

function NamedSwitchRow<TValues extends FieldValues>({
  setting,
  ...row
}: SettingSwitchRowProps<TValues>) {
  const section = useSettingsSection();
  const label = useSettingsEntryText(row.entry).label;
  const handle = useSetting(setting, {
    setting: label,
    location: section.location,
    open: section.open,
  });
  const write = useSavedCheck(settingRowWrite(handle));
  const note = useSettingNote(setting, handle.entry, label, () => write.commit({ kind: 'reset' }));
  if (handle.answeredEntry === undefined) return <SettingUnanswered handle={handle} />;
  return (
    <SettingsSwitchRowBody
      {...row}
      note={note}
      write={write}
      viewOnly={!handle.canChange}
      intent={(value): SettingChange<BooleanSettingName> => ({ kind: 'set', value })}
    />
  );
}

export interface SettingTextEditRowProps<N extends SettingName>
  extends Omit<
    SettingsTextEditRowBodyProps<SettingChange<N>, void>,
    'write' | 'readOnly' | 'blockedMessage' | 'note' | 'editing' | 'onEditingChange'
  > {
  readonly setting: N;
  readonly sourceNote?: 'here' | 'on-companion-row';
}

export function SettingTextEditRow<N extends SettingName>(props: SettingTextEditRowProps<N>) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <NamedTextEditRow {...props} />
    </SettingsSearchRow>
  );
}

function NamedTextEditRow<N extends SettingName>({
  setting,
  sourceNote = 'here',
  ...row
}: SettingTextEditRowProps<N>) {
  const section = useSettingsSection();
  const [editing, setEditing] = useState(false);
  const { i18n } = useLingui();
  const label = useSettingsEntryText(row.entry).label;
  const handle = useSetting(setting, {
    setting: label,
    location: section.location,
    open: section.open,
    failureInPlace: editing,
  });
  const note = useSettingNote(setting, handle.entry, label, () => handle.reset());
  if (handle.answeredEntry === undefined) {
    if (editing) setEditing(false);
    return <SettingUnanswered handle={handle} />;
  }
  const place = handle.answeredEntry.problem;
  return (
    <SettingsTextEditRowBody
      {...row}
      note={sourceNote === 'here' ? note : undefined}
      blockedMessage={
        place === undefined
          ? undefined
          : i18n._(settingFileRepairMessage({ ...place, file: isolatePath(place.file) }))
      }
      editing={editing}
      onEditingChange={setEditing}
      write={settingRowWrite(handle)}
      readOnly={!handle.canChange}
    />
  );
}
