import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans } from '@lingui/react/macro';
import { FolderOpen, TriangleAlert } from 'lucide-react';
import { type ReactNode, useId } from 'react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  type FolderNotFoundCause,
  folderNotFoundExplanation,
  folderNotFoundNextStep,
  folderStatusLabel,
} from '@/lib/folder-link';
import {
  SettingsActionRow,
  SettingsRowLabel,
  SettingsRowValue,
} from '@/settings/kit/settings-action-row';
import { SettingsSavedCheck, SettingsStatusLine } from '@/settings/kit/settings-row';
import {
  SETTINGS_ROW_BOX_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
} from '@/settings/kit/settings-row-classes';
import type { SettingsFieldStatus } from '@/settings/kit/settings-row-write';

export interface FolderOpenAction {
  readonly label: string;
  readonly run: () => void;
}

function FolderOpenButton({ action }: { readonly action: FolderOpenAction }) {
  return (
    <Tooltip>
      <TooltipTrigger
        delay={0}
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0"
            aria-label={action.label}
            data-testid="folder-sync-open"
            onClick={action.run}
          />
        }
      >
        <FolderOpen aria-hidden="true" className="size-4" />
      </TooltipTrigger>
      <TooltipContent>{action.label}</TooltipContent>
    </Tooltip>
  );
}

function FolderPathValue({
  folder,
  open,
  openError,
}: {
  readonly folder: string;
  readonly open: FolderOpenAction | null;
  readonly openError: string | null;
}) {
  const shown = escapeNameForDisplay(folder);
  const cut = Math.max(shown.lastIndexOf('/'), shown.lastIndexOf('\\')) + 1;
  return (
    <span className="inline-flex max-w-full flex-col align-middle">
      <span className="flex max-w-full items-center gap-1">
        <span className="min-w-0">
          <span dir="rtl" className="block truncate">
            <bdi dir="ltr" title={shown} translate="no" data-testid="folder-sync-path">
              <span className="text-muted-foreground">{shown.slice(0, cut)}</span>
              <span>{shown.slice(cut)}</span>
            </bdi>
          </span>
        </span>
        {open === null ? null : <FolderOpenButton action={open} />}
      </span>
      {openError === null ? null : (
        <span
          role="alert"
          className="text-1sm leading-snug text-destructive"
          data-testid="folder-sync-open-error"
        >
          {openError}
        </span>
      )}
    </span>
  );
}

export function FolderPathRow({
  folder,
  open,
  openError = null,
  children,
}: {
  readonly folder: string;
  readonly open: FolderOpenAction | null;
  readonly openError?: string | null;
  readonly children?: ReactNode;
}) {
  return (
    <SettingsActionRow
      entry={null}
      action={
        <SettingsRowValue>
          <FolderPathValue folder={folder} open={open} openError={openError} />
        </SettingsRowValue>
      }
    >
      <SettingsRowLabel label={<Trans>File path</Trans>} />
      {children}
    </SettingsActionRow>
  );
}

export function FolderStatusLine({ label }: { readonly label: string }) {
  return (
    <span
      className="truncate text-1sm leading-snug text-muted-foreground"
      title={label}
      data-testid="folder-sync-status"
    >
      {label}
    </span>
  );
}

export function FolderNotLinked() {
  return (
    <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
      <Trans>No folder linked. This brain isn't kept as files on this device.</Trans>
    </p>
  );
}

export function FolderRowActions({
  status,
  children,
}: {
  readonly status: SettingsFieldStatus;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex max-w-full min-w-0 flex-col items-end gap-1">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <SettingsSavedCheck status={status} />
        {children}
      </div>
      <SettingsStatusLine status={status} />
    </div>
  );
}

export function FolderNotFoundNotice({
  cause,
  status,
  children,
}: {
  readonly cause: FolderNotFoundCause;
  readonly status: SettingsFieldStatus;
  readonly children: ReactNode;
}) {
  const titleId = useId();
  return (
    <div className={SETTINGS_ROW_BOX_CLASS}>
      <fieldset aria-labelledby={titleId} className="flex min-w-0 gap-2">
        <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
        <div className="flex min-w-0 flex-col gap-2">
          <div role="alert" className="flex flex-col gap-0.5">
            <p id={titleId} className="text-sm font-medium text-destructive">
              {folderStatusLabel({ kind: 'not-found', cause })}
            </p>
            <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{folderNotFoundExplanation(cause)}</p>
          </div>
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{folderNotFoundNextStep(cause)}</p>
          <div className="flex flex-wrap items-center gap-2">{children}</div>
          <SettingsStatusLine status={status} />
        </div>
      </fieldset>
    </div>
  );
}
