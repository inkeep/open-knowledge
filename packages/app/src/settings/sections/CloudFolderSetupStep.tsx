import type {
  CloudFolderBindResult,
  CloudFolderSuggestion,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans } from '@lingui/react/macro';
import { FolderIcon } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Spinner } from '@/components/ui/spinner';
import { cloudFolderBindChoosePrimary, cloudFolderBindFailureCopy } from '@/lib/cloud-folder-state';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { SettingsStatusLine } from '@/settings/kit/settings-row';
import {
  type DesktopOperationAnswer,
  type DesktopOperationWrite,
  useDesktopOperationWrite,
} from '@/settings/kit/use-desktop-operation-write';
import { type FolderLinkHold, linkedOutcome } from './folder-link-hold';

type FolderChoice =
  | { readonly kind: 'suggested'; readonly folder: string }
  | { readonly kind: 'picker' };
type FolderBindRefusal = Exclude<CloudFolderBindResult, { ok: true } | { reason: 'cancelled' }>;
type Control = 'primary' | 'choose';

export function folderChoiceAnswer(
  result: CloudFolderBindResult,
): DesktopOperationAnswer<FolderBindRefusal> {
  if (result.ok) return { kind: 'succeeded' };
  if (result.reason === 'cancelled') return { kind: 'cancelled' };
  console.warn('[cloud-folder] folder choice failed', result.reason, result.advice, result.message);
  return { kind: 'refused', reason: result };
}

export function folderChoiceRefusal(failure: FolderBindRefusal): string | undefined {
  return cloudFolderBindFailureCopy(failure) ?? undefined;
}

export function useFolderSetupWrite(
  cloud: Pick<OkDesktopBridge['cloud'], 'bindFolder'>,
  brainUrl: string,
  hold: FolderLinkHold,
) {
  const [refusal, setRefusal] = useState<FolderBindRefusal | null>(null);
  const write = useDesktopOperationWrite(async (choice: FolderChoice) => {
    setRefusal(null);
    const result = await hold.track(
      () =>
        cloud.bindFolder(
          choice.kind === 'suggested'
            ? { projectUrl: brainUrl, folder: choice.folder }
            : { projectUrl: brainUrl },
        ),
      linkedOutcome,
    );
    const answer = folderChoiceAnswer(result);
    if (answer.kind === 'refused') setRefusal(answer.reason);
    return answer;
  }, folderChoiceRefusal);
  return { write, refusal };
}

export function CloudFolderSetupStep({
  projectUrl: brainUrl,
  cloud,
  write,
  refusal,
  settling,
  onStart,
  returnFocus,
  onClose,
}: {
  readonly projectUrl: string;
  readonly cloud: Pick<OkDesktopBridge['cloud'], 'suggestFolder'>;
  readonly write: DesktopOperationWrite<FolderChoice>;
  readonly refusal: FolderBindRefusal | null;
  readonly settling: boolean;
  readonly onStart: () => void;
  readonly returnFocus: RefObject<HTMLButtonElement | null>;
  readonly onClose: () => void;
}) {
  const [lookup, setLookup] = useState(0);
  const [read, setRead] = useState<{
    readonly lookup: number;
    readonly answer: CloudFolderSuggestion;
  } | null>(null);
  const [attempt, setAttempt] = useState<{
    readonly choice: FolderChoice;
    readonly control: Control;
  } | null>(null);
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let active = true;
    void cloud.suggestFolder({ projectUrl: brainUrl }).then(
      (result) => {
        if (active) setRead({ lookup, answer: result });
      },
      () => {
        if (active) setRead({ lookup, answer: { ok: false, reason: 'lookup' } });
      },
    );
    return () => {
      active = false;
    };
  }, [cloud, brainUrl, lookup]);

  function choose(choice: FolderChoice, control: Control) {
    onStart();
    setAttempt({ choice, control });
    write.commit(choice);
  }

  const suggestion = read?.lookup === lookup ? read.answer : null;
  const working = write.saving || settling;
  const failed = attempt !== null && typeof write.status === 'object';
  const pickerRefused = failed && attempt.choice.kind === 'picker';
  const preferPicker =
    failed && !pickerRefused && refusal !== null && cloudFolderBindChoosePrimary(refusal);
  const shownSuggestion = !pickerRefused && suggestion?.ok ? suggestion : null;
  const shownFolder = pickerRefused ? refusal?.folder : shownSuggestion?.folder;
  const primaryBusy = working && attempt?.control === 'primary';
  const chooseBusy = working && attempt?.control === 'choose';
  const disabled = working || suggestion === null;
  const retry = () => {
    if (failed && attempt !== null) {
      choose(attempt.choice, 'primary');
    } else if (suggestion?.ok) {
      choose({ kind: 'suggested', folder: suggestion.folder }, 'primary');
    } else {
      setLookup((count) => count + 1);
    }
  };
  const dismiss = () => {
    if (!working) onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <DialogContent
        initialFocus={title}
        finalFocus={returnFocus}
        closeDisabled={working}
        className="sm:max-w-lg"
        data-testid="settings-cloud-folder-setup"
      >
        <DialogHeader>
          <DialogTitle ref={title} tabIndex={-1}>
            <Trans>Choose folder</Trans>
          </DialogTitle>
        </DialogHeader>
        <DialogBody>
          <div className="flex flex-col gap-2">
            {suggestion === null ? (
              <p role="status" className="flex items-center gap-2 text-muted-foreground">
                <Spinner aria-hidden="true" />
                <Trans>Finding a folder</Trans>
              </p>
            ) : null}
            {shownFolder === undefined ? null : (
              <p className="flex min-w-0 items-start gap-2 rounded-md bg-muted/60 px-3 py-2">
                <FolderIcon
                  aria-hidden="true"
                  className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                />
                <bdi
                  dir="ltr"
                  translate="no"
                  className="min-w-0 break-all font-mono text-sm"
                  title={shownFolder}
                  data-testid={
                    shownSuggestion === null ? undefined : 'settings-cloud-folder-suggestion'
                  }
                >
                  {shownFolder}
                </bdi>
              </p>
            )}
            {shownSuggestion?.source === 'earlier' ? (
              <p className="text-1sm text-muted-foreground">
                <Trans>This brain was linked to this folder before.</Trans>
              </p>
            ) : null}
            {shownSuggestion?.unavailableLocation === undefined ? null : (
              <p className="text-1sm text-muted-foreground">
                <Trans>
                  Your usual location for this workspace,{' '}
                  <bdi dir="ltr" translate="no">
                    {shownSuggestion.unavailableLocation}
                  </bdi>
                  , isn't available.
                </Trans>
              </p>
            )}
            {!failed && suggestion?.ok === false ? (
              <p role="alert" className="text-destructive text-sm">
                {suggestion.reason === 'sign-in' ? (
                  <Trans>Sign in first</Trans>
                ) : (
                  <Trans>Couldn't find a folder. Try again or choose another folder.</Trans>
                )}
              </p>
            ) : null}
            {attempt === null ? null : <SettingsStatusLine status={write.status} />}
          </div>
        </DialogBody>
        <DialogFooter className="sm:flex-wrap">
          <DialogCancel disabled={working}>
            <Trans>Cancel</Trans>
          </DialogCancel>
          {!pickerRefused || chooseBusy ? (
            <Button
              variant={preferPicker ? 'default' : 'outline'}
              disabled={disabled}
              aria-busy={chooseBusy}
              onClick={() => choose({ kind: 'picker' }, 'choose')}
            >
              {chooseBusy ? <Spinner aria-hidden="true" /> : null}
              <span>
                <Trans>Choose another folder</Trans>
              </span>
            </Button>
          ) : null}
          <Button
            variant={preferPicker ? 'outline' : 'default'}
            disabled={disabled}
            aria-busy={primaryBusy}
            onClick={retry}
          >
            {primaryBusy ? <Spinner aria-hidden="true" /> : null}
            <span>
              {pickerRefused ? (
                <Trans>Choose another folder</Trans>
              ) : failed || suggestion?.ok === false ? (
                <Trans>Try again</Trans>
              ) : (
                <Trans>Use this folder</Trans>
              )}
            </span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
