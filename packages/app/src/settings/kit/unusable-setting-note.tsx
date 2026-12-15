import type { SettingReading } from '@inkeep/openknowledge-core/settings';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { useRef } from 'react';
import { TextLinkButton } from '@/components/ui/text-link';

function controlDescribedByNote(button: HTMLElement) {
  const description = button.closest('[data-slot="field-description"]');
  if (!description?.id) return null;
  return button.ownerDocument.querySelector<HTMLElement>(
    `[aria-describedby~="${CSS.escape(description.id)}"]:not([aria-hidden="true"])`,
  );
}

export function UnusableSettingNote({
  label,
  onReset,
}: {
  readonly label: string;
  readonly onReset?: () => void;
}) {
  const resetControl = useRef<HTMLElement | null>(null);
  const onButtonMount = (button: HTMLElement | null) => {
    if (!button) return;
    return () => {
      const control = resetControl.current;
      const doc = button.ownerDocument;
      if (!control || doc.activeElement !== button) return;
      queueMicrotask(() => {
        if (button.isConnected || doc.activeElement !== doc.body) return;
        const group = control.closest('[role="radiogroup"]');
        const target = group
          ? group.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')
          : control;
        target?.focus();
      });
    };
  };
  return (
    <>
      <Trans>The saved value can't be used, so the default is in effect.</Trans>
      {onReset === undefined ? null : (
        <>
          {' '}
          <TextLinkButton
            ref={onButtonMount}
            onBlur={() => {
              resetControl.current = null;
            }}
            onClick={(event) => {
              resetControl.current = controlDescribedByNote(event.currentTarget);
              onReset();
            }}
          >
            <Trans>Reset to default</Trans>
            <span className="sr-only"> {label}</span>
          </TextLinkButton>
        </>
      )}
    </>
  );
}

type BlockedPlace = NonNullable<SettingReading<unknown>['changeBlocked']>;

export function settingFileRepairMessage({ file, line, column }: BlockedPlace) {
  return line === null || column === null
    ? msg`To change this setting, fix ${file}.`
    : msg`To change this setting, fix line ${line}, column ${column} of ${file}.`;
}

export function BlockedSettingNote({
  place,
  unusable,
}: {
  readonly place: BlockedPlace;
  readonly unusable: boolean;
}) {
  const { line, column } = place;
  const file = (
    <bdi dir="ltr" translate="no" className="font-medium">
      {place.file}
    </bdi>
  );
  return (
    <>
      {unusable && (
        <span>
          <Trans>The saved value can't be used, so the default is in effect.</Trans>{' '}
        </span>
      )}
      <span>
        {line === null || column === null ? (
          <Trans>To change this setting, fix {file}.</Trans>
        ) : (
          <Trans>
            To change this setting, fix line {line}, column {column} of {file}.
          </Trans>
        )}
      </span>
    </>
  );
}
