import { CLOUD_INTAKE_MAX_ASSET_BYTES } from '@inkeep/openknowledge-core/constants/upload';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import type { BrainOpenState } from '@/lib/brain-open-store';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { CLOUD_ACCOUNT_DELETED_MESSAGE } from '@/lib/cloud-connection-copy';
import type { CloudConvertPreviewFailureReason } from '@/lib/cloud-convert';
import type {
  CloudConvertCategoryKey,
  CloudConvertListedBlockerReason,
  CloudConvertOtherApp,
  CloudConvertPlanLimitBilling,
  CloudConvertProblem,
  CloudConvertStage,
  CloudConvertStartResult,
  CloudConvertStaysLocalKind,
} from '@/lib/desktop-bridge-types';
import { REASON_COPY } from '@/lib/reason-copy';

export const CATEGORY_LABELS: Record<CloudConvertCategoryKey, MessageDescriptor> = {
  documents: msg`Documents`,
  'read-only-pages': msg`Pages too large to edit in cloud`,
  attachments: msg`Attachments`,
  comments: msg`Comments`,
  history: msg`Edit history`,
  settings: msg`Brain settings`,
};

export const STAYS_LOCAL_LABELS: Record<
  Exclude<CloudConvertStaysLocalKind, 'too-large-file'>,
  MessageDescriptor
> = {
  'unstorable-name': msg`Files with names the cloud can't store`,
  'secret-file': msg`Secret files, such as .env files and private keys`,
  'ignored-document': msg`Ignored documents, such as those listed in .gitignore`,
  'legacy-skill': msg`Legacy skill folders`,
  'local-only-setting': msg`Settings for this computer only`,
  'older-history': msg`Older history of templates, folder details and skills`,
  'oversized-history': msg`Edit history too large for the cloud`,
  'oversized-comments': msg`Comments too long for the cloud`,
  'agent-conversations': msg`Agent conversations and commands`,
};

export function planLimitRemedy(billing: CloudConvertPlanLimitBilling): string {
  switch (billing.access) {
    case 'manage':
      return t`Upgrade the plan in the workspace's Billing settings.`;
    case 'none':
      return t`Ask a workspace owner to upgrade the plan.`;
    case 'unknown':
      return t`A workspace owner can upgrade the plan from the workspace Billing settings.`;
  }
}

export function storageLimitRemedy(billing: CloudConvertPlanLimitBilling): string {
  switch (billing.access) {
    case 'manage':
      return t`To make room, delete content in this workspace or upgrade the plan in the workspace's Billing settings.`;
    case 'none':
      return t`To make room, delete content in this workspace or ask a workspace owner to upgrade the plan.`;
    case 'unknown':
      return t`To make room, delete content in this workspace, or a workspace owner can upgrade the plan from the workspace Billing settings.`;
  }
}

export function tooLargeFileLabel(): string {
  const intakeLimit = formatLocalizedFileSize(CLOUD_INTAKE_MAX_ASSET_BYTES);
  return t`Files larger than ${intakeLimit}`;
}

export const BLOCKER_COPY: Record<
  CloudConvertListedBlockerReason,
  { readonly title: MessageDescriptor; readonly nextStep: MessageDescriptor }
> = {
  'name-collision': {
    title: msg`Names that differ only by letter case or accents`,
    nextStep: msg`Rename one file in each pair, then check again.`,
  },
  'history-without-file': {
    title: msg`History for documents whose file is missing`,
    nextStep: msg`Restore these files, then check again.`,
  },
  'folder-already-synced': {
    title: msg`This folder is already linked to another cloud brain`,
    nextStep: msg`Stop syncing it in that cloud brain's Folder sync settings, then check again.`,
  },
  'schema-mismatch': {
    title: msg`This app version doesn't match the cloud`,
    nextStep: msg`Update the app, then check again.`,
  },
};

export function otherAppBlockerCopy(otherApp: CloudConvertOtherApp): {
  readonly title: string;
  readonly nextStep: string;
} {
  if (otherApp.kind === 'command-line-tool') {
    const { command } = otherApp;
    return {
      title: t`The ${command} command-line tool on this computer has files in this folder linked to a cloud brain`,
      nextStep: t`Stop syncing the folder listed here with this command, then check again.`,
    };
  }
  const { name } = otherApp;
  return {
    title: t`${name} on this computer has files in this folder linked to a cloud brain`,
    nextStep: t`Stop syncing the folder listed here in ${name}, or with this command, then check again.`,
  };
}

export const STAGE_LABELS: Record<CloudConvertStage, MessageDescriptor> = {
  preparing: msg`Preparing`,
  creating: msg`Creating cloud brain`,
  uploading: msg`Uploading`,
  checking: msg`Checking`,
  connecting: msg`Connecting folder`,
  ready: msg`Ready`,
  'needs-attention': msg`Needs attention`,
  stopped: msg`Setup stopped`,
  failed: msg`Setup failed`,
};

export const PROBLEM_COPY: Record<CloudConvertProblem, MessageDescriptor> = {
  'create-unconfirmed': msg`Couldn't confirm the change. Check the brain's details before trying again.`,
  'create-conflict': msg`Another brain took this URL first. Try again to get a new one.`,
  'workspace-read-only': REASON_COPY.workspace_read_only(),
  'plan-limit': msg`This workspace has reached a limit of its plan.`,
  'brain-attachment-limit': msg`This brain's attachments are more than one cloud brain can hold. Remove some attachments, then try again.`,
  'workspace-unavailable': msg`This workspace is no longer available.`,
  'permission-denied': msg`You can no longer create brains in this workspace. Ask a workspace admin for access, or choose a different workspace.`,
  'brain-action-permission': msg`You do not have permission to import into this brain. Ask a brain Owner or Editor for edit access.`,
  'brain-action-superseded': msg`Your brain access changed. Ask a brain Owner to check your access before trying again.`,
  'brain-action-stale': msg`Brain permissions could not be checked. Try again shortly.`,
  'sign-in-required': msg`Your cloud sign-in expired or changed to a different account. Try again and sign in with the same account.`,
  'journal-unreadable': msg`OpenKnowledge couldn't read the history of moves to the cloud on this computer. Contact support before trying again.`,
  'receipt-mismatch': msg`The cloud copy didn't match this brain, so nobody can open it. Nothing changed on this computer. Try again.`,
  'schema-mismatch': msg`This version of the app can't move a brain to OpenKnowledge. Update the app, then try again.`,
  'local-busy': msg`Another app or tool is using this brain on this computer. Close it, then try again.`,
  'cloud-unavailable': msg`The cloud service isn't available right now. Try again in a few minutes.`,
  'cloud-open-failed': msg`The cloud brain is ready, but its window couldn't open. Open it to finish setup.`,
  'folder-sync-not-started': msg`The cloud brain is ready, but folder sync couldn't start. Try again.`,
  network: msg`Couldn't reach the cloud. Check your connection, then try again.`,
  unexpected: msg`Something went wrong while moving this brain to the cloud. Try again.`,
};

export type PreviewFailure =
  | Exclude<CloudConvertPreviewFailureReason, 'held-by-open'>
  | 'still-opening'
  | 'open-failed';

export function previewFailure(
  reason: CloudConvertPreviewFailureReason,
  openPhase: BrainOpenState['phase'],
): PreviewFailure {
  if (reason !== 'held-by-open') return reason;
  switch (openPhase) {
    case 'checking':
      return 'still-opening';
    case 'failed':
      return 'open-failed';
    case 'open':
      return 'unavailable';
  }
}

export const PREVIEW_FAILURE_COPY: Record<PreviewFailure, MessageDescriptor> = {
  'not-cloud-edition': msg`Moving a brain to the cloud needs the OpenKnowledge Cloud app.`,
  'not-local-project': msg`Only a local brain can move to the cloud.`,
  'sign-in-required': msg`Sign in to your cloud account to choose where this brain goes.`,
  'sign-in-failed': msg`Sign-in didn't finish. Try again.`,
  'account-deactivated': CLOUD_ACCOUNT_DELETED_MESSAGE,
  'journal-unreadable': PROBLEM_COPY['journal-unreadable'],
  unavailable: msg`Couldn't check this brain right now. Try again.`,
  converting: msg`This brain is already moving to the cloud.`,
  'already-converted': msg`This brain already moved to the cloud.`,
  'still-opening': msg`This brain is still opening. You can move it to the cloud once it finishes.`,
  'open-failed': msg`This brain couldn't finish opening, so it can't move to the cloud.`,
};

type StartFailureReason = Extract<CloudConvertStartResult, { ok: false }>['reason'];

export const START_FAILURE_COPY: Record<StartFailureReason | 'unexpected', MessageDescriptor> = {
  blocked: msg`Some items need attention before this brain can move. Review them, then try again.`,
  busy: msg`This brain is busy with another setup. Wait for it to finish, then try again.`,
  'not-local-project': msg`Only a local brain can move to the cloud.`,
  'sign-in-required': msg`Sign in again to continue.`,
  invalid: msg`Check the workspace and name, then try again.`,
  unexpected: msg`Couldn't start moving this brain to the cloud. Try again.`,
};
