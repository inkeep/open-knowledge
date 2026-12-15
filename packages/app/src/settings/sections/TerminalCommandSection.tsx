import type {
  OkIntegrationsSetResult,
  OkIntegrationsStatus,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { Check, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { windowBridge } from '@/cloud-web/desktop-window/window-bridge';
import { showFailureToast } from '@/components/failure-toast';
import { Button } from '@/components/ui/base-button';
import { okCliCommandName } from '@/lib/channel-cli-copy';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';

export interface TerminalCommandSectionProps {
  readonly readStatus?: () => Promise<OkIntegrationsStatus | null>;
  readonly setEnabled?: (enabled: boolean) => Promise<OkIntegrationsSetResult>;
  readonly onChanged?: () => void;
}

async function readCommandStatus(): Promise<OkIntegrationsStatus> {
  return windowBridge().integrations.status();
}

async function setCommandEnabled(enabled: boolean): Promise<OkIntegrationsSetResult> {
  return windowBridge().integrations.setComponent({ component: { kind: 'path' }, enabled });
}

export function TerminalCommandSection({
  readStatus = readCommandStatus,
  setEnabled = setCommandEnabled,
  onChanged,
}: TerminalCommandSectionProps = {}) {
  const { t } = useLingui();
  const statusId = useId();
  const [status, setStatus] = useState<OkIntegrationsStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  useEffect(() => {
    let current = true;
    void readStatus().then(
      (answer) => {
        if (current) setStatus(answer);
      },
      (error: unknown) => {
        console.warn('[TerminalCommandSection] Could not read terminal command status', error);
      },
    );
    return () => {
      current = false;
    };
  }, [readStatus]);
  if (status === null) return null;
  const path = status.path;
  const added = path.state !== 'not-installed';
  if (!path.shellDetected && !added) return null;
  const commandName = path.commandName ?? okCliCommandName();
  const outdated = added && (path.state !== 'installed' || path.needsFix === true);
  const outdatedFiles =
    path.state === 'outdated'
      ? path.outdatedRcFiles
      : path.state === 'pending'
        ? path.pendingRcFiles
        : [];
  async function change(enabled: boolean) {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    setShowDetail(false);
    try {
      const answer = await setEnabled(enabled);
      setStatus(answer.status);
      if (!answer.ok) {
        setFailure(answer.error);
        showFailureToast(t`Couldn't change the terminal command.`);
      }
      onChanged?.();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
      showFailureToast(t`Couldn't change the terminal command.`);
    }
    setBusy(false);
  }
  const actionProps = {
    size: 'sm',
    disabled: busy || !status.available,
    focusableWhenDisabled: busy,
    'aria-describedby': statusId,
  } as const;
  return (
    <SettingsSectionLayout entry="deviceAgents.terminal" searchUnit="whole">
      <SettingsActionGroup>
        <SettingsActionRow
          entry={null}
          action={
            <div className="flex min-w-0 flex-col items-end gap-2">
              <div className="flex items-center gap-2">
                {outdated ? (
                  <Button
                    {...actionProps}
                    aria-label={t`Update ${commandName} on PATH`}
                    onClick={() => void change(true)}
                  >{t`Update`}</Button>
                ) : added ? (
                  <Button
                    {...actionProps}
                    variant="destructive"
                    aria-label={t`Remove ${commandName} from PATH`}
                    onClick={() => void change(false)}
                  >{t`Remove`}</Button>
                ) : (
                  <Button
                    {...actionProps}
                    aria-label={t`Add ${commandName} to PATH`}
                    onClick={() => void change(true)}
                  >{t`Add`}</Button>
                )}
                {outdated ? (
                  <Button
                    {...actionProps}
                    ref={focusFirstActionOnRemoval}
                    variant="destructive"
                    aria-label={t`Remove ${commandName} from PATH`}
                    onClick={() => void change(false)}
                  >{t`Remove`}</Button>
                ) : null}
              </div>
              {failure === null ? null : (
                <div className="flex max-w-sm flex-col items-end gap-1 text-sm text-destructive">
                  <p role="alert">{t`Couldn't change the terminal command.`}</p>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-expanded={showDetail}
                    onClick={() => setShowDetail((open) => !open)}
                  >
                    {showDetail ? t`Hide details` : t`Show details`}
                  </Button>
                  {showDetail ? <code className="wrap-anywhere text-xs">{failure}</code> : null}
                </div>
              )}
            </div>
          }
        >
          <SettingsRowLabel label={<code>{commandName}</code>} />
          <div
            id={statusId}
            aria-live="polite"
            className="flex flex-wrap items-center gap-1 text-1sm text-muted-foreground"
          >
            {outdated ? (
              <>
                <TriangleAlert aria-hidden className="size-3.5 text-warning" />
                <span>{t`Outdated`}</span>
                {outdatedFiles.length === 0 ? null : (
                  <>
                    {' '}
                    <span>·</span> <RcFileList files={outdatedFiles} />
                  </>
                )}
              </>
            ) : added ? (
              <>
                <Check aria-hidden className="size-3.5" />
                <span>{t`Added`}</span>
              </>
            ) : (
              <>
                <span>
                  <Trans>Not added</Trans>
                </span>
                {path.rcFilesToTouch.length === 0 ? null : (
                  <>
                    {' '}
                    <span>·</span>{' '}
                    <span>
                      <Trans>Adds a managed block to</Trans>
                    </span>{' '}
                    <RcFileList files={path.rcFilesToTouch} />
                  </>
                )}
              </>
            )}
          </div>
        </SettingsActionRow>
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}

function focusFirstActionOnRemoval(button: HTMLButtonElement | null) {
  if (button === null) return;
  return () => {
    if (button.ownerDocument.activeElement === button)
      button.parentElement?.querySelector('button')?.focus();
  };
}

function RcFileList({ files }: { readonly files: readonly string[] }) {
  return files.map((file, index) => (
    <span key={file}>
      {index > 0 ? <span>, </span> : null}
      <code className="wrap-anywhere">{file}</code>
    </span>
  ));
}
