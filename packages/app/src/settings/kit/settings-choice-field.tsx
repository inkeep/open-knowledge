import type { BaseUIEvent } from '@base-ui/react/types';
import { useLingui } from '@lingui/react/macro';
import { Check } from 'lucide-react';
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useRef,
} from 'react';
import {
  type FieldPathByValue,
  type FieldValues,
  get,
  useController,
  useFormContext,
  useFormState,
} from 'react-hook-form';
import { FieldDescription, FieldItem } from '@/components/ui/base-field';
import {
  CardRadioGroup,
  CardRadioItem,
  SegmentedRadioGroup,
  SegmentedRadioItem,
} from '@/components/ui/base-radio-group';
import type { SettingsScope } from '@/lib/data/settings-keys';
import type { SettingsConfirmation } from '@/lib/data/settings-write';
import { SettingsSearchRow, useSettingsEntryText } from '@/settings/search/settings-search';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';
import { acknowledgeSetting, type SettingsBinding } from './settings-binding';
import { SettingsFieldRow } from './settings-row';
import { SettingsRowNote } from './settings-row-note';
import {
  type SettingsFieldStatus,
  type SettingsRowWrite,
  useSettingsRowWrite,
} from './settings-row-write';
import { useSettingsSection } from './settings-section';

export interface SettingsChoice {
  readonly value: string;
  readonly label: string;
  readonly lang?: string;
  readonly icon?: ReactNode;
  readonly preview?: ReactNode;
  readonly caption?: ReactNode;
  readonly note?: ReactNode;
  readonly description?: string | null;
}

type SettingsChoicePresentation = 'segmented' | 'cards';

export interface SettingsChoiceFieldProps<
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
  readonly choices: readonly SettingsChoice[];
  readonly intent: (value: string) => TIntent;
  readonly presentation?: SettingsChoicePresentation;
}

interface SettingsPick<TValue> {
  readonly value: unknown;
  readonly committed: unknown;
  readonly pick: (next: TValue) => void;
  readonly hold: (next: TValue) => void;
  readonly commitHeld: () => boolean;
  readonly onBlur: () => void;
  readonly ref: (element: HTMLElement | null) => void;
  readonly status: SettingsFieldStatus;
}

export function useSettingsPick<TValues extends FieldValues, TValue, TIntent, TRead>({
  name,
  write,
  viewOnly,
  intent,
  confirmation,
  onCommitted,
}: {
  readonly name: FieldPathByValue<TValues, TValue>;
  readonly write: SettingsRowWrite<TIntent, TRead>;
  readonly viewOnly: boolean;
  readonly intent: (value: TValue) => TIntent;
  readonly confirmation: (value: TValue) => SettingsConfirmation;
  readonly onCommitted?: (committed: { readonly from: unknown; readonly to: TValue }) => void;
}): SettingsPick<TValue> {
  const form = useFormContext<TValues>();
  const { field } = useController({ control: form.control, name });
  const { defaultValues } = useFormState({ control: form.control, name });
  const held = useRef<{ readonly value: TValue } | null>(null);

  const hold = (next: TValue) => {
    field.onChange(next);
    held.current = { value: next };
  };

  const commitHeld = (closingPage: boolean): boolean => {
    const shown = held.current;
    if (viewOnly || shown === null) return false;
    held.current = null;
    const from: unknown = get(defaultValues, name);
    if (Object.is(shown.value, from) || !Object.is(shown.value, form.getValues(name))) return true;
    const sent = write.commit(intent(shown.value), {
      closingPage,
      confirmation: confirmation(shown.value),
    });
    acknowledgeSetting(form, name, shown.value);
    if (sent) onCommitted?.({ from, to: shown.value });
    return true;
  };

  const commitOnLeave = useEffectEvent((closingPage: boolean) => commitHeld(closingPage));
  useEffect(() => {
    const onPageHide = () => commitOnLeave(true);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      commitOnLeave(false);
    };
  }, []);

  return {
    value: field.value,
    committed: get(defaultValues, name),
    pick: (next) => {
      hold(next);
      commitHeld(false);
    },
    hold,
    commitHeld: () => commitHeld(false),
    onBlur: field.onBlur,
    ref: field.ref,
    status: write.status,
  };
}

export function commitOnLeaving(commitHeld: () => void, popup?: RefObject<HTMLElement | null>) {
  return (control: HTMLElement | null) => {
    if (control === null) return;
    const onBlur = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && (control.contains(next) || popup?.current?.contains(next))) {
        return;
      }
      commitHeld();
    };
    control.addEventListener('blur', onBlur, true);
    return () => control.removeEventListener('blur', onBlur, true);
  };
}

function fromChoice(event: { readonly target: EventTarget }): boolean {
  return event.target instanceof Element && event.target.closest('[role="radio"]') !== null;
}

function ChoiceText({ choice }: { readonly choice: SettingsChoice }) {
  return <span lang={choice.lang}>{choice.label}</span>;
}

export function SettingsChoiceField<
  TValues extends FieldValues,
  TScope extends SettingsScope,
  TIntent,
  TAnswer,
  TRead,
>({
  name,
  entry,
  description,
  binding,
  choices,
  intent,
  presentation = 'segmented',
}: SettingsChoiceFieldProps<TValues, TScope, TIntent, TAnswer, TRead>) {
  const section = useSettingsSection();
  const write = useSettingsRowWrite(binding, useSettingsEntryText(entry).label);
  return (
    <SettingsChoiceFieldBody
      name={name}
      entry={entry}
      description={description}
      choices={choices}
      intent={intent}
      presentation={presentation}
      write={write}
      viewOnly={section.viewOnly}
    />
  );
}

export interface SettingsChoiceFieldBodyProps<TValues extends FieldValues, TIntent, TRead> {
  readonly name: FieldPathByValue<TValues, string>;
  readonly entry: SettingsSearchEntryId;
  readonly description?: string;
  readonly choices: readonly SettingsChoice[];
  readonly intent: (value: string) => TIntent;
  readonly presentation?: SettingsChoicePresentation;
  readonly write: SettingsRowWrite<TIntent, TRead>;
  readonly viewOnly: boolean;
  readonly note?: ReactNode;
}

export function SettingsChoiceFieldBody<TValues extends FieldValues, TIntent, TRead>(
  props: SettingsChoiceFieldBodyProps<TValues, TIntent, TRead>,
) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <ChoiceFieldBody {...props} />
    </SettingsSearchRow>
  );
}

function ChoiceFieldBody<TValues extends FieldValues, TIntent, TRead>({
  name,
  entry,
  description,
  choices,
  intent,
  presentation = 'segmented',
  write,
  viewOnly,
  note,
}: SettingsChoiceFieldBodyProps<TValues, TIntent, TRead>) {
  const { t } = useLingui();
  const text = useSettingsEntryText(entry);
  const label = text.label;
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
      const choice = choices.find((option) => option.value === picked)?.label ?? picked;
      return t`${label} set to ${choice}`;
    },
  });
  const shown = typeof value === 'string' ? value : '';
  const saved = typeof committed === 'string' ? committed : '';
  const savedChoice = choices.find((choice) => choice.value === saved);
  const radioGroup = {
    value: shown,
    onValueChange: hold,
    onClick: (event: MouseEvent<HTMLDivElement>) => {
      if (fromChoice(event)) commitHeld();
    },
    onKeyDown: (event: BaseUIEvent<KeyboardEvent<HTMLDivElement>>) => {
      if (!fromChoice(event)) {
        event.preventBaseUIHandler();
        return;
      }
      if (event.key === 'Enter') commitHeld();
    },
    onFocus: (event: { readonly target: EventTarget }) => {
      if (!fromChoice(event)) commitHeld();
    },
    onBlur,
    ref: commitOnLeaving(commitHeld),
    inputRef: ref,
  };

  const row = {
    entry,
    description: description ?? text.description,
    status,
    viewOnly,
    note,
    value: savedChoice === undefined ? saved : <ChoiceText choice={savedChoice} />,
  };

  if (presentation === 'cards') {
    return (
      <SettingsFieldRow
        {...row}
        check="none"
        control={
          <CardRadioGroup {...radioGroup}>
            {choices.map((choice) => (
              <FieldItem
                key={choice.value}
                className={choice.note === undefined ? undefined : 'flex min-w-0 flex-col'}
              >
                <CardRadioItem value={choice.value}>
                  <span className="relative block overflow-hidden rounded-md border border-border/60">
                    {choice.preview}
                    <span
                      aria-hidden="true"
                      className="absolute end-1.5 top-1.5 hidden size-4 items-center justify-center rounded-full bg-primary text-primary-foreground group-data-checked/card-radio:flex"
                    >
                      <Check className="size-3" />
                    </span>
                  </span>
                  <span className="flex flex-col gap-0.5 px-0.5 pb-0.5">
                    <span className="flex items-center gap-1.5 text-1sm font-medium text-foreground">
                      {choice.icon}
                      <ChoiceText choice={choice} />
                    </span>
                    {choice.caption}
                  </span>
                  {choice.description == null ? null : (
                    <FieldDescription hidden>{choice.description}</FieldDescription>
                  )}
                </CardRadioItem>
                {choice.note === undefined ? null : (
                  <FieldDescription>
                    <SettingsRowNote>{choice.note}</SettingsRowNote>
                  </FieldDescription>
                )}
              </FieldItem>
            ))}
          </CardRadioGroup>
        }
      />
    );
  }

  return (
    <SettingsFieldRow
      {...row}
      control={
        <SegmentedRadioGroup {...radioGroup}>
          {choices.map((choice) => (
            <FieldItem key={choice.value}>
              <SegmentedRadioItem value={choice.value}>
                <ChoiceText choice={choice} />
              </SegmentedRadioItem>
            </FieldItem>
          ))}
        </SegmentedRadioGroup>
      }
    />
  );
}
