import { Trans } from '@lingui/react/macro';
import { PencilIcon } from 'lucide-react';
import {
  type KeyboardEvent,
  type ReactNode,
  type SubmitEvent,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from 'react';
import { useController, useForm, useWatch } from 'react-hook-form';
import type { z } from 'zod';
import { DialogFailureMessage } from '@/components/notice-message';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogAction,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/base-dialog';
import {
  Field,
  FieldControl,
  FieldDescription,
  FieldError,
  FieldLabel,
} from '@/components/ui/base-field';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import type { SettingsScope } from '@/lib/data/settings-keys';
import type { SettingsConfirmation, SettingsWriteFailure } from '@/lib/data/settings-write';
import { type SettingsWriteState, useSettingsWrite } from '@/lib/data/use-settings-write';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { SettingsSearchRow, useSettingsEntryText } from '@/settings/search/settings-search';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';
import { foldLineBreaks, keepOnOneLine, submitOnEnter } from './one-line-text';
import { checkSettingsRule, settingsRuleRequired } from './operation-rule';
import {
  SettingsActionRow,
  SettingsRowLabel,
  SettingsRowValue,
  SettingsViewOnlyRow,
} from './settings-action-row';
import type { SettingsBinding } from './settings-binding';
import { SettingsRowDescription } from './settings-row';
import { SettingsRowNote } from './settings-row-note';
import { failureMessage, type SettingsFailureWords } from './settings-row-write';
import { SettingsViewOnlySwitch } from './settings-view-only-focus';
import { turnSpacesIntoHyphens } from './spaces-into-hyphens';

const PATH_INPUT = {
  dir: 'ltr',
  spellCheck: false,
  autoCapitalize: 'none',
  translate: 'no',
} as const;

interface SettingsTextEditField<TIntent> {
  readonly label: string;
  readonly value: string;
  readonly editLabel: string;
  readonly rule: z.ZodType<string, string>;
  readonly issueMessage: (issue: z.core.$ZodIssue) => string;
  readonly intent: (typed: string) => TIntent;
  readonly confirmation: (typed: string) => SettingsConfirmation;
  readonly failureWords: SettingsFailureWords;
  readonly fieldDescription?: ReactNode;
  readonly fieldExample?: (typed: string) => ReactNode;
  readonly fieldFailure?: (failure: SettingsWriteFailure) => string | null;
  readonly kind?: 'text' | 'path' | 'paragraph';
  readonly prefix?: string;
  readonly placeholder?: string;
  readonly autoComplete?: string;
  readonly spacesAsHyphens?: boolean;
}

interface SettingsTextEditRowShape<TIntent> extends Omit<SettingsTextEditField<TIntent>, 'label'> {
  readonly entry: SettingsSearchEntryId;
  readonly description?: ReactNode;
  readonly shownValue?: ReactNode;
  readonly problem?: string;
  readonly readOnly?: boolean;
}

export interface SettingsTextEditRowProps<TScope extends SettingsScope, TIntent, TAnswer, TRead>
  extends SettingsTextEditRowShape<TIntent> {
  readonly binding: SettingsBinding<TScope, TIntent, TAnswer, TRead>;
  readonly location: string;
  readonly open: () => void;
}

export function SettingsTextEditRow<TScope extends SettingsScope, TIntent, TAnswer, TRead>({
  binding,
  location,
  open,
  ...row
}: SettingsTextEditRowProps<TScope, TIntent, TAnswer, TRead>) {
  const [editing, setEditing] = useState(false);
  const write = useSettingsWrite(binding.host, binding.write, binding.scope, {
    setting: useSettingsEntryText(row.entry).label,
    location,
    open,
    failureInPlace: true,
  });
  return (
    <SettingsTextEditRowBody
      {...row}
      write={write}
      editing={editing}
      onEditingChange={setEditing}
    />
  );
}

export interface SettingsTextEditRowBodyProps<TIntent, TRead>
  extends SettingsTextEditRowShape<TIntent> {
  readonly write: SettingsWriteState<TIntent, TRead>;
  readonly note?: ReactNode;
  readonly blockedMessage?: string;
  readonly editing: boolean;
  readonly onEditingChange: (open: boolean) => void;
}

export function SettingsTextEditRowBody<TIntent, TRead>(
  props: SettingsTextEditRowBodyProps<TIntent, TRead>,
) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <TextEditRowBody {...props} />
    </SettingsSearchRow>
  );
}

function TextEditRowBody<TIntent, TRead>({
  entry,
  description: givenDescription,
  shownValue,
  problem,
  note,
  blockedMessage,
  editing,
  onEditingChange,
  readOnly = false,
  write,
  ...fieldShape
}: SettingsTextEditRowBodyProps<TIntent, TRead>) {
  const text = useSettingsEntryText(entry);
  const field = { ...fieldShape, label: text.label };
  const description = givenDescription ?? text.description;
  const valueId = useId();
  const problemId = useId();
  const noteId = useId();
  const describedBy = [
    valueId,
    problem === undefined ? null : problemId,
    note === undefined ? null : noteId,
  ]
    .filter(Boolean)
    .join(' ');
  const value =
    shownValue ??
    (field.kind === 'path' ? (
      <bdi dir="ltr" translate="no">
        {field.value}
      </bdi>
    ) : (
      field.value
    ));
  const problemLine = (id: string) => (
    <span id={id} className="text-end text-1sm leading-snug text-destructive">
      {problem}
    </span>
  );

  return (
    <SettingsViewOnlySwitch
      viewOnly={readOnly && !editing}
      view={
        <SettingsViewOnlyRow
          entry={entry}
          label={field.label}
          description={description}
          value={value}
          note={note}
          status={problem === undefined ? undefined : problemLine}
        />
      }
      editable={
        <SettingsActionRow
          entry={entry}
          action={
            <div className="flex min-w-0 items-center gap-1">
              <div className="flex min-w-0 flex-col items-stretch gap-1">
                <SettingsRowValue id={valueId}>{value}</SettingsRowValue>
                {problem === undefined ? null : problemLine(problemId)}
              </div>
              <Dialog
                open={editing}
                onOpenChange={(next) => {
                  if (!write.saving) onEditingChange(next);
                }}
              >
                <DialogTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={field.editLabel}
                      aria-describedby={describedBy}
                      className="shrink-0"
                    />
                  }
                >
                  <PencilIcon aria-hidden="true" />
                </DialogTrigger>
                <DialogContent
                  closeDisabled={write.saving}
                  className={field.prefix === undefined ? undefined : 'sm:max-w-md'}
                >
                  <SettingsTextEditForm
                    {...field}
                    blockedMessage={blockedMessage}
                    readOnly={readOnly}
                    write={write}
                    onFinished={() => onEditingChange(false)}
                  />
                </DialogContent>
              </Dialog>
            </div>
          }
        >
          <SettingsRowLabel label={field.label} description={description} />
          {note === undefined ? null : <SettingsRowNote id={noteId}>{note}</SettingsRowNote>}
        </SettingsActionRow>
      }
    />
  );
}

function SettingsTextEditForm<TIntent, TRead>({
  label,
  value,
  editLabel,
  rule,
  issueMessage,
  intent,
  confirmation,
  failureWords,
  fieldDescription,
  fieldExample,
  fieldFailure,
  kind,
  prefix,
  placeholder,
  autoComplete = 'off',
  spacesAsHyphens = false,
  write,
  readOnly,
  blockedMessage,
  onFinished,
}: SettingsTextEditField<TIntent> & {
  readonly write: SettingsWriteState<TIntent, TRead>;
  readonly readOnly: boolean;
  readonly onFinished: () => void;
  readonly blockedMessage?: string;
}) {
  const edited = useRef(false);
  const form = useForm<{ value: string }>({ defaultValues: { value } });
  const { field, fieldState } = useController({
    control: form.control,
    name: 'value',
    rules: {
      validate: (typed) => {
        const checked = checkSettingsRule(rule, typed.trim());
        return checked.ok ? true : issueMessage(checked.issue);
      },
    },
  });
  const controlProps = {
    ...(kind === 'path' ? PATH_INPUT : null),
    name: field.name,
    ref: (input: HTMLInputElement | HTMLTextAreaElement | null) => {
      field.ref(input);
      if (input instanceof HTMLTextAreaElement) return keepOnOneLine(input);
      return spacesAsHyphens && input !== null ? turnSpacesIntoHyphens(input) : undefined;
    },
    value: field.value,
    readOnly: blockedMessage !== undefined,
    onValueChange: (next: string) => {
      edited.current = true;
      field.onChange(next);
    },
    onBlur: field.onBlur,
    onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
      if (isImeCompositionKey(event) && event.key === 'Enter') event.preventDefault();
    },
    autoComplete,
    placeholder,
    'aria-required': settingsRuleRequired(rule) || undefined,
  } as const;
  const inFlight = useRef(false);
  const release = () => {
    inFlight.current = false;
  };
  const [sent, setSent] = useState<string | null>(null);
  const attempted = sent !== null;
  const typed = useWatch({ control: form.control, name: 'value' });
  const example = fieldExample?.(typed) ?? null;
  const failedOnField =
    attempted && write.failure !== undefined && write.status === 'not-saved'
      ? (fieldFailure?.(write.failure) ?? null)
      : null;
  useEffect(() => {
    if (failedOnField !== null)
      form.setError('value', { type: 'server', message: failedOnField }, { shouldFocus: true });
  }, [form, failedOnField]);
  const failure =
    attempted && failedOnField === null
      ? failureMessage(failureWords, write.status, write.failure)
      : null;

  const finishUnlessEdited = (submitted: string) => {
    if (form.getValues('value') === submitted) onFinished();
  };
  const sentToFinish =
    blockedMessage === undefined && write.failure !== undefined && write.status === 'idle'
      ? sent
      : null;
  const finishSent = useEffectEvent(finishUnlessEdited);
  useEffect(() => {
    if (sentToFinish !== null) finishSent(sentToFinish);
  }, [sentToFinish]);

  const cancel = useRef<HTMLButtonElement>(null);
  const saveHeldFocus = useRef(false);
  useEffect(() => {
    if (blockedMessage === undefined || !saveHeldFocus.current) return;
    saveHeldFocus.current = false;
    cancel.current?.focus();
  }, [blockedMessage]);

  const send = ({ value: submitted }: { value: string }) => {
    if (submitted === value || !edited.current) {
      release();
      onFinished();
      return;
    }
    if (readOnly) {
      form.setError('root.permission', { message: failureWords.refused });
      release();
      return;
    }
    const next = rule.parse(submitted.trim());
    const committed = write.commit(intent(next), {
      confirmation: confirmation(next),
      onSaved: () => {
        release();
        finishUnlessEdited(submitted);
      },
      onFailed: release,
    });
    if (!committed) {
      release();
      onFinished();
      return;
    }
    setSent(submitted);
  };
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight.current || write.saving || blockedMessage !== undefined) return;
    inFlight.current = true;
    void form.handleSubmit(send, release)(event);
  };

  return (
    <form noValidate aria-busy={write.saving} onSubmit={submit} className="flex flex-col gap-6">
      <DialogHeader>
        <DialogTitle>{editLabel}</DialogTitle>
      </DialogHeader>
      <Field invalid={fieldState.invalid}>
        <FieldLabel>
          {label}
          {prefix === undefined ? null : (
            <span translate="no" className="sr-only">
              {' '}
              {prefix}
            </span>
          )}
        </FieldLabel>
        {fieldDescription === undefined ? null : (
          <SettingsRowDescription>{fieldDescription}</SettingsRowDescription>
        )}
        {kind === 'paragraph' ? (
          <FieldControl
            {...controlProps}
            render={<Textarea className="max-h-40" />}
            onValueChange={(next: string) => controlProps.onValueChange(foldLineBreaks(next))}
            onKeyDown={submitOnEnter}
          />
        ) : prefix === undefined ? (
          <FieldControl {...controlProps} />
        ) : (
          <InputGroup
            dir="ltr"
            // oxlint-disable-next-line shadcn/no-restyle, ok/no-physical-direction-utility -- The host prefix and the slug read as one URL only when the input has no padding of its own after the addon; this group is always left to right, so its start is the left.
            className="has-[>[data-align=inline-start]]:[&>input]:pl-0"
          >
            <InputGroupAddon align="inline-start" className="max-w-3/5">
              <span
                dir="rtl"
                title={prefix}
                translate="no"
                className="truncate font-normal text-muted-foreground"
              >
                <bdi dir="ltr">{prefix}</bdi>
              </span>
            </InputGroupAddon>
            <FieldControl
              {...controlProps}
              render={<InputGroupInput data-slot="input-group-control" />}
              autoCapitalize="none"
              spellCheck={false}
              translate="no"
            />
          </InputGroup>
        )}
        {fieldState.invalid ? (
          <FieldError match>{fieldState.error?.message}</FieldError>
        ) : example === null ? null : (
          <FieldDescription>{example}</FieldDescription>
        )}
      </Field>
      <SettingsTextEditFailure
        failure={blockedMessage ?? form.formState.errors.root?.permission?.message ?? failure}
        showFailure={write.showFailureInPlace}
        announce={blockedMessage === undefined || attempted}
      />
      <DialogFooter>
        <DialogCancel ref={cancel} disabled={write.saving}>
          <Trans>Cancel</Trans>
        </DialogCancel>
        {blockedMessage === undefined && (
          <DialogAction
            type="submit"
            ref={(save: HTMLButtonElement | null) => () => {
              saveHeldFocus.current = save !== null && save === document.activeElement;
            }}
          >
            {write.saving ? <Spinner aria-hidden="true" /> : null}
            <span>
              <Trans>Save</Trans>
            </span>
          </DialogAction>
        )}
      </DialogFooter>
    </form>
  );
}

function SettingsTextEditFailure({
  failure,
  showFailure,
  announce,
}: {
  readonly failure: string | null;
  readonly showFailure: (failure: string | null) => void;
  readonly announce: boolean;
}) {
  useEffect(() => showFailure(announce ? failure : null), [announce, failure, showFailure]);
  if (failure === null) return null;
  return (
    <DialogFailureMessage copyable={announce}>
      <p role="alert" className="text-sm text-destructive">
        {failure}
      </p>
    </DialogFailureMessage>
  );
}
