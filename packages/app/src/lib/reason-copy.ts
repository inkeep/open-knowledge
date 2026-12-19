import type {
  CapabilityReason,
  CommentAuthorship,
  EntitlementLimitName,
  ReasonOf,
} from '@inkeep/openknowledge-core/public-api';
import {
  type BrainActionPermission,
  brainPermissionAction,
  brainPermissionRoles,
} from '@inkeep/openknowledge-core/public-api/brain-permissions';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural } from '@lingui/core/macro';

function onlyOwnersHold(permission: BrainActionPermission): boolean {
  const roles = brainPermissionRoles(brainPermissionAction(permission));
  return roles.length === 1 && roles[0] === 'owner';
}

export type ReadOnlyRemedy = 'ask-owner' | 'subscribe-to-edit' | 'subscribe-to-create-brains';

export type ReasonCopyTable = {
  readonly [Reason in CapabilityReason | ReasonOf<'commentRefusal'> | ReasonOf<'storageRefusal'>]: (
    ...context: never[]
  ) => MessageDescriptor;
};

export const REASON_COPY = {
  insufficient_role: (permission: BrainActionPermission | undefined): MessageDescriptor => {
    switch (permission) {
      case undefined:
        return msg`You don't have permission to do this. Ask a brain Owner or Editor for access.`;
      case 'can_view':
        return msg`You don't have access to this brain. Ask a brain Owner or Editor for access.`;
      case 'can_comment':
        return msg`You can view this brain but not comment on it. Ask a brain Owner or Editor for edit access.`;
      case 'can_share':
        return msg`You can view this brain but not share it. Ask a brain Owner or Editor for edit access.`;
      default:
        return onlyOwnersHold(permission)
          ? msg`Only a brain Owner can do this.`
          : msg`You can view this brain but not change it. Ask a brain Owner or Editor for edit access.`;
    }
  },
  git_operation_in_progress: (): MessageDescriptor =>
    msg`Check the Git operation or branch in this folder.`,
  cloud_unreachable: (): MessageDescriptor =>
    msg`You can change these settings when you reconnect.`,
  settings_unreadable: (): MessageDescriptor =>
    msg`Fix the settings file before making this change.`,
  document_share_only: (): MessageDescriptor =>
    msg`A file shared with you can only be viewed. A brain Owner can give you a role on its brain to edit, comment or share.`,
  company_domain_required: (): MessageDescriptor =>
    msg`You can invite people only while your email is at one of this workspace's approved company domains. Ask an Owner or Admin to invite them.`,
  team_workspace_required: (): MessageDescriptor =>
    msg`This Personal workspace is just for you. To share a brain with others, create a Team workspace and move the brain there.`,
  billing_not_configured: (): MessageDescriptor =>
    msg`This plan can't be bought on this deployment.`,
  workspace_read_only: (remedy: ReadOnlyRemedy = 'ask-owner'): MessageDescriptor => {
    switch (remedy) {
      case 'ask-owner':
        return msg`This workspace is read-only until a workspace owner subscribes.`;
      case 'subscribe-to-edit':
        return msg`This workspace is read-only until it has a subscription. Add a card in Billing to edit.`;
      case 'subscribe-to-create-brains':
        return msg`This workspace is read-only until it has a subscription. Add a card in Billing to create brains.`;
    }
  },
  storage_limit_reached: (limit: EntitlementLimitName): MessageDescriptor => {
    switch (limit) {
      case 'documentStorage':
        return msg`This workspace is out of storage for documents, so no new document was added. Delete documents or upgrade the plan.`;
      case 'assetStorage':
        return msg`This workspace is out of storage for assets, so this asset was not uploaded. Delete assets or upgrade the plan.`;
    }
  },
  storage_full: (): MessageDescriptor =>
    msg`This brain is full. Keep this window open so you don't lose unsaved changes. Delete pages and empty the trash to free space, or start a new brain for more room.`,
  storage_quota_exceeded: (limit: string | undefined): MessageDescriptor =>
    limit === undefined
      ? msg`This file would take the brain past its storage limit, so it was not uploaded.`
      : msg`This file would take the brain past its ${limit} storage limit, so it was not uploaded.`,
  brain_setting_up: (): MessageDescriptor =>
    msg`This brain is still being set up. Try again once it's ready.`,
  brain_reopening: (): MessageDescriptor =>
    msg`This brain is still being restored. It will be ready soon.`,
  brain_creation_failed: (): MessageDescriptor =>
    msg`This brain could not be created. Create it again.`,
  last_owner: (): MessageDescriptor => msg`Make someone else an Owner first.`,
  no_named_role: (): MessageDescriptor =>
    msg`This person has access through the workspace and has no role on this brain to change.`,
  self: (): MessageDescriptor =>
    msg`This is you. To stop being a member, leave the workspace instead.`,
  member_removed: (name: string): MessageDescriptor => msg`${name} is no longer in this workspace.`,
  membership_pending: (): MessageDescriptor =>
    msg`A permission change is still being applied. Try again in a moment.`,
  plan_limit: (maximum: number): MessageDescriptor =>
    msg`This workspace has reached its plan limit of ${plural(maximum, { one: '# brain', other: '# brains' })}.`,
  not_author: (authorship: CommentAuthorship): MessageDescriptor => {
    switch (authorship) {
      case 'thread':
        return msg`Only the person who started this thread can delete it.`;
      case 'message':
        return msg`Only the person who wrote this comment can change or delete it.`;
    }
  },
} as const satisfies ReasonCopyTable;
