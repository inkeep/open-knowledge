import * as z from 'zod';
import { ACCOUNT_NAME_MAX_LENGTH, CustomAccountNameSchema } from '../account-name.ts';
import {
  CommentDocPathSchema,
  CommentDocumentIdSchema,
  CommentMessageAnswerSchema,
  CommentMessageInputSchema,
  CommentMessageRefSchema,
  CommentThreadAnswerSchema,
  CommentThreadRefSchema,
  CreateCommentThreadRequestSchema,
  commentAnswerFilledIn,
  GUEST_COMMENT_SAVE_DESCRIPTION,
  ListCommentThreadsRequestSchema,
  UpdateCommentThreadRequestSchema,
} from '../comments/v1-contract.ts';
import { CLOUD_ACCOUNT_IMAGE_SOURCES } from '../constants/cloud.ts';
import { LINK_READ_PATHS_MAX } from '../constants/graph.ts';
import {
  BRAIN_SEARCH_QUERY_MAX_LENGTH,
  INVITATION_LIFETIME_DAYS,
  LOCAL_BRAIN_ALIAS,
} from '../public-api-values.ts';
import { IdempotencyKeySchema } from '../resource-ids.ts';
import {
  RemoveAssetLinksRequestSchema,
  RemoveAssetLinksSuccessSchema,
  RewriteAssetLinksRequestSchema,
  RewriteAssetLinksSuccessSchema,
} from '../schemas/api/asset-links.ts';
import {
  BacklinkCountsSuccessSchema,
  BacklinksSuccessSchema,
  DocumentContentSchema,
  DocumentSchema,
  ForwardLinksSuccessSchema,
  LINK_GRAPH_MAX_NODES,
  LinkGraphSuccessSchema,
} from '../schemas/api/document-read.ts';
import {
  DeadLinksSuccessSchema,
  HubsSuccessSchema,
  OrphanModeQuerySchema,
  OrphansSuccessSchema,
} from '../schemas/api/links-orphans.ts';
import { SearchResponseSchema, searchAnswerFilledIn } from '../schemas/api/search.ts';
import {
  SearchRequestSchema,
  TagsForNameSuccessSchema,
  TagsListSuccessSchema,
} from '../schemas/api/tags-search.ts';
import { SLIDE_ASSET_TAG_HEADER } from '../slide-preview-diagnostic.ts';
import {
  DeletedSettingsThemeSchema,
  SETTINGS_THEMES_DEFAULT_ORDER,
  SETTINGS_THEMES_PAGING,
  SETTINGS_THEMES_PER_ACCOUNT,
  SettingsThemeCreateInputSchema,
  SettingsThemeCurrentEtagSchema,
  SettingsThemeIdSchema,
  SettingsThemeListInputSchema,
  SettingsThemeListSchema,
  SettingsThemeSchema,
  settingsThemeInputs,
} from '../theme/settings-themes.ts';
import { AccessCurrentEtagSchema } from './access-etag.ts';
import { endMySession, getMySession, listMySessions } from './account-session-procedures.ts';
import { AGENT_IDENTITY_HEADERS } from './agent-headers.ts';
import { editBrain } from './brain/actions.ts';
import { getBrainAudience, updateBrainAudience } from './brain-audience-procedures.ts';
import {
  CommentPageSchema,
  DocumentHeadingsSchema,
  VersionNotFoundSchema,
} from './brain-content-schemas.ts';
import { listBrainDocumentShares } from './brain-document-share-procedures.ts';
import { BRAIN_LIST_SORT } from './brain-list-sort.ts';
import { createMyBugReport } from './bug-report-procedures.ts';
import { withCapacityNotice } from './capacity-notice.ts';
import {
  ACCESS_APPLIES,
  BrainIdOrAliasSchema,
  BrainPathIdSchema,
  COMPANY_DOMAIN_MANAGERS,
  LOST_LEAVE_RESPONSE,
  WorkspaceRefSchema,
} from './contract-shared.ts';
import { type PublicApiRoute, procedure } from './define.ts';
import {
  addDocumentAccess,
  getDocumentAccess,
  listDocumentAccess,
  removeDocumentAccess,
  updateDocumentAccess,
} from './document-access-procedures.ts';
import { BRAIN_ACCESS_CAUSES } from './errors/causes/brain-access.ts';
import { causes } from './errors/causes/index.ts';
import { ChangedBeforeFailureSchema, FailedDocSchema } from './errors/causes/write-progress.ts';
import { withErrorTypes } from './errors/contract-error-types.ts';
import {
  AccountSettingsAnswerSchema,
  AccountSettingsChangeSchema,
  accountSettingsChangeErrors,
} from './families/account-settings.ts';
import {
  getAssetVersion,
  listAssetVersions,
  restoreAssetVersion,
} from './families/asset-versions.ts';
import {
  findReplaceDocumentContent,
  patchDocumentFrontmatter,
  writeDocumentContent,
} from './families/document-edits.ts';
import {
  createDocument,
  importFile,
  restoreDocumentVersion,
  undoDocumentEdit,
} from './families/document-writes.ts';
import {
  createFolder,
  deleteAsset,
  deleteDocument,
  deleteFolder,
  deleteSymlink,
  duplicateAsset,
  duplicateDocument,
  duplicateFolder,
  moveAsset,
  moveDocument,
  moveFolder,
} from './families/file-actions.ts';
import {
  getFolder,
  getFolderRevisions,
  getSymlink,
  listFiles,
  lookupFolder,
} from './families/files.ts';
import {
  acknowledgeFolderSyncBatch,
  executeFolderSyncOperation,
  finalizeFolderSyncBatch,
  getFolderSyncBatch,
  getFolderSyncCapabilities,
  putFolderSyncBatchPage,
  readFolderSyncSnapshot,
  registerFolderSyncBatch,
  registerFolderSyncBinding,
  replaceFolderSyncBinding,
  sealFolderSyncBatch,
  stageFolderSyncBatch,
} from './families/folder-sync.ts';
import { getBrainServer, getBrainServerStatus } from './families/server.ts';
import { getBrainSettings, updateBrainSettings } from './families/settings.ts';
import {
  BrainApiIdSchema,
  BrainPathSchema,
  brainReadPermission,
  brainRef,
  DocumentPathSchema,
  DocumentVersionParamSchema,
  documentBase,
  documentIdBase,
  documentIdRef,
  memberReadPermission,
  operationTooLarge,
  PUBLIC_API_HOST_COVERAGE,
} from './families/shared.ts';
import {
  deleteSkill,
  duplicateSkill,
  getSkill,
  listSkills,
  moveSkill,
  moveSkillToAgents,
  patchSkill,
  putSkill,
  resolveSkillFork,
} from './families/skills/brain-skills.ts';
import {
  getSkillUpstream,
  importSkill,
  reimportSkill,
  revertSkill,
} from './families/skills/imports.ts';
import { skillRegistryContract } from './families/skills/registry.ts';
import {
  getBrainSpace,
  getBrainSpaceAsset,
  getBrainSpaceDocument,
  listBrainSpaceAssets,
  listBrainSpaceDocuments,
} from './families/space.ts';
import {
  deleteTrashEntry,
  emptyTrash,
  getTrashEntry,
  listTrash,
  restoreTrashEntry,
} from './families/trash.ts';
import {
  completeUpload,
  createUpload,
  deleteUpload,
  endUpload,
  getUpload,
  listUploads,
  lookupAsset,
  readAssetById,
  refreshUploadDescriptors,
} from './families/uploads.ts';
import { FOLDER_SYNC_ADMITTED_ROUTE_HEADERS } from './folder-sync-refusals.ts';
import { BadRequestDetailsSchema, InputValidationIssuesSchema } from './input-validation-issues.ts';
import { IncludeTotalCountSchema } from './list-count.ts';
import { type DefaultOrder, newestFirst } from './list-order.ts';
import { LIST_SORT_ERRORS, reversibleList } from './list-sort.ts';
import {
  brainAction,
  brainGetPermission,
  brainGrantOrPendingCreatorPermission,
  brainMemberAction,
  brainMembership,
  brainRelationAction,
  documentAction,
  type FileActionOptions,
  fileAction,
  fileInvitationMutation,
  invitationKinds,
  type PublicApiPermission,
  workspaceAction,
  workspaceRequirementByInput,
} from './permission.ts';
import { getPlan, getTrialOffer, listPlans, listTrialOffers } from './plan-procedures.ts';
import { responseUnion } from './response-union.ts';
import {
  AcceptedInvitationForYouSchema,
  AccountReactivationSchema,
  AliasSchema,
  BRAIN_ID_DESCRIPTION,
  BrainIdSchema,
  BrainMemberAccessSourceSchema,
  BrainMemberAdditionInputShape,
  BrainMemberIfMatchSchema,
  BrainMemberPageSchema,
  BrainMemberRoleSchema,
  BrainMemberSchema,
  BrainMembersAddedSchema,
  BrainPageSchema,
  BrainSchema,
  booleanQuery,
  CloudBrainAnswerSchema,
  CursorSchema,
  DESCRIPTION_TEXT_RULE,
  DescriptionSchema,
  detailedInputHeaders,
  FileInvitationPreviewSchema,
  InvitationAcceptanceSchema,
  InvitationBrainChangesSchema,
  InvitationCreationInputShape,
  InvitationDeclineSchema,
  InvitationDetailSchema,
  InvitationForYouPageSchema,
  InvitationForYouSchema,
  InvitationIdSchema,
  InvitationKindSchema,
  InvitationListFilterShape,
  InvitationPageSchema,
  InvitationPreviewSchema,
  InvitationRecipientInputSchema,
  InvitationResendSchema,
  InvitationSchema,
  JoinableWorkspacePageSchema,
  LimitSchema,
  MeSchema,
  NameSchema,
  NonnegativeIntegerQuerySchema,
  NotFoundResourceSchema,
  NotificationCursorSchema,
  NotificationIdParamSchema,
  NotificationListLimitSchema,
  NotificationListSchema,
  NotificationMarkReadSchema,
  NotificationSchema,
  NotificationsMarkedReadSchema,
  OpenedBrainSchema,
  PublicBrainMembershipChangeSchema,
  PAGE_PAGINATION as page,
  SentInvitationPageSchema,
  SentInvitationSchema,
  UserIdSchema,
  WorkspaceCompanyDomainPageSchema,
  WorkspaceCreatedSchema,
  WorkspaceIdSchema,
  WorkspaceJoinedSchema,
  WorkspaceMemberPageSchema,
  WorkspaceMemberSchema,
  WorkspacePageSchema,
  WorkspaceSchema,
} from './schemas.ts';
import { listMySharedDocuments } from './shared-document-procedures.ts';
import {
  getBrainSite,
  getSitePage,
  getSiteSnapshot,
  listSitePages,
  publishBrainPage,
  unpublishSitePage,
} from './site-procedures.ts';
import { DocumentVersionSchema, VersionPageSchema } from './version-schemas.ts';
import { manageMembers } from './workspace/actions.ts';
import {
  approveWorkspaceCompanyDomain,
  createBrain,
  createInvitation,
  createWorkspaceBillingCheckout,
  createWorkspaceBillingPortal,
  deleteBrainProcedure,
  deleteWorkspace,
  getWorkspaceCompanyDomain,
  getWorkspaceTrial,
  INVITATION_RESEND_ERRORS,
  INVITATION_REVOCATION_ERRORS,
  invitationResendPermission,
  invitationRevocationPermission,
  leaveWorkspace,
  previewBrainAlias,
  previewBrainTransfer,
  removeWorkspaceCompanyDomain,
  removeWorkspaceMember,
  resendInvitation,
  revokeInvitation,
  transferBrain,
  updateWorkspace,
  updateWorkspaceMemberRole,
  updateWorkspaceTrial,
} from './workspace-management-procedures.ts';

const themeInputs = settingsThemeInputs(
  SettingsThemeIdSchema.meta({
    description:
      'Custom theme ID. Starts with `saved-`. Use the `id` returned when you create or list themes.',
  }),
);

const workspaceScopedListInput = z.strictObject({
  workspaceId: WorkspaceRefSchema,
  cursor: CursorSchema,
  limit: LimitSchema,
  includeTotalCount: IncludeTotalCountSchema,
});

export type WorkspaceScopedListInput = z.output<typeof workspaceScopedListInput>;
export type InvitationListInput = WorkspaceScopedListInput &
  z.output<z.ZodObject<typeof InvitationListFilterShape>> & { readonly sender?: 'me' | undefined };

const documentViewPermission = {
  requires: documentAction('can_view'),
  text: 'Cloud requests require `can_view` on the document through the brain or a document share. Guest Viewers can read shared documents. Local requests need no credentials.',
} as const;
const documentCommentPermission = {
  requires: documentAction('can_comment'),
  text: 'Cloud requests require `can_comment` on the document, inherited from the brain. Guest Viewers cannot read or write comments. Local requests need no credentials.',
} as const;

const commentProjectionText = `Guests without brain access see plain text placeholders for mentions. ${GUEST_COMMENT_SAVE_DESCRIPTION}`;

const commentBodyPermissionText =
  'Guests without brain access cannot mention people, agents or documents (`400`). Mentions inside code are plain text.';
const commentAuthorText =
  'You can edit or delete your own messages from any client, including messages your agent posted for you.';
const commentWriteLocalText = 'On a local server, you need edit access to the document.';
const commentWrite = (text: string, options: FileActionOptions<'comment'> = {}) =>
  fileAction('comment', `${commentWriteLocalText} ${text}`, options);

export const getMe = procedure(
  {
    method: 'GET',
    path: '/v1/me',
    operationId: 'me_get',
    summary: 'Get your account',
    description: 'Returns your account details.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: 'Requires a signed-in account. If the account is deactivated, access tokens return `401`.',
    },
    stability: 'beta',
    effect: 'read',
  },
).output(MeSchema);

const updateMe = procedure(
  {
    method: 'PATCH',
    path: '/v1/me',
    operationId: 'me_update',
    summary: 'Update your account',
    description:
      'Updates your display name or profile picture settings. Omit a field to keep its current value. Returns the updated account in the same format as `me_get`.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: 'Sign in to update your own account.',
    },
    stability: 'beta',
    effect: 'update',
    idempotent: true,
  },
)
  .input(
    z.strictObject({
      name: CustomAccountNameSchema.nullable()
        .optional()
        .meta({
          description: `Display name, at most ${ACCOUNT_NAME_MAX_LENGTH} characters (else \`NAME_TOO_LONG\`), visible, without control, line or paragraph separator, bidirectional, \`U+200B\`, \`U+FEFF\` or stray tag characters. \`null\`, blank or your sign-in name (any length) resets to the provider’s; omit to keep yours.`,
        }),
      imageSource: z.enum(CLOUD_ACCOUNT_IMAGE_SOURCES).optional().meta({
        description:
          'Use `sign_in` to show the photo from your most recent Google or GitHub sign-in. Use `default` to show your initial. Omit to keep your current setting. `null` is invalid.',
      }),
    }),
  )
  .errors({
    BAD_REQUEST: { data: InputValidationIssuesSchema.optional() },
    ...causes('NAME_TOO_LONG'),
  })
  .output(MeSchema);

const reactivateMe = procedure(
  {
    method: 'POST',
    path: '/v1/me/deletion/reactivate',
    operationId: 'me_deletion_reactivate',
    summary: 'Reactivate your account',
    description:
      'Reactivates your account and returns the same details as `me_get`. Signing in alone does not reactivate it.\n\nIf you reactivate within 30 days, your Personal workspace and its contents reopen shortly afterward. After 30 days, the workspace is gone. Ask for new invitations to the Team workspaces in `leftWorkspaces`. Deleted brains and canceled subscriptions stay that way. Republish any pages you want online. Sign in again on desktop, CLI and MCP clients.',
  },
  {
    permission: {
      requires: { kind: 'authenticated-account' },
      text: 'Use the web app to reactivate your account. Access tokens are not accepted. If you get `SESSION_BEFORE_DEACTIVATION`, sign out and sign back in.',
    },
    credentials: 'browser-session',
    stability: 'alpha',
    effect: 'action',
  },
)
  .errors({
    FORBIDDEN: {},
    ...causes('BROWSER_SESSION_REQUIRED', 'ACCOUNT_ACTIVE', 'SESSION_BEFORE_DEACTIVATION'),
  })
  .output(AccountReactivationSchema);

const notificationsPermission =
  'Sign in to access your notifications. Results include only workspaces and brains you can still access. If the permissions check fails (`503`), retry later.';

const listMyNotifications = procedure(
  {
    method: 'GET',
    path: '/v1/me/notifications',
    operationId: 'me_notifications_list',
    summary: 'List your notifications',
    description:
      'Lists notifications without comment text. To find new activity, start at the first page and stop when `updatedAt` is older than the latest timestamp you’ve seen. Editing a reply to mention you moves its notification to the top and marks it unread. The ID stays the same.\n\nSet `includeTotalCount=true` to include `totalCount`. Add `limit=0` to return only the count.',
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'fields',
      keys: [
        { field: 'updatedAt', direction: 'desc' },
        { field: 'id', direction: 'desc' },
      ],
    },
    permission: {
      requires: { kind: 'authenticated-account' },
      text: notificationsPermission,
    },
    stability: 'beta',
    effect: 'read',
    pagination: page,
  },
)
  .input(
    z
      .strictObject({
        workspaceId: WorkspaceIdSchema.optional().meta({
          description: 'Filter by workspace ID only.',
        }),
        unread: booleanQuery.default(false).meta({
          description: 'Only unread notifications.',
        }),
        cursor: NotificationCursorSchema.optional().meta({
          description: 'Use `nextCursor` from the previous page.',
        }),
        limit: NotificationListLimitSchema,
        includeTotalCount: IncludeTotalCountSchema,
      })
      .refine((input) => input.limit > 0 || input.includeTotalCount, {
        error: '`limit=0` returns only `totalCount`, so it needs `includeTotalCount=true`.',
        path: ['limit'],
      }),
  )
  .output(NotificationListSchema);

const getMyNotification = procedure(
  {
    method: 'GET',
    path: '/v1/me/notifications/{notificationId}',
    operationId: 'me_notifications_get',
    summary: 'Get a notification',
    description:
      'Returns a notification without marking it as read. Returns `404` if it’s missing or belongs to someone else.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: notificationsPermission,
    },
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ notificationId: NotificationIdParamSchema }))
  .output(NotificationSchema);

const markMyNotificationsRead = procedure(
  {
    method: 'POST',
    path: '/v1/me/notifications/mark-read',
    operationId: 'me_notifications_markRead',
    summary: 'Mark your notifications read',
    description:
      'Marks notifications as read. Use `kind=notifications` with 1 to 100 `notificationIds`, `kind=thread` with `threadId` and `brainId`, or `kind=workspace` with `workspaceId`.\n\nOnly notifications updated before the request began are affected. If you can’t access any requested item, the entire request fails with `404`.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: 'Sign in to mark your own notifications as read.',
    },
    stability: 'beta',
    effect: 'action',
    idempotent: false,
  },
)
  .errors({ NOT_FOUND: {} })
  .input(NotificationMarkReadSchema)
  .output(NotificationsMarkedReadSchema);

const accountSettingsPermission = {
  requires: { kind: 'authenticated-account' },
  text: 'Sign in to access your own settings.',
} as const;

export const getMySettings = procedure(
  {
    method: 'GET',
    path: '/v1/me/settings',
    operationId: 'me_settings_get',
    summary: 'Get your account settings',
    description:
      'Returns each setting’s value, source and whether you can change it. Settings with source `unusable` return their default value.',
  },
  {
    credentials: 'api-client',
    permission: accountSettingsPermission,
    stability: 'beta',
    effect: 'read',
    mcp: { op: 'get_my_settings' },
  },
).output(AccountSettingsAnswerSchema);

export const updateMySettings = procedure(
  {
    method: 'PATCH',
    path: '/v1/me/settings',
    operationId: 'me_settings_update',
    summary: 'Change your account settings',
    description:
      'Sets or resets account settings in a single update. Either all changes succeed or none do. Other settings stay the same. The last update to each setting wins.',
  },
  {
    credentials: 'api-client',
    permission: accountSettingsPermission,
    stability: 'beta',
    effect: 'update',
    idempotent: true,
    mcp: { op: 'update_my_settings' },
  },
)
  .errors(accountSettingsChangeErrors)
  .input(AccountSettingsChangeSchema)
  .output(AccountSettingsAnswerSchema);

export const listMySettingsThemes = procedure(
  {
    method: 'GET',
    path: '/v1/me/settings/themes',
    operationId: 'me_settings_themes_list',
    summary: 'List your custom themes',
    description: `Lists up to ${SETTINGS_THEMES_PER_ACCOUNT} custom themes per account. ${SETTINGS_THEMES_PAGING}`,
  },
  {
    credentials: 'api-client',
    defaultOrder: SETTINGS_THEMES_DEFAULT_ORDER,
    permission: accountSettingsPermission,
    stability: 'beta',
    effect: 'read',
    pagination: page,
  },
)
  .input(SettingsThemeListInputSchema)
  .output(SettingsThemeListSchema);

export const createMySettingsTheme = procedure(
  {
    method: 'POST',
    path: '/v1/me/settings/themes',
    operationId: 'me_settings_themes_create',
    summary: 'Create a custom theme',
    description: `Creates a custom theme. If the name is taken (\`NAME_TAKEN\`), list your themes to check whether a previous request succeeded. Cloud accounts support up to ${SETTINGS_THEMES_PER_ACCOUNT} themes. Exceeding the limit returns \`ACCOUNT_LIMIT\`.`,
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: accountSettingsPermission,
    stability: 'beta',
    effect: 'create',
  },
)
  .errors(causes('NAME_TAKEN', 'ACCOUNT_LIMIT', 'SETTINGS_UNREADABLE'))
  .input(SettingsThemeCreateInputSchema)
  .output(SettingsThemeSchema);

export const getMySettingsTheme = procedure(
  {
    method: 'GET',
    path: '/v1/me/settings/themes/{themeId}',
    operationId: 'me_settings_themes_get',
    summary: 'Get a custom theme',
    description:
      'Returns a custom theme. If its saved color scheme is invalid, the API returns `SETTINGS_UNREADABLE`.',
  },
  {
    credentials: 'api-client',
    permission: accountSettingsPermission,
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {}, ...causes('SETTINGS_UNREADABLE') })
  .input(themeInputs.get)
  .output(SettingsThemeSchema);

export const updateMySettingsTheme = procedure(
  {
    method: 'PATCH',
    path: '/v1/me/settings/themes/{themeId}',
    operationId: 'me_settings_themes_update',
    summary: 'Change a custom theme',
    description:
      'Replaces the color scheme if `ifMatch` matches the theme’s current `etag`. A stale tag returns `412` with the current `etag`; reread the theme and check that the change still applies before retrying.',
  },
  {
    credentials: 'api-client',
    permission: accountSettingsPermission,
    stability: 'beta',
    effect: 'update',
    idempotent: true,
  },
)
  .errors({
    NOT_FOUND: {},
    PRECONDITION_FAILED: { data: SettingsThemeCurrentEtagSchema },
    ...causes('SETTINGS_UNREADABLE'),
  })
  .input(themeInputs.update)
  .output(SettingsThemeSchema);

export const deleteMySettingsTheme = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: '/v1/me/settings/themes/{themeId}',
    operationId: 'me_settings_themes_delete',
    summary: 'Delete a custom theme',
    description:
      'Permanently deletes the theme if `ifMatch` matches its current `etag`, and returns it as it was. A stale tag returns `412` with the current `etag`; reread the theme and check that you still want to delete it before retrying.',
  },
  {
    credentials: 'api-client',
    permission: accountSettingsPermission,
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
  },
)
  .errors({
    NOT_FOUND: {},
    PRECONDITION_FAILED: { data: SettingsThemeCurrentEtagSchema },
    ...causes('SETTINGS_UNREADABLE'),
  })
  .input(themeInputs.deleteInput)
  .output(DeletedSettingsThemeSchema);

const OpenedBrainIdSchema = BrainIdSchema.meta({
  description: `${BRAIN_ID_DESCRIPTION} For a local server, use its own brain ID or \`${LOCAL_BRAIN_ALIAS}\`.`,
});

const markMyBrainOpened = procedure(
  {
    method: 'POST',
    path: '/v1/me/brains/{brainId}/mark-opened',
    operationId: 'me_brains_markOpened',
    summary: 'Log that you opened a brain',
    description:
      'Records when you opened the brain and returns the timestamp. Call this each time a window or tab opens the brain. In the cloud, `brains_list` includes this value as `lastOpenedAt`.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainMembership,
      text: 'Requires `can_discover` on the workspace and access to the brain. Only your record changes. Local servers return `404` unless `brainId` is their own brain ID or `local`.',
    },
    stability: 'alpha',
    effect: 'action',
    idempotent: true,
    unlisted: true,
  },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ brainId: OpenedBrainIdSchema }))
  .output(OpenedBrainSchema);

const listJoinableWorkspaces = procedure(
  {
    method: 'GET',
    path: '/v1/me/joinable-workspaces',
    operationId: 'me_joinableWorkspaces_list',
    summary: 'List workspaces you can join',
    description:
      'Lists workspaces you can join with `workspaces_join` based on your verified Google Workspace domain, such as `acme.com` for `person@acme.com`. Excludes Personal workspaces, current memberships and workspaces that removed you since you last joined.',
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'natural',
      name: 'newest_workspace',
      reason: 'the most recently created workspace first, then by `id` descending',
    },
    permission: {
      requires: { kind: 'authenticated-account' },
      text: 'Sign in to list workspaces. If `me_get` returns no `companyDomain`, the list is empty.',
    },
    stability: 'beta',
    effect: 'read',
    pagination: page,
  },
)
  .input(
    z.strictObject({
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(JoinableWorkspacePageSchema);

const listMyInvitations = procedure(
  {
    method: 'GET',
    path: '/v1/me/invitations',
    operationId: 'me_invitations_list',
    summary: 'List your pending invitations',
    description:
      'Lists pending invitations to your verified email address. Use `me_invitations_accept` for either kind. Only workspace invitations support `me_invitations_decline`.',
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'fields',
      keys: [
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'desc' },
      ],
    },
    permission: {
      requires: { kind: 'authenticated-account' },
      text: 'Sign in with a verified email address. Unverified addresses return an empty list. The API returns `503` if it can’t locate an invited document.',
    },
    stability: 'beta',
    effect: 'read',
    pagination: page,
    mcp: { fixed: { kind: 'all' } },
  },
)
  .input(
    z.strictObject({
      kind: InvitationKindSchema.optional().meta({
        description:
          'Defaults to `workspace`. Use `document` for document invitations or `all` for both.',
      }),
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(InvitationForYouPageSchema);

const WORKSPACE_USAGE_DISCLOSURE =
  'With `includeUsage`, storage totals and `brainCount` include every brain in the workspace, even those you can’t open.';

const WORKSPACE_LIST_ORDER = reversibleList(newestFirst());

export const listWorkspaces = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces',
    operationId: 'workspaces_list',
    summary: 'List your workspaces',
    description:
      'Lists your workspaces with each ID, alias and your role. The alias is the `scope` in a brain’s `scope/name`. Leaving a workspace does not invalidate your cursor.',
  },
  {
    credentials: 'api-client',
    defaultOrder: WORKSPACE_LIST_ORDER.defaultOrder,
    permission: {
      requires: { kind: 'authenticated-account' },
      text: `Requires a signed-in account. ${WORKSPACE_USAGE_DISCLOSURE}`,
    },
    stability: 'beta',
    effect: 'read',
    pagination: page,
    mcp: {
      summary:
        "List your workspaces with their IDs, aliases and your role; a workspace's alias is the scope in a brain's scope/name",
    },
  },
)
  .input(
    z.strictObject({
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
      includeUsage: booleanQuery.optional().meta({
        description:
          'Includes `documentStorage`, `assetStorage` and `brainCount` with plan limits for each workspace. If billing data is unavailable for any workspace, the entire request returns `500 INTERNAL_SERVER_ERROR`. Omit this flag to list workspaces or use `workspaces_get` to check usage individually.',
      }),
      ...WORKSPACE_LIST_ORDER.shape,
    }),
  )
  .errors(LIST_SORT_ERRORS)
  .output(WorkspacePageSchema);

const getWorkspace = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}',
    operationId: 'workspaces_get',
    summary: 'Get a workspace',
    description:
      'Look up a workspace by ID, alias or former alias. The response includes your role, the plan and available actions. Set `includeUsage` to get storage and brain counts.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: {
        kind: 'workspace-relation',
        requirement: { object: 'workspace', relation: 'can_discover' },
      },
      text: `Requires \`can_discover\` on the workspace (Owner, Admin or Member). ${WORKSPACE_USAGE_DISCLOSURE}`,
    },
    stability: 'beta',
    effect: 'read',
    mcp: {
      summary: 'Get one of your workspaces by its ID or alias, with your role, its plan and usage',
    },
  },
)
  .input(
    z.strictObject({
      workspaceId: WorkspaceRefSchema,
      includeUsage: booleanQuery.optional().meta({
        description:
          'Includes `documentStorage`, `assetStorage` and `brainCount` with plan limits. If billing data is unavailable, the request returns `500 INTERNAL_SERVER_ERROR`. Omit this flag to get workspace details. In that case, the response shows full access and no subscription.',
      }),
    }),
  )
  .output(WorkspaceSchema);

const workspaceCreationDescriptionInput = DescriptionSchema.optional().meta({
  description: `Helps people and agents identify the workspace. ${DESCRIPTION_TEXT_RULE} Omit or leave empty for none.`,
});

const workspaceCreationKindDescription =
  'Determines whether you can invite people or enable company access. Only `team` supports these features. The kind is permanent, even if billing changes. To collaborate, create a Team workspace and use `brains_transfer` to move a brain into it.';

const createWorkspace = procedure(
  {
    method: 'POST',
    inputStructure: 'detailed',
    path: '/v1/workspaces',
    operationId: 'workspaces_create',
    summary: 'Create a workspace',
    description: [
      'Creates a workspace you own and makes it active. The kind is permanent: `team` takes a `name`, returns its `alias` and allows members and company access (`workspaces_companyDomains_approve`); `personal` uses your account name. While `membershipState` is `pending`, actions report `membership_pending`.',
      'A `409` gives `WORKSPACE_MEMBERSHIP_LIMIT` or `PERSONAL_WORKSPACE_LIMIT` (you already have one).',
    ].join('\n\n'),
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'authenticated-account' },
      text: 'Requires a signed-in account.',
    },
    stability: 'beta',
    effect: 'create',
  },
)
  .errors(causes('WORKSPACE_MEMBERSHIP_LIMIT', 'PERSONAL_WORKSPACE_LIMIT', 'CONCURRENT_OPERATION'))
  .input(
    z.strictObject({
      body: z.discriminatedUnion('kind', [
        z
          .strictObject({
            kind: z.literal('personal').meta({ description: workspaceCreationKindDescription }),
            description: workspaceCreationDescriptionInput,
          })
          .meta({
            id: 'PersonalWorkspaceCreation',
            description: 'A Personal workspace to create.',
          }),
        z
          .strictObject({
            kind: z.literal('team').meta({ description: workspaceCreationKindDescription }),
            name: NameSchema.meta({ description: 'Display name of the Team workspace.' }),
            description: workspaceCreationDescriptionInput,
          })
          .meta({
            id: 'TeamWorkspaceCreation',
            description: 'A Team workspace to create, with its name.',
          }),
      ]),
      query: z
        .strictObject({
          includeUsage: booleanQuery.optional().meta({
            description:
              'Includes storage usage and brain count with the initial plan limits. All three counts start at zero.',
          }),
        })
        .optional(),
      params: z.strictObject({}).optional(),
      headers: detailedInputHeaders,
    }),
  )
  .output(WorkspaceCreatedSchema);

const joinWorkspace = procedure(
  {
    method: 'POST',
    path: '/v1/workspaces/{workspaceId}/join',
    operationId: 'workspaces_join',
    summary: 'Join through company access',
    description:
      'Joins a workspace that accepts your Google Workspace domain (see `me_joinableWorkspaces_list`), as a Member with Editor access to Team brains. It also accepts a pending invitation with its role and brains, under `invitations_accept` checks. If the workspace has a per-seat subscription, joining takes a paid seat or buys one, with no charge during its trial. Joining again does nothing; the membership limit returns `409` `WORKSPACE_MEMBERSHIP_LIMIT`.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'company-email-domain', email: 'google-workspace-domain-approved' },
      text: 'Your verified `companyDomain` from `me_get` must match an approved domain. Otherwise the API returns `404`. If the workspace removed you, you need an invitation to rejoin.',
    },
    stability: 'beta',
    effect: 'action',
    idempotent: true,
  },
)
  .errors({
    NOT_FOUND: {},
    SERVICE_UNAVAILABLE: {},
    ...causes(
      'INVITATION_UNUSABLE',
      'ADMINISTRATOR_REQUIRED',
      'BRAIN_ACCESS_BLOCKED',
      'BRAIN_SETTING_UP',
      'CONCURRENT_OPERATION',
      'SEAT_BILLING_REFUSED',
      'BILLING_UNAVAILABLE',
      'WORKSPACE_MEMBERSHIP_LIMIT',
      'MEMBER_LIMIT',
      'MEMBERS_INELIGIBLE',
      'PERSONAL_WORKSPACE',
    ),
  })
  .input(z.strictObject({ workspaceId: WorkspaceRefSchema }))
  .output(WorkspaceJoinedSchema);

const listWorkspaceCompanyDomains = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}/company-domains',
    operationId: 'workspaces_companyDomains_list',
    summary: 'List approved email domains',
    description:
      'Lists approved Google Workspace domains. Users with a matching verified domain can join as Members through `workspaces_join`. Personal workspaces have no approved domains.',
  },
  {
    credentials: 'api-client',
    defaultOrder: { kind: 'fields', keys: [{ field: 'domain', direction: 'asc' }] },
    permission: {
      requires: {
        kind: 'workspace-relation',
        requirement: { object: 'workspace', relation: 'can_update' },
      },
      text: COMPANY_DOMAIN_MANAGERS,
    },
    stability: 'beta',
    effect: 'read',
    pagination: page,
  },
)
  .errors({
    FORBIDDEN: {},
    SERVICE_UNAVAILABLE: {},
  })
  .input(workspaceScopedListInput)
  .output(WorkspaceCompanyDomainPageSchema);

export const listBrains = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}/brains',
    operationId: 'brains_list',
    summary: 'List brains in a workspace',
    description:
      'Lists the brains you can access in this workspace and the actions available on each (`capabilities`). Entries with status `pending` or `reopening` have no available actions yet. `sortBy` and `sortOrder` choose the order; pages read values as they are when each page is read, so a brain opened or counted again between pages can be skipped or listed twice.',
  },
  {
    credentials: 'api-client',
    defaultOrder: BRAIN_LIST_SORT.defaultOrder,
    sortBy: BRAIN_LIST_SORT.sortBy,
    permission: {
      requires: {
        kind: 'workspace-brain-list',
        workspace: { object: 'workspace', relation: 'can_discover' },
        eachReturnedBrain: { object: 'brain', relation: 'member' },
        pendingCreator: { identity: 'brain.createdBy', whileStatus: 'pending' },
        reopeningOwner: { identity: 'accountDeletion.userId', whileStatus: 'reopening' },
      },
      text: 'Requires `can_discover` on the workspace. Even Owners and Admins see only the brains they can access.',
    },
    stability: 'beta',
    effect: 'read',
    pagination: page,
  },
)
  .input(
    workspaceScopedListInput.extend({
      includeUsage: booleanQuery.optional().meta({
        description:
          'Includes the latest `documentStorage` and `assetStorage` counts for each brain. The response always lists Owners. For workspace totals and limits, set `includeUsage` on `workspaces_get` or `workspaces_list`.',
      }),
      ...BRAIN_LIST_SORT.shape,
    }),
  )
  .errors(LIST_SORT_ERRORS)
  .output(BrainPageSchema);

const BRAIN_READ_INCLUDE_USAGE =
  'Includes the latest `documentStorage` and `assetStorage` counts unless creation `failed`. For workspace totals and limits, set `includeUsage` on `workspaces_get` or `workspaces_list`.';

const ProjectReadIncludeUsageSchema = booleanQuery
  .optional()
  .meta({ description: BRAIN_READ_INCLUDE_USAGE });

const BrainReadIncludeUsageSchema = booleanQuery.optional().meta({
  description: `${BRAIN_READ_INCLUDE_USAGE} Local servers ignore this flag and omit \`usage\`.`,
});

const PROJECT_READ_DESCRIPTION =
  'Returns the brain’s ID, workspace, name, alias, status and available actions (`capabilities`). Each unavailable action includes a reason. Retry with backoff if the permissions check fails (`503`).';

const BRAIN_READ_DESCRIPTION = `${PROJECT_READ_DESCRIPTION} After \`brains_create\`, poll every 1 to 2 seconds until \`status\` is \`ready\` or \`failed\`. For a local brain, the response contains \`kind\` set to \`local\`, the ID, name, alias, description and \`folder\`.\n\n${PUBLIC_API_HOST_COVERAGE['local-server-and-cloud']}`;

export const getBrain = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}',
    operationId: 'brains_get',
    summary: 'Get a brain',
    description: BRAIN_READ_DESCRIPTION,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainGetPermission.requires,
      text: `**Cloud** ${brainGetPermission.text}\n\n**Local** No credentials required.`,
    },
    stability: 'beta',
    effect: 'read',
    mcp: {
      summary:
        "Get a brain's ID, workspace, name, alias and status, with your permitted actions in it",
    },
  },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ brainId: BrainApiIdSchema, includeUsage: BrainReadIncludeUsageSchema }))
  .output(BrainSchema);

const getWorkspaceBrain = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}/brains/{brainId}',
    operationId: 'workspaces_brains_get',
    summary: 'Get a brain by ID or alias',
    description: `Both \`workspaceId\` and \`brainId\` accept an ID or alias. Exact IDs take precedence over aliases. If brain creation failed, this lookup returns \`404\`.\n\n${PROJECT_READ_DESCRIPTION}`,
  },
  {
    credentials: 'api-client',
    permission: brainGrantOrPendingCreatorPermission,
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {} })
  .input(
    z.strictObject({
      workspaceId: WorkspaceRefSchema,
      brainId: BrainIdOrAliasSchema,
      includeUsage: ProjectReadIncludeUsageSchema,
    }),
  )
  .output(CloudBrainAnswerSchema);

const commentBase = '/v1/brains/{brainId}/comments';
const commentThread = `${commentBase}/{threadId}`;
const commentMessage = `${commentThread}/messages/{messageId}`;
const commentBrain = { brainId: BrainApiIdSchema };
const CommentMissingSchema = z
  .object({
    resource: z.enum(['document', 'thread', 'message', 'brain']).meta({
      description:
        'The missing document, comment thread or message, or `brain` when the brain is missing or you can’t access it.',
    }),
  })
  .meta({ id: 'CommentResource', description: 'Which resource was not found.' });
const CommentTooLargeSchema = z
  .object({ committed: z.literal(false).meta({ description: 'Nothing was saved.' }) })
  .meta({ id: 'CommentTooLarge', description: 'The comment is longer than a comment accepts.' })
  .optional();
const commentReadProcedure = (...[route, meta]: Parameters<typeof procedure>) =>
  procedure(route, { earlierAnswer: commentAnswerFilledIn, ...meta }).errors({
    NOT_FOUND: { data: CommentMissingSchema.optional() },
    ...BRAIN_ACCESS_CAUSES,
    ...causes('STORAGE_ERROR'),
    PAYLOAD_TOO_LARGE: { data: CommentTooLargeSchema },
  });
function declaresAuthorOnly(permission: PublicApiPermission): boolean {
  const { requires } = permission;
  return (
    requires?.kind === 'action' &&
    requires.resource === 'document' &&
    requires.authorOnly !== undefined
  );
}

const commentWriteProcedure = (...[route, meta]: Parameters<typeof procedure>) =>
  procedure(route, { earlierAnswer: commentAnswerFilledIn, ...meta }).errors({
    NOT_FOUND: { data: CommentMissingSchema.optional() },
    ...BRAIN_ACCESS_CAUSES,
    ...causes(
      'STORAGE_ERROR',
      'STORAGE_FULL',
      'IDEMPOTENCY_KEY_REUSED',
      'COMMENT_LAST_MESSAGE',
      'COMMENT_PASSAGE_NOT_FOUND',
    ),
    ...(declaresAuthorOnly(meta.permission) ? causes('NOT_AUTHOR') : {}),
    PAYLOAD_TOO_LARGE: { data: CommentTooLargeSchema },
  });
const commentThreadRef = { ...commentBrain, ...CommentThreadRefSchema.shape };
const commentMessageRef = { ...commentBrain, ...CommentMessageRefSchema.shape };
const commentDocumentChoice = <T extends { readonly documentId?: string; readonly path?: string }>(
  input: T,
) => (input.documentId === undefined) !== (input.path === undefined);

const documentReadFailures = 'If the document cannot be opened (`413`), do not retry.';
const missingDocumentById =
  'An unknown or deleted document ID returns `404`. The API never interprets the ID as a path.';
const missingDocumentByPath = 'Missing paths, folders and assets return `404`.';

const SlideSourceETagSchema = z
  .string()
  .min(1)
  .meta({ description: 'ETag of the deck and its images for this reader.' });
const getDocument = procedure(
  {
    method: 'GET',
    path: documentIdBase,
    operationId: 'brains_documents_get',
    summary: 'Get a document',
    description: `Returns document metadata. Use \`brains_documents_content_get\` to read the source. ${missingDocumentById}`,
  },
  {
    credentials: 'api-client',
    permission: documentViewPermission,
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: { data: NotFoundResourceSchema }, ...causes('BRAIN_BUSY') })
  .input(z.strictObject(documentIdRef))
  .output(DocumentSchema);

const lookupDocument = procedure(
  {
    method: 'GET',
    path: `${documentBase}/lookup`,
    operationId: 'brains_documents_lookup',
    summary: 'Look up a document by its path',
    description: `Returns the same metadata as \`brains_documents_get\` using a path instead of an ID. ${missingDocumentByPath}`,
  },
  {
    credentials: 'api-client',
    permission: documentViewPermission,
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({
    NOT_FOUND: { data: NotFoundResourceSchema },
    ...causes('BRAIN_BUSY', 'RESERVED_DOC_NAME'),
  })
  .input(z.strictObject({ ...brainRef, path: DocumentPathSchema }))
  .output(DocumentSchema);

const getDocumentContent = procedure(
  {
    method: 'GET',
    path: `${documentIdBase}/content`,
    operationId: 'brains_documents_content_get',
    summary: 'Get document source by ID',
    description: `Returns the current source, including frontmatter, along with the document’s metadata and \`etag\`. For open documents, the source includes live edits. Use \`etag\` as \`ifMatch\` on your next edit. ${missingDocumentById} ${documentReadFailures}`,
  },
  {
    credentials: 'api-client',
    permission: documentViewPermission,
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({
    ...operationTooLarge,
    NOT_FOUND: { data: NotFoundResourceSchema },
    ...causes('BRAIN_BUSY'),
  })
  .input(z.strictObject(documentIdRef))
  .output(DocumentContentSchema);

const lookupDocumentContent = procedure(
  {
    method: 'GET',
    path: `${documentBase}/content`,
    operationId: 'brains_documents_content_lookup',
    summary: 'Get document source by path',
    description: `Returns the same source, metadata and \`etag\` as \`brains_documents_content_get\`. Use \`document.id\` for future requests. ${missingDocumentByPath} ${documentReadFailures}`,
  },
  {
    credentials: 'api-client',
    permission: documentViewPermission,
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({
    ...operationTooLarge,
    NOT_FOUND: { data: NotFoundResourceSchema },
    ...causes('BRAIN_BUSY', 'RESERVED_DOC_NAME'),
  })
  .input(z.strictObject({ ...brainRef, path: DocumentPathSchema }))
  .output(DocumentContentSchema);

const getDocumentSlideSource = procedure(
  {
    method: 'GET',
    inputStructure: 'detailed',
    outputStructure: 'detailed',
    path: `${documentIdBase}/slide-source`,
    operationId: 'brains_documents_slideSource_get',
    summary: 'Get the source of a slide deck',
    description: `Returns the saved source of the document with the images it shows, for the desktop app's slide preview. A deck the preview refuses returns \`400\` with \`data.diagnostic\`. ${missingDocumentById}`,
  },
  {
    credentials: 'api-client',
    permission: { requires: brainMembership, text: memberReadPermission },
    stability: 'beta',
    effect: 'read',
    unlisted: true,
    headers: [
      {
        name: 'If-None-Match',
        description:
          'Send the `ETag` of your copy. If the deck and its images are unchanged, the server returns `304` with no body.',
      },
      {
        name: SLIDE_ASSET_TAG_HEADER,
        description:
          'Send the previous `assetTag` to reuse its images. If they are unchanged, the response omits them and sets `assetsReused`.',
      },
    ],
  },
)
  .errors({
    BAD_REQUEST: { data: BadRequestDetailsSchema.optional() },
    ...causes('SLIDE_SOURCE_REFUSED'),
    NOT_FOUND: { data: NotFoundResourceSchema },
  })
  .input(
    z.strictObject({
      params: z.strictObject(documentIdRef),
      query: z.strictObject({}).optional(),
      headers: detailedInputHeaders,
      body: z.undefined().optional(),
    }),
  )
  .output(
    z.discriminatedUnion('status', [
      z.object({
        status: z.literal(200),
        headers: z.object({
          etag: SlideSourceETagSchema,
          'content-type': z.literal('application/json'),
        }),
        body: z
          .custom<ReadableStream<Uint8Array>>((body) => body instanceof ReadableStream)
          .meta({
            description: 'A JSON slide source snapshot, streamed.',
          }),
      }),
      z.object({
        status: z.literal(304).meta({
          description: 'The deck and its images match the `ETag` sent as `If-None-Match`. No body.',
        }),
        headers: z.object({ etag: SlideSourceETagSchema }),
      }),
    ]),
  );

const storedFileVersions = `You can read a deleted document’s history until it leaves the trash. After that, requests return \`404\`. For assets, use \`GET /v1/brains/{brainId}/assets/{assetId}/versions\`.`;

const VersionHistoryNotFoundSchema = z
  .object({
    resource: NotFoundResourceSchema.shape.resource.meta({
      description: 'Identifies the missing resource. The document lookup includes the trash.',
    }),
  })
  .meta({ id: 'VersionHistoryResource', description: 'Which resource was not found.' });

const listDocumentVersions = procedure(
  {
    method: 'GET',
    path: `${documentIdBase}/versions`,
    operationId: 'brains_documents_versions_list',
    summary: 'List document versions',
    description: `Groups edits into periods that end after a minute of inactivity. Compare each period’s final \`version\` with \`previousVersion\` to see what changed.\n\n${storedFileVersions} If history is temporarily unavailable, the API returns \`503\`.`,
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'natural',
      name: 'history',
      reason: 'newest first, by where each entry ends in the document’s history',
    },
    permission: { requires: brainMembership, text: memberReadPermission },
    stability: 'beta',
    effect: 'read',
    pagination: page,
  },
)
  .errors({
    NOT_FOUND: { data: VersionHistoryNotFoundSchema },
    SERVICE_UNAVAILABLE: {},
  })
  .input(
    z.strictObject({
      ...documentIdRef,
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(VersionPageSchema);

const getDocumentVersion = procedure(
  {
    method: 'GET',
    path: `${documentIdBase}/versions/{version}`,
    operationId: 'brains_documents_versions_get',
    summary: 'Get a document version’s source',
    description: `Returns the full source at a specific version. Use \`version\` or \`previousVersion\` from the history, or a version from an \`exec\` read.\n\n${storedFileVersions} A \`410\` means the version is gone. For \`503\`, retry after the delay in \`Retry-After\`.`,
  },
  {
    credentials: 'api-client',
    permission: { requires: brainMembership, text: memberReadPermission },
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({
    NOT_FOUND: { data: VersionNotFoundSchema },
    ...causes('VERSION_UNREADABLE', 'HISTORY_UNAVAILABLE'),
  })
  .input(z.strictObject({ ...documentIdRef, version: DocumentVersionParamSchema }))
  .output(DocumentVersionSchema);

const listDocumentHeadings = procedure(
  {
    method: 'GET',
    path: `${documentIdBase}/headings`,
    operationId: 'brains_documents_headings_list',
    summary: 'List document headings',
    description: `Lists headings with anchor slugs in document order, with document metadata; text documents have none. On \`412\`, headings changed: restart. ${missingDocumentById} ${documentReadFailures}`,
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'natural',
      name: 'document_order',
      reason: 'document order, from the first heading to the last',
    },
    permission: documentViewPermission,
    stability: 'beta',
    effect: 'read',
    pagination: page,
  },
)
  .errors({
    ...operationTooLarge,
    NOT_FOUND: { data: NotFoundResourceSchema },
    PRECONDITION_FAILED: {},
    ...causes('BRAIN_BUSY'),
  })
  .input(
    z.strictObject({
      ...documentIdRef,
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(DocumentHeadingsSchema);

const assetLinkBase = '/v1/brains/{brainId}/asset-links';
const assetLinkPermission = brainAction(
  editBrain,
  'OpenKnowledge credits each edit to you. Local requests need no credentials.',
);
const assetLinkFailures =
  'Edits stop at the first error. Check `data` for completed edits and `failedDoc` for the document it stopped at. Retries skip completed edits. A `409` indicates an edit conflict, `503` means storage is busy and `507` means storage is full.';
const assetLinkErrors = (edited: 'rewrittenDocs' | 'removedDocs', id: string) => {
  const progress = z
    .object({
      [edited]: ChangedBeforeFailureSchema,
      failedDoc: FailedDocSchema.optional(),
    })
    .meta({ id: `${id}Stopped`, description: 'The documents changed before the edit stopped.' });
  return {
    NOT_FOUND: {},
    ...BRAIN_ACCESS_CAUSES,
    ...causes(
      'STORE_REFUSED',
      'FRONTMATTER_MALFORMED',
      'CONCURRENT_OVERWRITE_REFUSED',
      'STORAGE_FULL',
      'STORAGE_LIMIT_REACHED',
      'TOO_MANY_AGENT_SESSIONS',
    ),
    PAYLOAD_TOO_LARGE: { data: progress },
    SERVICE_UNAVAILABLE: { data: progress.optional() },
  };
};

const rewriteAssetLinks = procedure(
  {
    method: 'POST',
    path: `${assetLinkBase}/rewrite`,
    operationId: 'brains_assetLinks_rewrite',
    summary: 'Update links to a moved asset',
    description: `Updates links, embeds and cover images from \`fromPath\` to \`toPath\` in the specified documents. This does not move the asset or check the destination. The response lists missing documents and documents with no matching links as skipped. You can safely repeat the request.\n\n${assetLinkFailures}`,
  },
  {
    credentials: 'api-client',
    permission: assetLinkPermission,
    stability: 'beta',
    effect: 'action',
    idempotent: true,
    headers: FOLDER_SYNC_ADMITTED_ROUTE_HEADERS,
    unlisted: true,
  },
)
  .errors(assetLinkErrors('rewrittenDocs', 'AssetLinkRewrite'))
  .input(z.strictObject({ brainId: BrainApiIdSchema, ...RewriteAssetLinksRequestSchema.shape }))
  .output(RewriteAssetLinksSuccessSchema);

const removeAssetLinks = procedure(
  {
    method: 'POST',
    path: `${assetLinkBase}/remove`,
    operationId: 'brains_assetLinks_remove',
    summary: 'Remove asset links from documents',
    description: `Removes links, images, embeds, HTML references and cover images that point to any of the specified \`paths\`. Also removes their link or alt text and any lines left empty. Plain wiki links stay intact. The API neither checks nor deletes the assets.\n\nThe response lists missing documents and documents without matching references as skipped. You can safely repeat the request.\n\n${assetLinkFailures}`,
  },
  {
    credentials: 'api-client',
    permission: assetLinkPermission,
    stability: 'beta',
    effect: 'action',
    idempotent: true,
    headers: FOLDER_SYNC_ADMITTED_ROUTE_HEADERS,
    unlisted: true,
  },
)
  .errors(assetLinkErrors('removedDocs', 'AssetLinkRemoval'))
  .input(z.strictObject({ brainId: BrainApiIdSchema, ...RemoveAssetLinksRequestSchema.shape }))
  .output(RemoveAssetLinksSuccessSchema);

const searchBrain = procedure(
  {
    method: 'QUERY',
    path: '/v1/brains/{brainId}/search',
    operationId: 'brains_search',
    summary: 'Search brain content',
    description:
      'Returns matching documents, folders and assets with their IDs. Cloud search reflects edits within about a minute, and there one- or two-character Chinese, Japanese or Korean queries match document text only at word starts. On `503` `DERIVED_INDEX_BUILDING` or `DERIVED_INDEX_UNAVAILABLE`, follow `Retry-After` when present; on `400` `SEARCH_TOO_BROAD`, narrow the query.',
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'natural',
      name: 'relevance',
      reason: 'best match first, then equal matches by `path` ascending, then by `id` ascending',
    },
    permission: brainReadPermission,
    stability: 'beta',
    effect: 'read',
    earlierAnswer: searchAnswerFilledIn,
  },
)
  .errors({
    ...BRAIN_ACCESS_CAUSES,
    NOT_FOUND: {},
    GATEWAY_TIMEOUT: {},
    ...causes(
      'SEARCH_TOO_BROAD',
      'DERIVED_INDEX_BUILDING',
      'DERIVED_INDEX_UNAVAILABLE',
      'DERIVED_INDEX_PAUSED',
      'FEATURE_DISABLED',
    ),
  })
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      query: z
        .string()
        .trim()
        .min(1)
        .max(BRAIN_SEARCH_QUERY_MAX_LENGTH)
        .meta({ description: 'Text to search for.' }),
      intent: SearchRequestSchema.shape.intent,
      ranking: SearchRequestSchema.shape.ranking,
      scopes: SearchRequestSchema.shape.scopes,
      limit: z.number().int().min(1).max(100).default(20).meta({
        description: 'Maximum number of ranked matches to return.',
      }),
    }),
  )
  .output(SearchResponseSchema.meta({ description: 'Ranked brain search results.' }));

const linkBase = '/v1/brains/{brainId}/links';
const tagBase = '/v1/brains/{brainId}/tags';
const linkIndexAvailability =
  'Results lag edits; unindexable documents keep stale links and tags (see `unindexedDocuments` on backlinks). A `503` without `Retry-After` means the index is unavailable.';
const allHostsLinkIndexRead = (route: PublicApiRoute) =>
  procedure(
    {
      ...route,
      description: `${route.description}\n\n${linkIndexAvailability} ${PUBLIC_API_HOST_COVERAGE['all-hosts']}`,
    },
    {
      credentials: 'api-client',
      permission: brainReadPermission,
      stability: 'beta',
      effect: 'read',
    },
  ).errors({ ...BRAIN_ACCESS_CAUSES, NOT_FOUND: {}, ...causes('DERIVED_INDEX_BUILDING') });
const documentPathOrder = {
  kind: 'fields',
  keys: [{ field: 'path', direction: 'asc', comparison: 'code_point' }],
} as const satisfies DefaultOrder;
const linkListPaging = 'On `412`, restart.';
const linkIndexListDescription = (description: string) =>
  `${description}\n\n${linkListPaging} ${linkIndexAvailability} ${PUBLIC_API_HOST_COVERAGE['all-hosts']}`;
const linkIndexListErrors = {
  ...BRAIN_ACCESS_CAUSES,
  NOT_FOUND: {},
  PRECONDITION_FAILED: {},
  ...causes('DERIVED_INDEX_BUILDING'),
};
const allHostsLinkIndexList = ({
  defaultOrder,
  ...route
}: PublicApiRoute & { defaultOrder: DefaultOrder }) =>
  procedure(
    { ...route, description: linkIndexListDescription(route.description) },
    {
      credentials: 'api-client',
      defaultOrder,
      permission: brainReadPermission,
      stability: 'beta',
      effect: 'read',
      pagination: page,
    },
  ).errors(linkIndexListErrors);
const linkingDocumentViewPermission = {
  requires: documentAction('can_view'),
  text: 'Cloud requests require `can_view` on the linking document through the brain or a document share. A Guest Viewer of the linking document sees its external links and its links to documents shared with them, and no `assets`. Local requests need no credentials.',
} as const;
const linkListPage = { cursor: CursorSchema, limit: LimitSchema };
const rankedLinkListShift = 'Shifting counts can repeat or skip items.';
const excalidrawEmbedsLeftOut = 'Excalidraw embeds are not links.';
const linkedPageMissing = 'Folders, assets, deleted documents and missing paths return `404`.';
const linkedDocumentPath = (description: string) =>
  BrainPathSchema.meta({
    description: `${description} Include the file extension in the path relative to the brain, such as \`guides/setup.md\`. ${linkedPageMissing}`,
  });

const listBacklinks = allHostsLinkIndexList({
  method: 'GET',
  path: `${linkBase}/backlinks`,
  operationId: 'brains_links_backlinks_list',
  defaultOrder: documentPathOrder,
  summary: 'List backlinks to a document',
  description:
    'Lists documents linking here, with heading anchors; before moving, renaming or deleting the target, also check `unindexedDocuments`.',
})
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      path: linkedDocumentPath('The linked document.'),
      ...linkListPage,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(BacklinksSuccessSchema);

const countBacklinks = allHostsLinkIndexRead({
  method: 'QUERY',
  path: `${linkBase}/backlink-counts`,
  operationId: 'brains_links_backlinkCounts_get',
  summary: 'Count document backlinks',
  description:
    'Counts the documents that link to each requested path. If the document doesn’t exist, `counts` omits its path.',
})
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      paths: z.array(BrainPathSchema).min(1).max(LINK_READ_PATHS_MAX).meta({
        description:
          'Paths relative to the brain. Include each file extension, as in `guides/setup.md`.',
      }),
    }),
  )
  .output(BacklinkCountsSuccessSchema);

const listForwardLinks = procedure(
  {
    method: 'GET',
    path: `${linkBase}/forward`,
    operationId: 'brains_links_forward_list',
    summary: 'List links in a document',
    description: linkIndexListDescription(
      `Lists each linked document, folder and URL once (\`missing_document\` if missing); once indexed, page one adds files in \`assets\`. ${excalidrawEmbedsLeftOut}`,
    ),
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'natural',
      name: 'link_target',
      reason: 'documents and folders by `target` ascending, then URLs by `url` ascending',
    },
    permission: linkingDocumentViewPermission,
    stability: 'beta',
    effect: 'read',
    pagination: page,
  },
)
  .errors(linkIndexListErrors)
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      path: linkedDocumentPath('The linking document.'),
      ...linkListPage,
      includeSourceLinks: booleanQuery.optional().meta({
        description: 'Include the source links that resolve to each linked document.',
      }),
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(ForwardLinksSuccessSchema);

const getLinkGraph = allHostsLinkIndexRead({
  method: 'GET',
  path: `${linkBase}/graph`,
  operationId: 'brains_links_graph_get',
  summary: 'Get the brain link graph',
  description: `Returns the graph of linked documents, folders and URLs, one edge per link; \`path\` with \`degrees\` limits it, and over ${LINK_GRAPH_MAX_NODES} nodes sets \`truncated\`. ${excalidrawEmbedsLeftOut}`,
})
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      path: linkedDocumentPath(
        'Center the graph on this document. Required with `degrees`.',
      ).optional(),
      degrees: NonnegativeIntegerQuerySchema.optional().meta({
        description: 'How many links away from `path` to include. Required with `path`.',
      }),
    }),
  )
  .output(LinkGraphSuccessSchema);

const listDeadLinks = allHostsLinkIndexList({
  method: 'QUERY',
  inputStructure: 'detailed',
  path: `${linkBase}/dead`,
  operationId: 'brains_links_dead_list',
  defaultOrder: {
    kind: 'natural',
    name: 'most_linked',
    reason: 'most `sources` first, then by `target` ascending',
  },
  summary: 'List broken document links',
  description: `Groups broken links by target with their linking documents; \`cursor\` and \`limit\` go in the query, sources in the body. ${rankedLinkListShift}`,
})
  .input(
    z.strictObject({
      params: z.strictObject({ brainId: BrainApiIdSchema }),
      query: z.strictObject({ ...linkListPage, includeTotalCount: IncludeTotalCountSchema }),
      headers: detailedInputHeaders,
      body: z
        .strictObject({
          sourcePaths: z
            .array(BrainPathSchema)
            .max(LINK_READ_PATHS_MAX)
            .optional()
            .meta({
              description: `Limit results to links from these documents. Use paths relative to the brain, including extensions, such as \`guides/setup.md\`. Omit for the whole brain. An empty list returns no links. ${linkedPageMissing}`,
            }),
        })
        .optional(),
    }),
  )
  .output(DeadLinksSuccessSchema);

const listOrphanDocuments = allHostsLinkIndexList({
  method: 'GET',
  path: `${linkBase}/orphans`,
  operationId: 'brains_links_orphans_list',
  defaultOrder: documentPathOrder,
  summary: 'List Markdown documents without links',
  description: `Lists Markdown documents without incoming links, outgoing links or both (default); outgoing counts missing documents, not URLs.`,
})
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      mode: OrphanModeQuerySchema,
      ...linkListPage,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(OrphansSuccessSchema);

const listHubDocuments = allHostsLinkIndexList({
  method: 'GET',
  path: `${linkBase}/hubs`,
  operationId: 'brains_links_hubs_list',
  defaultOrder: {
    kind: 'fields',
    keys: [
      { field: 'count', direction: 'desc' },
      { field: 'target', direction: 'asc', comparison: 'code_point' },
    ],
  },
  summary: 'List the most-linked targets',
  description: `Counts documents linking to each target, folders and missing documents included. ${excalidrawEmbedsLeftOut} ${rankedLinkListShift}`,
})
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      ...linkListPage,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(HubsSuccessSchema);

const listTags = allHostsLinkIndexList({
  method: 'GET',
  path: tagBase,
  operationId: 'brains_tags_list',
  defaultOrder: {
    kind: 'fields',
    keys: [{ field: 'name', direction: 'asc', comparison: 'code_point' }],
  },
  summary: 'List brain tags',
  description:
    'Lists tags from frontmatter and text, with document counts; a nested tag such as `guides/setup` adds its parent `guides` with `isLeaf` `false`.',
})
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      ...linkListPage,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(TagsListSuccessSchema);

const listTaggedDocuments = allHostsLinkIndexList({
  method: 'GET',
  path: `${tagBase}/documents`,
  operationId: 'brains_tags_documents_list',
  defaultOrder: documentPathOrder,
  summary: 'List documents by tag',
  description: 'Lists documents with this tag or a child tag, along with the matching tags.',
})
  .input(
    z.strictObject({
      brainId: BrainApiIdSchema,
      name: z
        .string()
        .min(1)
        .meta({ description: 'Tag name, such as `guides` or `guides/setup`.' }),
      ...linkListPage,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(TagsForNameSuccessSchema);

const listComments = commentReadProcedure(
  {
    method: 'GET',
    path: commentBase,
    operationId: 'brains_comments_list',
    summary: 'List brain comment threads',
    description:
      'Lists threads, messages and highlighted passages. Filter by status or by document using `documentId` or `path`.' +
      ' ' +
      commentProjectionText,
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'fields',
      keys: [
        { field: 'createdAt', direction: 'desc' },
        { field: 'id', direction: 'asc' },
      ],
    },
    permission: {
      requires: {
        kind: 'document-comment-list',
        targetedDocument: { object: 'document', relation: 'can_comment' },
        unscopedBrain: brainRelationAction('can_comment'),
      },
      text: 'Cloud requests require `can_comment` on the specified document or, if omitted, on the brain. Guest Viewers cannot read comments. Local requests need no credentials.',
    },
    stability: 'beta',
    effect: 'read',
    pagination: page,
  },
)
  .input(
    z
      .strictObject({
        ...commentBrain,
        ...ListCommentThreadsRequestSchema.shape,
        path: CommentDocPathSchema.optional(),
        cursor: CursorSchema,
        limit: LimitSchema,
        includeTotalCount: IncludeTotalCountSchema,
      })
      .refine((input) => input.documentId === undefined || input.path === undefined, {
        error: 'Pass documentId or path, not both.',
        path: ['documentId'],
      }),
  )
  .output(CommentPageSchema);

const createComment = commentWriteProcedure(
  {
    method: 'POST',
    path: commentBase,
    operationId: 'brains_comments_create',
    summary: 'Create a comment thread',
    description:
      `Starts a thread on the document named by \`documentId\` or \`path\`; retry with the same \`idempotencyKey\`, which another thread cannot reuse (\`409\`). Agent passage comments require an exact \`quote\` of one passage, with \`prefix\` or \`suffix\` for repeated text; ambiguous ones return \`400\`.` +
      ' ' +
      commentProjectionText,
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: commentWrite(
      `${commentBodyPermissionText} You own the new thread. ${commentAuthorText}`,
    ),
    stability: 'beta',
    effect: 'create',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: false,
  },
)
  .input(
    z
      .strictObject({
        ...commentBrain,
        ...CreateCommentThreadRequestSchema.shape,
        documentId: CommentDocumentIdSchema.optional(),
        path: CommentDocPathSchema.optional(),
        idempotencyKey: IdempotencyKeySchema.optional().meta({
          description:
            'Send a UUID with your first request. Retry with the same UUID and original text to get the current thread. Without a key, each request starts a new thread.',
        }),
      })
      .refine(commentDocumentChoice, {
        error: 'Pass exactly one of documentId or path.',
        path: ['documentId'],
      }),
  )
  .output(CommentThreadAnswerSchema);

const getComment = commentReadProcedure(
  {
    method: 'GET',
    path: commentThread,
    operationId: 'brains_comments_get',
    summary: 'Get a comment thread',
    description:
      'Returns a thread and its messages. Hidden threads return `404`. If you can view the document but can’t comment, the API returns `403`.' +
      ' ' +
      commentProjectionText,
  },
  {
    credentials: 'api-client',
    permission: documentCommentPermission,
    stability: 'beta',
    effect: 'read',
  },
)
  .input(z.strictObject(commentThreadRef))
  .output(CommentThreadAnswerSchema);

const updateComment = commentWriteProcedure(
  {
    method: 'PATCH',
    path: commentThread,
    operationId: 'brains_comments_update',
    summary: 'Resolve or reopen a comment thread',
    description:
      'Resolves or reopens a thread. Retrying overwrites any later status change.' +
      ' ' +
      commentProjectionText,
  },
  {
    credentials: 'api-client',
    permission: commentWrite('Anyone with comment access can resolve or reopen a visible thread.'),
    stability: 'beta',
    effect: 'update',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: true,
  },
)
  .input(z.strictObject({ ...commentThreadRef, ...UpdateCommentThreadRequestSchema.shape }))
  .output(CommentThreadAnswerSchema);

const deleteComment = commentWriteProcedure(
  {
    method: 'DELETE',
    path: commentThread,
    operationId: 'brains_comments_delete',
    summary: 'Delete a comment thread',
    description:
      'Permanently deletes the thread and all its messages, and returns the thread as it was before deletion. The marker stays in the document until an editor removes it. Repeating the request returns `404`.',
  },
  {
    credentials: 'api-client',
    permission: commentWrite('Deleting a thread deletes every message in it, whoever wrote them.', {
      authorOnly: 'thread',
    }),
    stability: 'beta',
    effect: 'delete',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: true,
  },
)
  .input(z.strictObject(commentThreadRef))
  .output(CommentThreadAnswerSchema);

const replyToComment = commentWriteProcedure(
  {
    method: 'POST',
    path: `${commentThread}/messages`,
    operationId: 'brains_comments_messages_create',
    summary: 'Reply to a comment thread',
    description:
      'Adds a reply and returns it. Use an `idempotencyKey` for safe retries. Reusing it for a different reply returns `409`. Retrying after thread deletion returns `404`.' +
      ' ' +
      commentProjectionText,
    successStatus: 201,
  },
  {
    credentials: 'api-client',
    permission: commentWrite(`${commentBodyPermissionText} ${commentAuthorText}`),
    stability: 'beta',
    effect: 'create',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: false,
  },
)
  .input(
    z.strictObject({
      ...commentThreadRef,
      ...CommentMessageInputSchema.shape,
      idempotencyKey: IdempotencyKeySchema.optional().meta({
        description:
          'Send a UUID with your first request. Retry with the same UUID and original text to get the reply again. Without a key, each request posts another reply.',
      }),
    }),
  )
  .output(CommentMessageAnswerSchema);

const getCommentMessage = commentReadProcedure(
  {
    method: 'GET',
    path: commentMessage,
    operationId: 'brains_comments_messages_get',
    summary: 'Get a comment message',
    description:
      'Returns a single message. Hidden messages return `404`. If you can view the document but can’t comment, the API returns `403`.' +
      ' ' +
      commentProjectionText,
  },
  {
    credentials: 'api-client',
    permission: documentCommentPermission,
    stability: 'beta',
    effect: 'read',
  },
)
  .input(z.strictObject(commentMessageRef))
  .output(CommentMessageAnswerSchema);

const editCommentMessage = commentWriteProcedure(
  {
    method: 'PATCH',
    path: commentMessage,
    operationId: 'brains_comments_messages_update',
    summary: 'Edit a comment message',
    description:
      'Updates the message body and returns the message. Retrying overwrites any later edits.' +
      ' ' +
      commentProjectionText,
  },
  {
    credentials: 'api-client',
    permission: commentWrite(`${commentAuthorText} ${commentBodyPermissionText}`, {
      authorOnly: 'message',
    }),
    stability: 'beta',
    effect: 'update',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: true,
  },
)
  .input(z.strictObject({ ...commentMessageRef, ...CommentMessageInputSchema.shape }))
  .output(CommentMessageAnswerSchema);

const deleteCommentMessage = commentWriteProcedure(
  {
    method: 'DELETE',
    path: commentMessage,
    operationId: 'brains_comments_messages_delete',
    summary: 'Delete a comment message',
    description:
      'Permanently deletes a message and returns it as it was before deletion. For the only message in a thread, the API returns `409`. Delete the thread instead. Repeating a successful delete returns `404`.' +
      ' ' +
      commentProjectionText,
  },
  {
    credentials: 'api-client',
    permission: commentWrite(commentAuthorText, { authorOnly: 'message' }),
    stability: 'beta',
    effect: 'delete',
    headers: AGENT_IDENTITY_HEADERS,
    idempotent: true,
  },
)
  .input(z.strictObject(commentMessageRef))
  .output(CommentMessageAnswerSchema);

export const listBrainMembers = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/members',
    operationId: 'brains_members_list',
    summary: 'List who can access a brain',
    description:
      'Lists each person once with their direct brain role or inherited Editor access from the workspace. Use `inheritedFrom` to filter by source. Check `capabilities` for actions on direct roles. If access changes during a read or between pages, the API returns `CONCURRENT_OPERATION` or `CURSOR_STALE`. Restart from the first page. Inherited members, with no `createdAt`, come last.',
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst('createdAt', 'user.userId'),
    permission: {
      requires: brainRelationAction('can_view'),
      text: `\`can_view\` on the brain. Workspace administration does not grant access to the member list.`,
    },
    stability: 'beta',
    effect: 'read',
    pagination: page,
    mcp: {
      summary:
        "List who can access a brain, each person by their named role or else the workspace's Editor; inheritedFrom=workspace lists workspace access, each as Editor; a conflict means the list changed, so restart paging without a cursor",
    },
  },
)
  .errors({ NOT_FOUND: {}, ...causes('CURSOR_STALE', 'CONCURRENT_OPERATION') })
  .input(
    z.strictObject({
      brainId: BrainPathIdSchema,
      inheritedFrom: BrainMemberAccessSourceSchema.optional().meta({
        description:
          'Use `brain` for direct roles. Use `workspace` for all active workspace members who inherit Editor access to a Team brain, including those with direct roles. Restricted brains have no inherited members. Omit to list everyone once.',
      }),
      cursor: CursorSchema,
      limit: LimitSchema,
      includeTotalCount: IncludeTotalCountSchema,
    }),
  )
  .output(BrainMemberPageSchema);

const getBrainMember = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/members/{userId}',
    operationId: 'brains_members_get',
    summary: 'Get a person’s brain access',
    description:
      'Returns a member’s direct role or inherited Editor access, where it comes from (`inheritedFrom`) and the actions you can take (`capabilities`). Use this after `brains_members_update` or `brains_members_remove` to check one person’s access. If access changes during the lookup (`CONCURRENT_OPERATION`), repeat the lookup.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_view'),
      text: 'Requires `can_view` on the brain. If the person has no access, the API returns `404`.',
    },
    stability: 'beta',
    effect: 'read',
    mcp: {
      summary:
        "Read one person's role in a brain and where it comes from; read it after a member change instead of paging the list",
    },
  },
)
  .errors({
    NOT_FOUND: {},
    SERVICE_UNAVAILABLE: {},
    ...causes('CONCURRENT_OPERATION'),
  })
  .input(z.strictObject({ brainId: BrainPathIdSchema, userId: UserIdSchema }))
  .output(BrainMemberSchema);

const workspaceMemberListInput = workspaceScopedListInput.extend({
  query: z.string().trim().max(200).optional().meta({
    description:
      'Search names or email addresses, ignoring case. Omit or leave blank to include everyone matching `status`.',
  }),
  status: z.enum(['active', 'removed', 'all']).default('active').meta({
    description:
      'Defaults to `active`. Use `removed` for former members, including deactivated accounts, or `all` for both groups. Only Owners and Admins can use `removed` or `all`. The server checks your current role even when `viewAdmin` reports `membership_pending`.',
  }),
});

export type WorkspaceMemberListInput = z.output<typeof workspaceMemberListInput>;

const workspaceAdminView = {
  requires: {
    kind: 'workspace-relation',
    requirement: { object: 'workspace', relation: 'can_view_admin' },
  },
  text: 'Requires `can_view_admin` on the workspace (Owner or Admin).',
} as const;

const listWorkspaceMembers = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}/members',
    operationId: 'workspaces_members_list',
    summary: 'List workspace members',
    description:
      'Lists workspace members with each person’s profile under `user`, their role and available actions. Search by name or email with `query`. Guests with access only to shared documents are excluded. Members can list active users. Listing removed users without Owner or Admin access returns `403`.',
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst('createdAt', 'user.userId'),
    permission: workspaceRequirementByInput(
      workspaceMemberListInput,
      'status',
      {
        byValue: {
          active: {
            requires: {
              kind: 'workspace-relation',
              requirement: { object: 'workspace', relation: 'can_discover' },
            },
            text: 'Requires `can_discover` on the workspace (Owner, Admin or Member).',
          },
          removed: workspaceAdminView,
          all: workspaceAdminView,
        },
      },
      'A brain grant is not required.',
    ),
    stability: 'beta',
    effect: 'read',
    pagination: page,
    mcp: {
      summary:
        'List or find the people in a workspace by name or email. Each row has a profile under `user` and a workspace role. Owners and administrators can also list removed people with `status=removed`, or everyone with `status=all`',
    },
  },
)
  .input(workspaceMemberListInput)
  .output(WorkspaceMemberPageSchema);

const getWorkspaceMember = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}/members/{userId}',
    operationId: 'workspaces_members_get',
    summary: 'Get a current or former workspace member',
    description:
      'Returns a current or former member by user ID, with their profile under `user`. Use this to identify the person in a mention such as `<@usr_7km2xp9qa4ls>`. Former members have status `removed`. To search by name, use `workspaces_members_list` with `query`.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: {
        kind: 'workspace-relation',
        requirement: { object: 'workspace', relation: 'can_discover' },
      },
      text: 'Requires `can_discover` on the workspace (Owner, Admin or Member). If the user never belonged to the workspace, the API returns `404` with `data.resource` set to `member`.',
    },
    stability: 'beta',
    effect: 'read',
    mcp: {
      summary:
        'Read a current or former member’s profile under `user`, role and status by user ID. Change workspace roles and remove members in workspace settings',
    },
  },
)
  .errors({ SERVICE_UNAVAILABLE: {} })
  .input(z.strictObject({ workspaceId: WorkspaceRefSchema, userId: UserIdSchema }))
  .output(WorkspaceMemberSchema);

const invitationSenderFilter = z.enum(['me']).optional().meta({
  description:
    'Set to `me` for invitations you sent or were the last to resend or update. Any member can use this filter. Only Owners and Admins can omit it.',
});

const invitationListInput = workspaceScopedListInput
  .extend({
    ...InvitationListFilterShape,
    kind: InvitationListFilterShape.kind.meta({
      description:
        'Defaults to `workspace`. Use `document` for document invitations or `all` for both.',
    }),
    sender: invitationSenderFilter,
  })
  .refine(
    (input) => input.documentId === undefined || input.kind === 'document' || input.kind === 'all',
    {
      error: 'A documentId filter requires kind=document or kind=all',
      path: ['documentId'],
    },
  );

const listInvitations = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}/invitations',
    operationId: 'workspaces_invitations_list',
    summary: 'List invitations in a workspace',
    description:
      'Lists workspace invitations by default. Filter by `sender`, `status`, `brainId` or `documentId`. To use `documentId`, set `kind=document` or `kind=all`. With `brainId` and `kind=all`, it lists the invitations affecting that brain: its document invitations and the workspace invitations that select it. Pending invitations past their expiration date appear as expired.',
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst(),
    permission: workspaceRequirementByInput(
      invitationListInput,
      'sender',
      {
        byValue: {
          me: {
            requires: {
              kind: 'workspace-relation',
              requirement: { object: 'workspace', relation: 'can_discover' },
            },
            text: 'Requires `can_discover` on the workspace. Only your invitations are listed.',
          },
        },
        whenAbsent: {
          requires: {
            kind: 'workspace-relation',
            requirement: { object: 'workspace', relation: 'can_manage_members' },
          },
          text: 'Requires `can_manage_members` on the workspace (Owner or Admin).',
        },
      },
      'Document invitations are listed only for brains where you hold `can_share`.',
      {
        brainSharerAdmittedBecause:
          'a brain’s sharers manage the invitations that affect it, so without `sender`, Owners and Admins or anyone who can share the brain can list them.',
      },
    ),
    stability: 'beta',
    effect: 'read',
    pagination: page,
    mcp: { fixed: { kind: 'workspace' }, omit: ['brainId', 'documentId'] },
  },
)
  .errors({
    ...BRAIN_ACCESS_CAUSES,
    ...causes('CURSOR_STALE', 'CONCURRENT_OPERATION'),
  })
  .input(invitationListInput)
  .output(SentInvitationPageSchema);

const invitationUpdateTerms = {
  workspace: {
    kind: z.literal('workspace').meta({
      description: 'Whether the invitation offers workspace membership or document access.',
    }),
    workspaceRole: InvitationCreationInputShape.workspaceRole.unwrap().optional().meta({
      description: 'New workspace role to grant on acceptance. Omit to keep the current offer.',
    }),
    brains: InvitationCreationInputShape.brains.unwrap().optional().meta({
      id: 'InvitationUpdateBrains',
      description:
        'Replaces all brain selections. Omit to keep them, send `[]` to clear them or use `brainChanges` for individual changes.',
    }),
    brainChanges: InvitationBrainChangesSchema.optional().meta({
      id: 'InvitationUpdateBrainChanges',
    }),
  },
  document: {
    kind: z.literal('document').meta({
      description: 'Whether the invitation offers workspace membership or document access.',
    }),
    role: z.enum(['viewer']).meta({ description: 'Document role granted on acceptance.' }),
  },
};

function refineWorkspaceInvitationUpdate(
  input: {
    readonly workspaceRole?: unknown;
    readonly role?: unknown;
    readonly brains?: unknown;
    readonly brainChanges?: unknown;
  },
  context: z.RefinementCtx,
) {
  if (
    input.workspaceRole === undefined &&
    input.role === undefined &&
    input.brains === undefined &&
    input.brainChanges === undefined
  )
    context.addIssue({
      code: 'custom',
      message: 'Provide a workspace role, brains or brainChanges',
    });
  if (input.brains !== undefined && input.brainChanges !== undefined)
    context.addIssue({
      code: 'custom',
      path: ['brainChanges'],
      message: 'Send brains or brainChanges, not both',
    });
}

const InvitationUpdateInputSchema = z.discriminatedUnion('kind', [
  z
    .strictObject({ invitationId: InvitationIdSchema, ...invitationUpdateTerms.workspace })
    .superRefine(refineWorkspaceInvitationUpdate)
    .meta({
      id: 'WorkspaceInvitationUpdate',
      description: 'Replacement terms for a pending workspace invitation.',
    }),
  z.strictObject({ invitationId: InvitationIdSchema, ...invitationUpdateTerms.document }).meta({
    id: 'DocumentInvitationUpdate',
    description: 'Replacement terms for a pending document invitation.',
  }),
]);

function invitationUpdatePermission(unknownInvitation: string) {
  return invitationKinds(
    workspaceAction(
      manageMembers,
      'You must be able to share each selected brain. A missing or unavailable brain returns `400`. A visible brain you cannot share returns `403`.',
      { workspaceFrom: 'invitation.workspaceId', eachSelectedBrain: true },
    ),
    {
      requires: fileInvitationMutation,
      text: 'Requires `can_share` on the document. If you can’t see the document, the API returns `404`. If you can see it but can’t share it, the API returns `403`.',
    },
    unknownInvitation,
  );
}

const invitationUpdateErrors = {
  FORBIDDEN: {},
  ...BRAIN_ACCESS_CAUSES,
  SERVICE_UNAVAILABLE: {},
  ...causes('PERSONAL_WORKSPACE', 'INVITATION_UNUSABLE', 'MEMBER_LIMIT', 'CONCURRENT_OPERATION'),
};

const updateInvitation = procedure(
  {
    method: 'PATCH',
    path: '/v1/invitations/{invitationId}',
    operationId: 'invitations_update',
    summary: 'Update a pending invitation',
    description:
      'Updates the access offered by a pending invitation. The recipient and target stay the same. You become the inviter. Use `brains` to replace all selections or `brainChanges` to update specific ones. Document invitations offer Viewer access only.\n\nResend the invitation separately to email the recipient and renew the expiration date. If the invitation is no longer pending, the API returns `INVITATION_UNUSABLE`.',
  },
  {
    credentials: 'api-client',
    permission: invitationUpdatePermission('A mismatched invitation kind returns `404`.'),
    stability: 'beta',
    effect: 'update',
    idempotent: true,
    mcp: { fixed: { kind: 'workspace' } },
  },
)
  .errors(invitationUpdateErrors)
  .input(InvitationUpdateInputSchema)
  .output(InvitationSchema);

const INVITATION_IN_WORKSPACE =
  'An invitation that belongs to another workspace returns `404`, as an unknown one does.';

const sentInvitationInput = z.strictObject({
  workspaceId: WorkspaceRefSchema,
  invitationId: InvitationIdSchema,
});

const getSentInvitation = procedure(
  {
    method: 'GET',
    path: '/v1/workspaces/{workspaceId}/invitations/{invitationId}',
    operationId: 'workspaces_invitations_get',
    summary: 'Get an invitation the workspace sent',
    description: `Returns a workspace or document invitation as the workspace that sent it sees it. Pending invitations past their expiration date appear as expired. The invitation link is never returned here. ${INVITATION_IN_WORKSPACE}`,
  },
  {
    credentials: 'api-client',
    permission: invitationKinds(
      workspaceAction(manageMembers, 'Owners and Admins can read any workspace invitation.', {
        workspaceFrom: 'invitation.workspaceId',
        senderAdmittedBecause:
          'whoever sent an invitation, or last resent or changed it, can read it, as `workspaces_invitations_list` with `sender=me` lists it.',
      }),
      {
        requires: fileInvitationMutation,
        text: 'Requires `can_discover` on the workspace and `can_share` on the document. Inaccessible documents or brains return `404`. If you can view the document but cannot share it, the API returns `403` (`INSUFFICIENT_ROLE`). Once its document is deleted, the invitation returns `404` to those who can share.',
      },
      'Unknown invitations return `404`.',
    ),
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({
    FORBIDDEN: {},
    ...BRAIN_ACCESS_CAUSES,
    SERVICE_UNAVAILABLE: {},
    ...causes('PERSONAL_WORKSPACE'),
  })
  .input(sentInvitationInput)
  .output(SentInvitationSchema);

const deleteSentInvitation = procedure(
  {
    method: 'DELETE',
    path: '/v1/workspaces/{workspaceId}/invitations/{invitationId}',
    operationId: 'workspaces_invitations_delete',
    summary: 'Cancel an invitation the workspace sent',
    description: `Cancels a pending invitation, invalidates its link and returns it with status \`canceled\`. Repeating a cancellation succeeds. Canceling a workspace invitation in a Personal workspace returns \`PERSONAL_WORKSPACE\`. Omit the request body. ${INVITATION_IN_WORKSPACE}`,
  },
  {
    credentials: 'api-client',
    permission: invitationRevocationPermission,
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
  },
)
  .errors({
    ...INVITATION_REVOCATION_ERRORS,
    SERVICE_UNAVAILABLE: {},
  })
  .input(sentInvitationInput)
  .output(SentInvitationSchema);

const updateSentInvitation = procedure(
  {
    method: 'PATCH',
    path: '/v1/workspaces/{workspaceId}/invitations/{invitationId}',
    operationId: 'workspaces_invitations_update',
    summary: 'Update a pending invitation the workspace sent',
    description: `Changes the offered access and makes you the sender. The recipient and target stay the same. Resend separately to email the recipient and renew the expiry. ${INVITATION_IN_WORKSPACE}`,
  },
  {
    credentials: 'api-client',
    permission: invitationUpdatePermission(
      'Unknown invitations or a mismatched `kind` return `404`. An invitation that is no longer pending returns `INVITATION_UNUSABLE`.',
    ),
    stability: 'beta',
    effect: 'update',
    idempotent: true,
  },
)
  .errors(invitationUpdateErrors)
  .input(
    z.discriminatedUnion('kind', [
      sentInvitationInput
        .extend({
          kind: invitationUpdateTerms.workspace.kind,
          role: invitationUpdateTerms.workspace.workspaceRole,
          brains: invitationUpdateTerms.workspace.brains,
          brainChanges: invitationUpdateTerms.workspace.brainChanges,
        })
        .superRefine(refineWorkspaceInvitationUpdate)
        .meta({
          id: 'SentWorkspaceInvitationUpdate',
          description: 'Replacement terms for a pending workspace invitation.',
        }),
      sentInvitationInput.extend(invitationUpdateTerms.document).meta({
        id: 'SentDocumentInvitationUpdate',
        description: 'Replacement terms for a pending document invitation.',
      }),
    ]),
  )
  .output(SentInvitationSchema);

const resendSentInvitation = procedure(
  {
    method: 'POST',
    path: '/v1/workspaces/{workspaceId}/invitations/{invitationId}/resend',
    operationId: 'workspaces_invitations_resend',
    summary: 'Resend a pending invitation the workspace sent',
    description: `Emails a pending invitation again and makes you its sender. Expired invitations qualify if no newer invitation replaced them. Renews expiry to ${INVITATION_LIFETIME_DAYS} days. A workspace invitation keeps its link; a document invitation gets a new one, invalidating the old. Returns the invitation, its link and the email outcome. ${INVITATION_IN_WORKSPACE}`,
  },
  {
    credentials: 'api-client',
    permission: invitationResendPermission(
      'Unknown invitations return `404`. `INVITATION_UNUSABLE` means the invitation is no longer pending or a selected brain is unavailable.',
    ),
    stability: 'beta',
    effect: 'action',
  },
)
  .errors({
    ...INVITATION_RESEND_ERRORS,
    SERVICE_UNAVAILABLE: {},
  })
  .input(sentInvitationInput)
  .output(InvitationResendSchema);

const listBrainInvitations = procedure(
  {
    method: 'GET',
    path: '/v1/brains/{brainId}/invitations',
    operationId: 'brains_invitations_list',
    summary: 'List invitations for a brain',
    description:
      'Lists document invitations for this brain and workspace invitations that include it. Filter by `kind`, `status` or `documentId`. Pending invitations past their expiration date appear as expired.',
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst(),
    permission: {
      requires: brainRelationAction('can_share'),
      text: 'Requires `can_share` on the brain. If you can’t see it, the API returns `404`. If you can see it but can’t share it, the API returns `403`.',
    },
    stability: 'beta',
    effect: 'read',
    pagination: page,
    mcp: {
      summary:
        'List the invitations affecting a brain: its document invitations and the workspace invitations that select it',
      omit: ['kind'],
    },
  },
)
  .errors({
    ...BRAIN_ACCESS_CAUSES,
    NOT_FOUND: {},
    SERVICE_UNAVAILABLE: {},
    ...causes('CURSOR_STALE', 'CONCURRENT_OPERATION'),
  })
  .input(
    z
      .strictObject({
        brainId: BrainPathIdSchema,
        kind: InvitationListFilterShape.kind.meta({
          description: 'Defaults to `all`. Use `workspace` or `document` to return just one kind.',
        }),
        status: InvitationListFilterShape.status,
        documentId: InvitationListFilterShape.documentId,
        limit: LimitSchema,
        cursor: CursorSchema,
        includeTotalCount: IncludeTotalCountSchema,
      })
      .refine((input) => input.documentId === undefined || input.kind !== 'workspace', {
        error: 'A documentId filter cannot be combined with kind=workspace',
        path: ['documentId'],
      }),
  )
  .output(InvitationPageSchema);

const getInvitation = procedure(
  {
    method: 'GET',
    path: '/v1/invitations/{invitationId}',
    operationId: 'invitations_get',
    summary: 'Get a received invitation',
    description:
      'Returns invitation details without accepting the invitation. For document invitations, include the token from the email link. Workspace invitations remain readable after a response or expiration.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: {
        kind: 'invitation-recipient',
        email: 'verified-match',
        tokenWhenDocument: 'required',
      },
      text: 'Sign in with the invited, verified email address. For document invitations, also send the current token. Otherwise the API returns `404`.',
    },
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {}, SERVICE_UNAVAILABLE: {} })
  .input(InvitationRecipientInputSchema)
  .output(InvitationDetailSchema);

function invitationAcceptancePermission(token: 'optional' | 'none'): PublicApiPermission {
  return {
    requires: {
      kind: 'invitation-acceptance',
      recipient: 'verified-email-match',
      workspace: {
        inviterWhenPending: { object: 'workspace', relation: 'can_manage_members' },
        memberInvitationInviterWhenPending: {
          object: 'workspace',
          relation: 'can_invite_members',
        },
        eachSelectedBrain: { object: 'brain', relation: 'can_share' },
      },
      document: {
        token,
        inviterWhenPending: { object: 'document', relation: 'can_share' },
      },
    },
    text: 'Sign in with the invited, verified email address or the API returns `404`. The inviter must still have permission to share each selected brain or document.\n\n- For expired or canceled invitations, or if the inviter lost access (`INVITATION_UNUSABLE`), ask for a new invitation.\n- For `BRAIN_SETTING_UP`, retry shortly. For `WORKSPACE_MEMBERSHIP_LIMIT`, you’ve reached your membership limit.\n- If the workspace has a per-seat subscription, joining takes a paid seat or buys one first, with no charge during its trial. `SEAT_BILLING_REFUSED` means a failed payment or a billing issue requiring support. For `BILLING_UNAVAILABLE`, follow `Retry-After`. Retrying won’t charge you twice.',
  };
}

const INVITATION_ACCEPTANCE_ERRORS = {
  NOT_FOUND: {},
  ...BRAIN_ACCESS_CAUSES,
  SERVICE_UNAVAILABLE: {},
  ...causes(
    'INVITATION_UNUSABLE',
    'ADMINISTRATOR_REQUIRED',
    'BRAIN_ACCESS_BLOCKED',
    'BRAIN_SETTING_UP',
    'CONCURRENT_OPERATION',
    'SEAT_BILLING_REFUSED',
    'BILLING_UNAVAILABLE',
    'WORKSPACE_MEMBERSHIP_LIMIT',
    'MEMBER_LIMIT',
    'MEMBERS_INELIGIBLE',
    'PERSONAL_WORKSPACE',
  ),
};

const acceptInvitation = procedure(
  {
    method: 'POST',
    path: '/v1/invitations/{invitationId}/accept',
    operationId: 'invitations_accept',
    summary: 'Accept an invitation',
    description:
      'Accepts the invitation. A workspace invitation grants membership with the offered role and brain access. A document invitation grants access only to that document. Its email token is optional.\n\nAccess can take a moment to apply after you receive the receipt. Retrying returns the original receipt and does not reinstate revoked access.',
  },
  {
    credentials: 'api-client',
    permission: invitationAcceptancePermission('optional'),
    stability: 'beta',
    effect: 'action',
    idempotent: true,
  },
)
  .errors(INVITATION_ACCEPTANCE_ERRORS)
  .input(InvitationRecipientInputSchema)
  .output(InvitationAcceptanceSchema);

const previewInvitation = procedure(
  {
    method: 'GET',
    path: '/v1/invitations/{invitationId}/preview',
    operationId: 'invitations_preview',
    summary: 'Preview an invitation',
    description:
      'Previews an invitation before sign-in. Send the invitation ID and, for a document invitation, the `token` from its link. A workspace preview includes the workspace name and offered role. A pending document invitation can show the current document title.',
  },
  {
    credentials: 'none',
    permission: {
      exempt:
        'Use the ID from the email link. For document invitations, also include the token. Keep these values private. An unknown ID or invalid token returns `404`.',
    },
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {}, SERVICE_UNAVAILABLE: {} })
  .input(InvitationRecipientInputSchema)
  .output(
    responseUnion(
      z.discriminatedUnion('kind', [FileInvitationPreviewSchema, InvitationPreviewSchema]),
    ),
  );

const declineInvitation = procedure(
  {
    method: 'POST',
    path: '/v1/invitations/{invitationId}/decline',
    operationId: 'invitations_decline',
    summary: 'Decline a workspace invitation',
    description:
      'Declines a workspace invitation and disables its link. The sender must create a new invitation to invite you again.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'invitation-recipient', email: 'verified-match' },
      text: 'Sign in with the invited, verified email address or the API returns `404`. Declining twice succeeds. Other invitations that are no longer pending return `INVITATION_UNUSABLE`.',
    },
    stability: 'beta',
    effect: 'action',
    idempotent: true,
  },
)
  .errors({ NOT_FOUND: {}, ...causes('INVITATION_UNUSABLE') })
  .input(z.strictObject({ invitationId: InvitationIdSchema }))
  .output(InvitationDeclineSchema);

const invitationForYouInput = z.strictObject({ invitationId: InvitationIdSchema });

const RECIPIENT_ONLY =
  'Sign in with the invited, verified email address. An invitation to another address returns `404`, as an unknown one does.';

const getInvitationForYou = procedure(
  {
    method: 'GET',
    path: '/v1/me/invitations/{invitationId}',
    operationId: 'me_invitations_get',
    summary: 'Get an invitation sent to you',
    description:
      'Returns a workspace or document invitation addressed to your verified email, in any state, without accepting it. Pending invitations past their expiration date appear as expired. A document invitation needs no email token here.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'invitation-recipient', email: 'verified-match' },
      text: `${RECIPIENT_ONLY} The API returns \`503\` if it can’t locate an invited document.`,
    },
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {}, SERVICE_UNAVAILABLE: {} })
  .input(invitationForYouInput)
  .output(InvitationForYouSchema);

const acceptInvitationForYou = procedure(
  {
    method: 'POST',
    path: '/v1/me/invitations/{invitationId}/accept',
    operationId: 'me_invitations_accept',
    summary: 'Accept an invitation sent to you',
    description:
      'Accepts an invitation addressed to your verified email and returns it as you see it, with status `accepted`. A workspace invitation grants membership with the offered role and brain access; `workspaceId` names the workspace you joined. A document invitation grants access only to that document; `url` opens it. Send no request body.\n\nAccess can take a moment to apply. Retrying returns the accepted invitation and does not reinstate revoked access.',
  },
  {
    credentials: 'api-client',
    permission: invitationAcceptancePermission('none'),
    stability: 'beta',
    effect: 'action',
    idempotent: true,
  },
)
  .errors(INVITATION_ACCEPTANCE_ERRORS)
  .input(invitationForYouInput)
  .output(AcceptedInvitationForYouSchema);

const declineInvitationForYou = procedure(
  {
    method: 'POST',
    path: '/v1/me/invitations/{invitationId}/decline',
    operationId: 'me_invitations_decline',
    summary: 'Decline a workspace invitation sent to you',
    description:
      'Declines a workspace invitation addressed to your verified email, disables its link and returns it as you see it, with status `declined`. The sender must create a new invitation to invite you again. Document invitations cannot be declined. Send no request body.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: { kind: 'invitation-recipient', email: 'verified-match' },
      text: `${RECIPIENT_ONLY} Declining twice succeeds. A pending document invitation returns \`DOCUMENT_INVITATION_DECLINE_UNSUPPORTED\`. Leave it unanswered or ask the sender to cancel it. Other invitations that are no longer pending return \`INVITATION_UNUSABLE\`.`,
    },
    stability: 'beta',
    effect: 'action',
    idempotent: true,
  },
)
  .errors({
    NOT_FOUND: {},
    ...causes('INVITATION_UNUSABLE', 'DOCUMENT_INVITATION_DECLINE_UNSUPPORTED'),
  })
  .input(invitationForYouInput)
  .output(InvitationForYouSchema);

const BRAIN_RENAME_DESCRIPTION =
  'Updates the display name, alias or description. The latest update wins. A new alias changes `scope/name` and links. Old aliases still work until another brain claims them. An alias in use returns `ALIAS_TAKEN`.\n\nLocal descriptions stay on this computer. If a local request returns `RENAME_INCOMPLETE` with `data.applied.alias`, only the alias changed. Retry without `alias`.';

const updateBrain = procedure(
  {
    method: 'PATCH',
    path: '/v1/brains/{brainId}',
    operationId: 'brains_update',
    summary: 'Update a brain',
    description: `${BRAIN_RENAME_DESCRIPTION}\n\n${PUBLIC_API_HOST_COVERAGE['local-server-and-cloud']}`,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_rename'),
      text: 'Cloud requests require `can_rename` on the brain (Owner or Editor) and `can_discover` on the workspace. Local requests need no credentials.',
    },
    stability: 'beta',
    effect: 'update',
    idempotent: true,
    mcp: {
      summary:
        "Change a brain's display name, alias or description; a new alias changes the brain's scope/name and links, so change it only when asked",
    },
  },
)
  .errors({
    ...BRAIN_ACCESS_CAUSES,
    NOT_FOUND: {},
    ...causes('ALIAS_TAKEN', 'CONCURRENT_OPERATION', 'RENAME_INCOMPLETE'),
  })
  .input(
    z
      .strictObject({
        brainId: BrainApiIdSchema,
        name: NameSchema.optional().meta({ description: 'New display name.' }),
        alias: AliasSchema.optional(),
        description: DescriptionSchema.optional().meta({
          description: `Describe what the brain contains. ${DESCRIPTION_TEXT_RULE} Send an empty string to clear the description.`,
        }),
      })
      .refine(
        (value) =>
          value.name !== undefined || value.alias !== undefined || value.description !== undefined,
        { error: 'Expected a name, alias or description' },
      ),
  )
  .output(BrainSchema);

const brainMemberWriteText = `Requires \`can_share\` on the brain (Owner or Editor) and \`can_discover\` on the workspace. Only Owners can add Owners (\`can_manage_owners\`).\n\nEveryone added must be an active workspace member (\`MEMBERS_INELIGIBLE\`). A read-only workspace blocks new Viewers and Editors (\`WORKSPACE_READ_ONLY\`). If another membership change is in progress (\`CONCURRENT_OPERATION\`), retry shortly.`;

const brainSharingPermission = {
  requires: brainRelationAction('can_share'),
  text: brainMemberWriteText,
};

const brainMemberChangeText = `Removing or reducing a role cancels that person’s pending invitations that include this brain. Send the member’s \`etag\` as \`ifMatch\`. A stale \`ifMatch\` returns \`412\` with the current \`etag\` in \`data\`; review the role before retrying.`;

const brainMemberWriteErrors = {
  ...BRAIN_ACCESS_CAUSES,
  NOT_FOUND: {},
  ...causes(
    'MEMBERS_INELIGIBLE',
    'BRAIN_ACCESS_BLOCKED',
    'LAST_OWNER',
    'MEMBER_LIMIT',
    'CONCURRENT_OPERATION',
  ),
};

const addBrainMembers = procedure(
  {
    method: 'POST',
    path: '/v1/brains/{brainId}/members',
    operationId: 'brains_members_add',
    summary: 'Grant brain access to workspace members',
    description: `Assigns Viewer, Editor or Owner roles to workspace members in a single update. Existing assignments with the same role stay unchanged. For a different existing role, use \`brains_members_update\` to avoid a conflict. Returns each requested member with their direct role. ${ACCESS_APPLIES}`,
  },
  {
    credentials: 'api-client',
    permission: brainSharingPermission,
    stability: 'beta',
    effect: 'action',
    idempotent: false,
  },
)
  .errors(brainMemberWriteErrors)
  .input(z.strictObject({ brainId: BrainPathIdSchema, ...BrainMemberAdditionInputShape }))
  .output(BrainMembersAddedSchema);

const updateBrainMemberRole = procedure(
  {
    method: 'PATCH',
    inputStructure: 'detailed',
    path: '/v1/brains/{brainId}/members/{userId}',
    operationId: 'brains_members_update',
    summary: 'Change a brain member’s role',
    description: `Changes a member’s direct role to Viewer, Editor or Owner. At least one Owner must remain. Returns the member with the saved role. ${ACCESS_APPLIES}`,
  },
  {
    credentials: 'api-client',
    permission: brainMemberAction('changeRole', brainMemberChangeText),
    stability: 'beta',
    effect: 'update',
    idempotent: false,
  },
)
  .errors({ ...brainMemberWriteErrors, PRECONDITION_FAILED: { data: AccessCurrentEtagSchema } })
  .input(
    z.strictObject({
      params: z.strictObject({ brainId: BrainPathIdSchema, userId: UserIdSchema }),
      body: z.strictObject({ role: BrainMemberRoleSchema, ifMatch: BrainMemberIfMatchSchema }),
      query: z.strictObject({}).optional(),
      headers: detailedInputHeaders,
    }),
  )
  .output(BrainMemberSchema);

const removeBrainMember = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: '/v1/brains/{brainId}/members/{userId}',
    operationId: 'brains_members_remove',
    summary: 'Remove a member’s direct brain access',
    description: `Removes a member’s direct role. Other roles and content stay intact. At least one Owner must remain. Pass the direct member’s \`etag\` as the \`ifMatch\` query parameter. To remove your own role without sharing permission, use \`brains_leave\`. Returns the direct role as it was before removal. ${ACCESS_APPLIES}`,
  },
  {
    credentials: 'api-client',
    permission: brainMemberAction('remove', brainMemberChangeText),
    stability: 'beta',
    effect: 'delete',
    idempotent: false,
  },
)
  .errors({ ...brainMemberWriteErrors, PRECONDITION_FAILED: { data: AccessCurrentEtagSchema } })
  .input(
    z.strictObject({
      params: z.strictObject({ brainId: BrainPathIdSchema, userId: UserIdSchema }),
      query: z.strictObject({ ifMatch: BrainMemberIfMatchSchema }),
      headers: detailedInputHeaders,
      body: z.undefined().optional(),
    }),
  )
  .output(BrainMemberSchema);

const leaveBrain = procedure(
  {
    method: 'POST',
    path: '/v1/brains/{brainId}/leave',
    operationId: 'brains_leave',
    summary: 'Leave a brain',
    description: `Removes your direct role. Send no request body. Without a direct role, you get \`404\`. ${LOST_LEAVE_RESPONSE} ${ACCESS_APPLIES}`,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_view'),
      text: `Requires \`can_view\` on the brain and \`can_discover\` on the workspace. The last Owner must assign another Owner before leaving (\`LAST_OWNER\`). Leaving cancels your pending invitations that include this brain.`,
    },
    stability: 'beta',
    effect: 'action',
    idempotent: false,
  },
)
  .errors({
    NOT_FOUND: {},
    ...causes('LAST_OWNER', 'BRAIN_ACCESS_BLOCKED', 'MEMBER_LIMIT', 'CONCURRENT_OPERATION'),
  })
  .input(z.strictObject({ brainId: BrainPathIdSchema }))
  .output(PublicBrainMembershipChangeSchema);

export type DocumentAccessContract = {
  list: typeof listDocumentAccess;
  get: typeof getDocumentAccess;
  add: typeof addDocumentAccess;
  remove: typeof removeDocumentAccess;
  update: typeof updateDocumentAccess;
};
const documentAccessContract: DocumentAccessContract = {
  list: listDocumentAccess,
  get: getDocumentAccess,
  add: addDocumentAccess,
  update: updateDocumentAccess,
  remove: removeDocumentAccess,
};

const meContract = {
  get: getMe,
  update: updateMe,
  deletion: { reactivate: reactivateMe },
  notifications: {
    list: listMyNotifications,
    get: getMyNotification,
    markRead: markMyNotificationsRead,
  },
  joinableWorkspaces: { list: listJoinableWorkspaces },
  invitations: {
    list: listMyInvitations,
    get: getInvitationForYou,
    accept: acceptInvitationForYou,
    decline: declineInvitationForYou,
  },
  sharedDocuments: { list: listMySharedDocuments },
  sessions: { list: listMySessions, get: getMySession, end: endMySession },
  bugReports: { create: createMyBugReport },
  brains: { markOpened: markMyBrainOpened },
  settings: {
    get: getMySettings,
    update: updateMySettings,
    themes: {
      list: listMySettingsThemes,
      create: createMySettingsTheme,
      get: getMySettingsTheme,
      update: updateMySettingsTheme,
      delete: deleteMySettingsTheme,
    },
  },
};

const workspacesContract = {
  list: listWorkspaces,
  get: getWorkspace,
  billing: {
    checkout: { create: createWorkspaceBillingCheckout },
    portal: { create: createWorkspaceBillingPortal },
  },
  trial: { get: getWorkspaceTrial, update: updateWorkspaceTrial },
  create: createWorkspace,
  join: joinWorkspace,
  update: updateWorkspace,
  delete: deleteWorkspace,
  companyDomains: {
    list: listWorkspaceCompanyDomains,
    get: getWorkspaceCompanyDomain,
    approve: approveWorkspaceCompanyDomain,
    remove: removeWorkspaceCompanyDomain,
  },
  members: {
    list: listWorkspaceMembers,
    get: getWorkspaceMember,
    remove: removeWorkspaceMember,
    update: updateWorkspaceMemberRole,
  },
  leave: leaveWorkspace,
  invitations: {
    create: createInvitation,
    list: listInvitations,
    get: getSentInvitation,
    update: updateSentInvitation,
    delete: deleteSentInvitation,
    resend: resendSentInvitation,
  },
  brains: { get: getWorkspaceBrain },
  brainAliases: { preview: previewBrainAlias },
};

const plansContract = { list: listPlans, get: getPlan };

const trialOffersContract = { list: listTrialOffers, get: getTrialOffer };

const invitationsContract = {
  get: getInvitation,
  preview: previewInvitation,
  accept: acceptInvitation,
  decline: declineInvitation,
  update: updateInvitation,
  resend: resendInvitation,
  revoke: revokeInvitation,
};

type BrainCommentsContract = {
  list: typeof listComments;
  create: typeof createComment;
  get: typeof getComment;
  update: typeof updateComment;
  delete: typeof deleteComment;
  messages: {
    create: typeof replyToComment;
    get: typeof getCommentMessage;
    update: typeof editCommentMessage;
    delete: typeof deleteCommentMessage;
  };
};

const brainCommentsContract: BrainCommentsContract = {
  list: listComments,
  create: createComment,
  get: getComment,
  update: updateComment,
  delete: deleteComment,
  messages: {
    create: replyToComment,
    get: getCommentMessage,
    update: editCommentMessage,
    delete: deleteCommentMessage,
  },
};

type BrainSkillsContract = {
  list: typeof listSkills;
  get: typeof getSkill;
  update: typeof putSkill;
  patch: typeof patchSkill;
  delete: typeof deleteSkill;
  move: typeof moveSkill;
  duplicate: typeof duplicateSkill;
  moveToAgents: typeof moveSkillToAgents;
  resolveFork: typeof resolveSkillFork;
  import: typeof importSkill;
  reimport: typeof reimportSkill;
  upstream: { get: typeof getSkillUpstream };
  revert: typeof revertSkill;
};

const brainSkillsContract: BrainSkillsContract = {
  list: listSkills,
  get: getSkill,
  update: putSkill,
  patch: patchSkill,
  delete: deleteSkill,
  move: moveSkill,
  duplicate: duplicateSkill,
  moveToAgents: moveSkillToAgents,
  resolveFork: resolveSkillFork,
  import: importSkill,
  reimport: reimportSkill,
  upstream: { get: getSkillUpstream },
  revert: revertSkill,
};

type BrainDocumentsContract = {
  access: DocumentAccessContract;
  get: typeof getDocument;
  lookup: typeof lookupDocument;
  content: {
    get: typeof getDocumentContent;
    lookup: typeof lookupDocumentContent;
    write: typeof writeDocumentContent;
    findReplace: typeof findReplaceDocumentContent;
    frontmatter: { patch: typeof patchDocumentFrontmatter };
  };
  headings: { list: typeof listDocumentHeadings };
  slideSource: { get: typeof getDocumentSlideSource };
  create: typeof createDocument;
  undo: typeof undoDocumentEdit;
  move: typeof moveDocument;
  duplicate: typeof duplicateDocument;
  delete: typeof deleteDocument;
  versions: {
    list: typeof listDocumentVersions;
    get: typeof getDocumentVersion;
    restore: typeof restoreDocumentVersion;
  };
};

const brainDocumentsContract: BrainDocumentsContract = {
  access: documentAccessContract,
  get: getDocument,
  lookup: lookupDocument,
  content: {
    get: getDocumentContent,
    lookup: lookupDocumentContent,
    write: writeDocumentContent,
    findReplace: findReplaceDocumentContent,
    frontmatter: { patch: patchDocumentFrontmatter },
  },
  headings: { list: listDocumentHeadings },
  slideSource: { get: getDocumentSlideSource },
  create: createDocument,
  undo: undoDocumentEdit,
  move: moveDocument,
  duplicate: duplicateDocument,
  delete: deleteDocument,
  versions: {
    list: listDocumentVersions,
    get: getDocumentVersion,
    restore: restoreDocumentVersion,
  },
};

type BrainFoldersContract = {
  get: typeof getFolder;
  lookup: typeof lookupFolder;
  revisions: { get: typeof getFolderRevisions };
  create: typeof createFolder;
  move: typeof moveFolder;
  duplicate: typeof duplicateFolder;
  delete: typeof deleteFolder;
};

const brainFoldersContract: BrainFoldersContract = {
  get: getFolder,
  lookup: lookupFolder,
  revisions: { get: getFolderRevisions },
  create: createFolder,
  move: moveFolder,
  duplicate: duplicateFolder,
  delete: deleteFolder,
};

type BrainAssetsContract = {
  lookup: typeof lookupAsset;
  versions: {
    list: typeof listAssetVersions;
    get: typeof getAssetVersion;
    restore: typeof restoreAssetVersion;
  };
  get: typeof readAssetById;
  move: typeof moveAsset;
  duplicate: typeof duplicateAsset;
  delete: typeof deleteAsset;
};

const brainAssetsContract: BrainAssetsContract = {
  lookup: lookupAsset,
  versions: { list: listAssetVersions, get: getAssetVersion, restore: restoreAssetVersion },
  get: readAssetById,
  move: moveAsset,
  duplicate: duplicateAsset,
  delete: deleteAsset,
};

type BrainsContract = {
  invitations: { list: typeof listBrainInvitations };
  documentShares: { list: typeof listBrainDocumentShares };
  members: {
    list: typeof listBrainMembers;
    get: typeof getBrainMember;
    add: typeof addBrainMembers;
    update: typeof updateBrainMemberRole;
    remove: typeof removeBrainMember;
  };
  leave: typeof leaveBrain;
  list: typeof listBrains;
  get: typeof getBrain;
  create: typeof createBrain;
  audience: { get: typeof getBrainAudience; update: typeof updateBrainAudience };
  update: typeof updateBrain;
  delete: typeof deleteBrainProcedure;
  transfer: typeof transferBrain;
  transfers: { preview: typeof previewBrainTransfer };
  site: {
    get: typeof getBrainSite;
    pages: {
      list: typeof listSitePages;
      get: typeof getSitePage;
      publish: typeof publishBrainPage;
      unpublish: typeof unpublishSitePage;
    };
    snapshots: { get: typeof getSiteSnapshot };
  };
  settings: { get: typeof getBrainSettings; update: typeof updateBrainSettings };
  space: {
    get: typeof getBrainSpace;
    documents: { list: typeof listBrainSpaceDocuments; get: typeof getBrainSpaceDocument };
    assets: { list: typeof listBrainSpaceAssets; get: typeof getBrainSpaceAsset };
  };
  server: { get: typeof getBrainServer; status: { get: typeof getBrainServerStatus } };
  comments: typeof brainCommentsContract;
  documents: typeof brainDocumentsContract;
  files: { list: typeof listFiles; import: typeof importFile };
  folders: typeof brainFoldersContract;
  symlinks: { get: typeof getSymlink; delete: typeof deleteSymlink };
  skills: typeof brainSkillsContract;
  assetLinks: { rewrite: typeof rewriteAssetLinks; remove: typeof removeAssetLinks };
  assets: typeof brainAssetsContract;
  search: typeof searchBrain;
  uploads: {
    create: typeof createUpload;
    list: typeof listUploads;
    get: typeof getUpload;
    complete: typeof completeUpload;
    end: typeof endUpload;
    delete: typeof deleteUpload;
    refresh: typeof refreshUploadDescriptors;
  };
  links: {
    backlinks: { list: typeof listBacklinks };
    backlinkCounts: { get: typeof countBacklinks };
    forward: { list: typeof listForwardLinks };
    graph: { get: typeof getLinkGraph };
    dead: { list: typeof listDeadLinks };
    orphans: { list: typeof listOrphanDocuments };
    hubs: { list: typeof listHubDocuments };
  };
  tags: { list: typeof listTags; documents: { list: typeof listTaggedDocuments } };
  trash: {
    list: typeof listTrash;
    get: typeof getTrashEntry;
    restore: typeof restoreTrashEntry;
    delete: typeof deleteTrashEntry;
    empty: typeof emptyTrash;
  };
  folderSync: {
    capabilities: { get: typeof getFolderSyncCapabilities };
    bindings: {
      register: typeof registerFolderSyncBinding;
      replace: typeof replaceFolderSyncBinding;
      snapshot: { get: typeof readFolderSyncSnapshot };
    };
    batches: {
      register: typeof registerFolderSyncBatch;
      stage: typeof stageFolderSyncBatch;
      pages: { add: typeof putFolderSyncBatchPage };
      finalize: typeof finalizeFolderSyncBatch;
      get: typeof getFolderSyncBatch;
      seal: typeof sealFolderSyncBatch;
      acknowledge: typeof acknowledgeFolderSyncBatch;
      execute: typeof executeFolderSyncOperation;
    };
  };
};

const brainsContract: BrainsContract = {
  invitations: { list: listBrainInvitations },
  documentShares: { list: listBrainDocumentShares },
  members: {
    list: listBrainMembers,
    get: getBrainMember,
    add: addBrainMembers,
    update: updateBrainMemberRole,
    remove: removeBrainMember,
  },
  leave: leaveBrain,
  list: listBrains,
  get: getBrain,
  create: createBrain,
  audience: { get: getBrainAudience, update: updateBrainAudience },
  update: updateBrain,
  delete: deleteBrainProcedure,
  transfer: transferBrain,
  transfers: { preview: previewBrainTransfer },
  site: {
    get: getBrainSite,
    pages: {
      list: listSitePages,
      get: getSitePage,
      publish: publishBrainPage,
      unpublish: unpublishSitePage,
    },
    snapshots: { get: getSiteSnapshot },
  },
  settings: { get: getBrainSettings, update: updateBrainSettings },
  space: {
    get: getBrainSpace,
    documents: { list: listBrainSpaceDocuments, get: getBrainSpaceDocument },
    assets: { list: listBrainSpaceAssets, get: getBrainSpaceAsset },
  },
  server: { get: getBrainServer, status: { get: getBrainServerStatus } },
  comments: brainCommentsContract,
  documents: brainDocumentsContract,
  files: { list: listFiles, import: importFile },
  folders: brainFoldersContract,
  symlinks: { get: getSymlink, delete: deleteSymlink },
  skills: brainSkillsContract,
  assetLinks: { rewrite: rewriteAssetLinks, remove: removeAssetLinks },
  assets: brainAssetsContract,
  search: searchBrain,
  uploads: {
    create: createUpload,
    list: listUploads,
    get: getUpload,
    complete: completeUpload,
    end: endUpload,
    delete: deleteUpload,
    refresh: refreshUploadDescriptors,
  },
  links: {
    backlinks: { list: listBacklinks },
    backlinkCounts: { get: countBacklinks },
    forward: { list: listForwardLinks },
    graph: { get: getLinkGraph },
    dead: { list: listDeadLinks },
    orphans: { list: listOrphanDocuments },
    hubs: { list: listHubDocuments },
  },
  tags: { list: listTags, documents: { list: listTaggedDocuments } },
  trash: {
    list: listTrash,
    get: getTrashEntry,
    restore: restoreTrashEntry,
    delete: deleteTrashEntry,
    empty: emptyTrash,
  },
  folderSync: {
    capabilities: { get: getFolderSyncCapabilities },
    bindings: {
      register: registerFolderSyncBinding,
      replace: replaceFolderSyncBinding,
      snapshot: { get: readFolderSyncSnapshot },
    },
    batches: {
      register: registerFolderSyncBatch,
      stage: stageFolderSyncBatch,
      pages: { add: putFolderSyncBatchPage },
      finalize: finalizeFolderSyncBatch,
      get: getFolderSyncBatch,
      seal: sealFolderSyncBatch,
      acknowledge: acknowledgeFolderSyncBatch,
      execute: executeFolderSyncOperation,
    },
  },
};

export const publicApiContract: {
  skillRegistry: typeof skillRegistryContract;
  me: typeof meContract;
  workspaces: typeof workspacesContract;
  plans: typeof plansContract;
  trialOffers: typeof trialOffersContract;
  invitations: typeof invitationsContract;
  brains: typeof brainsContract;
} = withErrorTypes({
  skillRegistry: skillRegistryContract,
  me: meContract,
  workspaces: workspacesContract,
  plans: plansContract,
  trialOffers: trialOffersContract,
  invitations: invitationsContract,
  brains: withCapacityNotice(brainsContract),
});

export type PublicApiContract = typeof publicApiContract;
