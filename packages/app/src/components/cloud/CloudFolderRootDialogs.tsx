import type {
  CloudFolderSafetyCommandResult,
  CloudFolderSafetyExpectation,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { safetyRefusalCopy } from '@/lib/cloud-folder-safety';
import {
  confirmCloudFolderReplacement,
  fetchCloudFolderSafety,
  reconnectCloudFolder,
} from '@/lib/cloud-folder-state';

export type FolderCheck =
  | { readonly kind: 'reconnected' }
  | { readonly kind: 'replace' }
  | { readonly kind: 'refused'; readonly message: string };

async function runRootCommand(
  brainUrl: string,
  expect: CloudFolderSafetyExpectation,
  command: typeof reconnectCloudFolder,
): Promise<CloudFolderSafetyCommandResult> {
  const result = await command(brainUrl, expect);
  if (!result.ok && (result.reason === 'stale' || result.reason === 'wrong-binding'))
    await fetchCloudFolderSafety(brainUrl);
  return result;
}

export async function checkFolderAgain(
  brainUrl: string,
  expect: CloudFolderSafetyExpectation,
): Promise<FolderCheck> {
  const result = await runRootCommand(brainUrl, expect, reconnectCloudFolder);
  if (result.ok) return { kind: 'reconnected' };
  if (result.reason === 'identity-changed' || result.reason === 'identity-unknown')
    return { kind: 'replace' };
  return { kind: 'refused', message: safetyRefusalCopy(result.reason) };
}

type ReplaceState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'refused'; readonly message: string };

export function CloudFolderReplaceDialog({
  projectUrl: brainUrl,
  folder,
  expect,
  open,
  onOpenChange,
  onStart,
  onAnswer,
  finalFocus,
}: {
  readonly projectUrl: string;
  readonly folder: string;
  readonly expect: CloudFolderSafetyExpectation;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onStart: () => void;
  readonly onAnswer: () => void;
  readonly finalFocus: () => HTMLElement | null;
}) {
  const { t } = useLingui();
  const [state, setState] = useState<ReplaceState>({ kind: 'idle' });
  const [shownOpen, setShownOpen] = useState(open);
  if (open !== shownOpen) {
    setShownOpen(open);
    if (open) setState({ kind: 'idle' });
  }
  const pending = state.kind === 'pending';
  const onReplace = () => {
    if (pending) return;
    onStart();
    setState({ kind: 'pending' });
    void runRootCommand(brainUrl, expect, confirmCloudFolderReplacement).then((result) => {
      onAnswer();
      if (result.ok) {
        setState({ kind: 'idle' });
        onOpenChange(false);
        return;
      }
      setState({ kind: 'refused', message: safetyRefusalCopy(result.reason) });
    });
  };
  return (
    <ConfirmationDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t`Use this folder instead?`}
      description={
        <Trans>
          The folder at{' '}
          <bdi dir="ltr" translate="no" className="font-mono break-all">
            {folder}
          </bdi>{' '}
          isn't the one this brain was linked to. Using it links this brain to it instead.
        </Trans>
      }
      action={t`Use this folder`}
      pendingAction={t`Using this folder`}
      destructive={false}
      pending={pending}
      failure={state.kind === 'refused' ? state.message : null}
      onConfirm={onReplace}
      finalFocus={finalFocus}
    >
      <ul className="flex list-disc flex-col gap-1 ps-5 text-sm">
        <li>
          {t`It doesn't approve deleting anything in the cloud. Files missing from this folder are restored from the cloud, and large sets of changes still wait for your review.`}
        </li>
        <li>{t`Any other reason sync is paused stays until it's resolved.`}</li>
      </ul>
    </ConfirmationDialog>
  );
}
