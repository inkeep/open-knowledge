import { useLingui } from '@lingui/react/macro';
import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/base-field';
import { cn } from '@/lib/utils';
import {
  SettingsSearchRow,
  useSettingsEntryText,
  useSettingsRevealRef,
} from '@/settings/search/settings-search';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';
import { SettingsSearchedText, SettingsViewOnlyRow } from './settings-action-row';
import { SettingsFieldNote } from './settings-row-note';
import type { SettingsFieldStatus } from './settings-row-write';
import { useSettingsSection } from './settings-section';
import { SettingsViewOnlySwitch } from './settings-view-only-focus';

function useStatusPresentation(status: SettingsFieldStatus) {
  const { t } = useLingui();
  if (typeof status === 'object')
    return {
      state: 'not-saved',
      words: (
        <span role="alert" className="text-destructive">
          {status.message}
        </span>
      ),
    };
  switch (status) {
    case 'idle':
    case 'saved':
      return { state: status, words: null };
    case 'not-saved':
      return { state: status, words: <span className="text-destructive">{t`Not saved`}</span> };
    case 'unconfirmed':
      return {
        state: status,
        words: <span className="text-muted-foreground">{t`There was a problem`}</span>,
      };
  }
}

function statusVisible(status: SettingsFieldStatus): boolean {
  return status !== 'idle' && status !== 'saved';
}

// oxlint-disable-next-line shadcn/no-restyle -- Status line matches the read-only row's status size. FieldDescription has no status size yet.
const STATUS_LINE_CLASS = 'text-1sm leading-snug';

function statusLineClass(status: SettingsFieldStatus): string {
  return cn(STATUS_LINE_CLASS, !statusVisible(status) && 'sr-only');
}

function SettingsFieldStatusLine({
  status,
  className,
}: {
  readonly status: SettingsFieldStatus;
  readonly className?: string;
}) {
  const { state, words } = useStatusPresentation(status);
  return (
    <FieldDescription
      render={<span />}
      data-status={state}
      className={cn(STATUS_LINE_CLASS, !statusVisible(status) && 'sr-only', className)}
    >
      {words}
    </FieldDescription>
  );
}

export function SettingsStatusLine({
  status,
  id,
}: {
  readonly status: SettingsFieldStatus;
  readonly id?: string;
}) {
  const { state, words } = useStatusPresentation(status);
  return (
    <span id={id} data-status={state} className={statusLineClass(status)}>
      {words}
    </span>
  );
}

export function viewOnlyStatus(status: SettingsFieldStatus) {
  return statusVisible(status)
    ? (id: string) => <SettingsStatusLine id={id} status={status} />
    : undefined;
}

function SpokenFullStop() {
  const { t } = useLingui();
  return <span className="opacity-0 select-none">{t({ message: '.', context: 'full stop' })}</span>;
}

export function SettingsRowDescription({ children }: { readonly children: ReactNode }) {
  return (
    <FieldDescription>
      <SettingsSearchedText>{children}</SettingsSearchedText>
      <SpokenFullStop />
    </FieldDescription>
  );
}

export function SettingsRowControl({
  status,
  children,
}: {
  readonly status: SettingsFieldStatus;
  readonly children: ReactNode;
}) {
  return (
    <div
      data-status-below={(typeof status === 'string' && statusVisible(status)) || undefined}
      className="relative grid max-w-full min-w-0 justify-items-end gap-1"
    >
      <div className="flex max-w-full min-w-0 items-center gap-2">
        <span className="flex shrink-0 max-sm:absolute max-sm:inset-y-0 max-sm:end-full max-sm:me-0.5 max-sm:items-center">
          <SettingsSavedCheck status={status} />
        </span>
        {children}
      </div>
      <SettingsFieldStatusLine
        status={status}
        className="absolute end-0 top-full mt-1 text-end whitespace-nowrap has-[[role=alert]]:static has-[[role=alert]]:whitespace-normal"
      />
    </div>
  );
}

export function SettingsSavedCheck({ status }: { readonly status: SettingsFieldStatus }) {
  return <SavedCheck shown={status === 'saved'} />;
}

function SavedCheck({ shown }: { readonly shown: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-slot="settings-saved-check"
      data-shown={shown || undefined}
      className="inline-flex size-3.5 shrink-0 scale-90 text-success opacity-0 transition-[opacity,scale] duration-150 ease-(--ease-out-strong) data-shown:scale-100 data-shown:opacity-100 data-shown:duration-200 motion-reduce:scale-100"
    >
      <Check className="size-3.5" />
    </span>
  );
}

interface SettingsFieldRowProps {
  readonly entry: SettingsSearchEntryId;
  readonly description?: string;
  readonly status: SettingsFieldStatus;
  readonly value: ReactNode;
  readonly control: ReactNode;
  readonly check?: 'beside' | 'none';
  readonly viewOnly?: boolean;
  readonly note?: ReactNode;
}

function EditableRow({
  entry,
  description,
  status,
  control,
  check = 'beside',
  note,
}: Omit<SettingsFieldRowProps, 'value'>) {
  const reveal = useSettingsRevealRef();
  return (
    <Field ref={reveal}>
      <FieldLabel>
        <SettingsSearchedText>{useSettingsEntryText(entry).label}</SettingsSearchedText>
      </FieldLabel>
      {description === undefined ? null : (
        <SettingsRowDescription>{description}</SettingsRowDescription>
      )}
      <div className="flex items-center gap-2">
        {control}
        {check === 'beside' ? <SavedCheck shown={status === 'saved'} /> : null}
      </div>
      <SettingsFieldNote>{note}</SettingsFieldNote>
      <SettingsFieldStatusLine status={status} />
    </Field>
  );
}

export function SettingsFieldRow(props: SettingsFieldRowProps) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <FieldRow {...props} />
    </SettingsSearchRow>
  );
}

function FieldRow({ value, viewOnly, ...row }: SettingsFieldRowProps) {
  const section = useSettingsSection();
  return (
    <SettingsViewOnlySwitch
      viewOnly={viewOnly ?? section.viewOnly}
      view={
        <SettingsViewOnlyRow
          entry={row.entry}
          description={row.description}
          value={value}
          note={row.note}
          status={viewOnlyStatus(row.status)}
        />
      }
      editable={<EditableRow {...row} />}
    />
  );
}
