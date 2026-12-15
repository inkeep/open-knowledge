import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useRef } from 'react';
import type { FieldPathByValue, FieldValues } from 'react-hook-form';
import { Field, FieldLabel } from '@/components/ui/base-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import type { SettingsScope } from '@/lib/data/settings-keys';
import type { SettingsConfirmation } from '@/lib/data/settings-write';
import { SettingsSearchRow, useSettingsEntryText } from '@/settings/search/settings-search';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';
import {
  SettingsActionRow,
  SettingsSearchedText,
  SettingsViewOnlyRow,
} from './settings-action-row';
import type { SettingsBinding } from './settings-binding';
import { commitOnLeaving, useSettingsPick } from './settings-choice-field';
import { SettingsRowControl, SettingsRowDescription, viewOnlyStatus } from './settings-row';
import { SettingsFieldNote } from './settings-row-note';
import { type SettingsRowWrite, useSettingsRowWrite } from './settings-row-write';
import { useSettingsSection } from './settings-section';
import { SettingsViewOnlySwitch } from './settings-view-only-focus';

export const NO_PICK = '';

export interface SettingsSelectOption {
  readonly value: string;
  readonly label: string;
  readonly lang?: string;
}

function OptionText({ option }: { readonly option: SettingsSelectOption }) {
  return option.lang === undefined ? option.label : <span lang={option.lang}>{option.label}</span>;
}

export interface SettingsSelectRowProps<
  TValues extends FieldValues,
  TScope extends SettingsScope,
  TIntent,
  TAnswer,
  TRead,
> {
  readonly name: FieldPathByValue<TValues, string>;
  readonly entry: SettingsSearchEntryId;
  readonly description?: string;
  readonly binding: SettingsBinding<TScope, TIntent, TAnswer, TRead>;
  readonly options: readonly SettingsSelectOption[];
  readonly intent: (value: string) => TIntent;
  readonly onPick?: (pick: { readonly from: string; readonly to: string }) => void;
}

export function SettingsSelectRow<
  TValues extends FieldValues,
  TScope extends SettingsScope,
  TIntent,
  TAnswer,
  TRead,
>({ binding, ...row }: SettingsSelectRowProps<TValues, TScope, TIntent, TAnswer, TRead>) {
  const section = useSettingsSection();
  const write = useSettingsRowWrite(binding, useSettingsEntryText(row.entry).label);
  return <SettingsSelectRowBody {...row} write={write} viewOnly={section.viewOnly} />;
}

export interface SettingsSelectRowBodyProps<TValues extends FieldValues, TIntent, TRead> {
  readonly name: FieldPathByValue<TValues, string>;
  readonly entry: SettingsSearchEntryId;
  readonly description?: string;
  readonly options: readonly SettingsSelectOption[];
  readonly unlisted?: SettingsSelectOption;
  readonly placeholder?: string;
  readonly note?: ReactNode;
  readonly write: SettingsRowWrite<TIntent, TRead>;
  readonly viewOnly: boolean;
  readonly intent: (value: string) => TIntent;
  readonly onPick?: (pick: { readonly from: string; readonly to: string }) => void;
  readonly confirmation?: (picked: string) => SettingsConfirmation;
}

export function SettingsSelectRowBody<TValues extends FieldValues, TIntent, TRead>(
  props: SettingsSelectRowBodyProps<TValues, TIntent, TRead>,
) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <SelectRowBody {...props} />
    </SettingsSearchRow>
  );
}

function SelectRowBody<TValues extends FieldValues, TIntent, TRead>({
  name,
  entry,
  description: givenDescription,
  options,
  unlisted,
  placeholder,
  note,
  write,
  viewOnly,
  intent,
  onPick,
  confirmation,
}: SettingsSelectRowBodyProps<TValues, TIntent, TRead>) {
  const { t } = useLingui();
  const text = useSettingsEntryText(entry);
  const label = text.label;
  const description = givenDescription ?? text.description;
  const list = useRef<HTMLDivElement>(null);
  const optionOf = (value: string) =>
    options.find((option) => option.value === value) ??
    (unlisted?.value === value ? unlisted : undefined);
  const textOf = (value: string) => {
    const option = optionOf(value);
    return option === undefined ? value : <OptionText option={option} />;
  };
  const { value, committed, hold, commitHeld, onBlur, ref, status } = useSettingsPick<
    TValues,
    string,
    TIntent,
    TRead
  >({
    name,
    write,
    viewOnly,
    intent,
    confirmation: (picked) => {
      if (confirmation !== undefined) return confirmation(picked);
      const choice = optionOf(picked)?.label ?? picked;
      return t`${label} set to ${choice}`;
    },
    onCommitted: ({ from, to }) => onPick?.({ from: typeof from === 'string' ? from : '', to }),
  });
  const shown = typeof value === 'string' ? value : '';
  const saved = typeof committed === 'string' ? committed : '';

  return (
    <SettingsViewOnlySwitch
      viewOnly={viewOnly}
      view={
        <SettingsViewOnlyRow
          entry={entry}
          label={label}
          description={description}
          value={textOf(saved)}
          note={note}
          status={viewOnlyStatus(status)}
        />
      }
      editable={
        <Field>
          <SettingsActionRow
            entry={entry}
            action={
              <SettingsRowControl status={status}>
                <Select<string>
                  value={shown}
                  onValueChange={(next, details) => {
                    if (next === null) return;
                    hold(next);
                    if (details.reason === 'item-press') commitHeld();
                  }}
                  onOpenChange={(open, details) => {
                    if (open) return;
                    if (details.reason === 'focus-out' || details.reason === 'outside-press') {
                      commitHeld();
                    }
                  }}
                  inputRef={ref}
                >
                  <SelectTrigger
                    ref={commitOnLeaving(commitHeld, list)}
                    className="w-fit max-w-full min-w-48"
                    onBlur={onBlur}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && commitHeld()) event.preventDefault();
                    }}
                  >
                    <SelectValue placeholder={placeholder}>
                      {shown === NO_PICK && placeholder !== undefined ? null : textOf(shown)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent ref={list}>
                    {options.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        <OptionText option={option} />
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingsRowControl>
            }
          >
            <FieldLabel nativeLabel={false} render={<span />}>
              <SettingsSearchedText>{label}</SettingsSearchedText>
            </FieldLabel>
            {description === undefined ? null : (
              <SettingsRowDescription>{description}</SettingsRowDescription>
            )}
            <SettingsFieldNote>{note}</SettingsFieldNote>
          </SettingsActionRow>
        </Field>
      }
    />
  );
}
