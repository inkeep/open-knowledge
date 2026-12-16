import type { PublicApiHostCoverage } from '@inkeep/openknowledge-core/public-api';

export type OperationExposure = 'app-only' | 'admin' | 'own-tool-shape' | 'cloud-unserved';

export interface UnexposedOperation {
  readonly exposure: OperationExposure;
  readonly reason: string;
  readonly outcomeCoveredBy?: 'files';
  readonly hosts?: PublicApiHostCoverage;
}

const appOnly = (reason: string, outcomeCoveredBy?: 'files'): UnexposedOperation => ({
  exposure: 'app-only',
  reason,
  ...(outcomeCoveredBy === undefined ? {} : { outcomeCoveredBy }),
});

const ACCOUNT_SESSIONS = appOnly(
  'a person reviews and ends their own sign-ins and app connections in the app; agents get no tool to sign the person out',
);
const FILES_WRITE = appOnly(
  'the editor changes files through this; changing the brain files reaches the same end state',
  'files',
);
const FILES_READ = appOnly(
  'the editor reads files through this; reading the brain files gives the same content',
  'files',
);
const EDITOR_ONLY = appOnly('editor-only: editor bookkeeping, not file content');
const NOTIFICATIONS = appOnly("the signed-in person's app notifications, not a brain action");
const BILLING = appOnly(
  'a workspace owner manages billing in the app, in a signed-in browser; agents get no billing tool',
);
const ADMIN: UnexposedOperation = {
  exposure: 'admin',
  reason: 'administrative; kept out of the agent tool set',
};

const SPACE_ITEMS_LIST: UnexposedOperation = {
  ...appOnly(
    'the app reads it to show which documents and uploaded files fill a brain; agents read get_space and ask the user to free space in the app',
  ),
  hosts: 'all-hosts',
};
const SPACE_ITEM_GET: UnexposedOperation = {
  ...appOnly(
    'it reads one item of a list the app shows to say which documents and uploaded files fill a brain; agents read get_space and ask the user to free space in the app',
  ),
  hosts: 'all-hosts',
};

const FOLDER_SYNC = appOnly(
  'the folder sync daemon registers, seals and acknowledges its own operation batches',
);
const LINK_INDEX: UnexposedOperation = {
  ...appOnly(
    'the editor link, graph and tag panels read these; the links tool covers the other link reads',
  ),
  hosts: 'all-hosts',
};

const SENT_INVITATION_ITEM: UnexposedOperation = {
  exposure: 'own-tool-shape',
  reason:
    'the invitations tool still updates, cancels and resends through the flat invitationId operations, and has no sender read or document resend yet; it moves to these routes when the flat ones retire',
};

// oxlint-disable-next-line ok/no-hand-kept-operation-list -- MCP exposure exceptions, each with its reason; no route metadata field declares this yet
export const UNEXPOSED_OPERATIONS: Readonly<Record<string, UnexposedOperation>> = {
  brains_comments_messages_get: {
    exposure: 'own-tool-shape',
    reason:
      "the comments tool's get answers a thread with every message, so an agent reads one message there",
  },
  workspaces_brains_get: {
    exposure: 'own-tool-shape',
    reason:
      'the brains tool reads a brain named by scope/name, the workspace alias and brain alias this route takes',
  },
  brains_documentShares_list: appOnly(
    'brain settings list document shares by person. The share tool lists people with access to one document',
  ),
  me_deletion_reactivate: appOnly(
    'a person undoes deleting their account from a browser they signed in with after the deletion; agents cannot reach a deleted account',
  ),
  me_notifications_get: NOTIFICATIONS,
  me_notifications_list: NOTIFICATIONS,
  me_notifications_markRead: NOTIFICATIONS,
  me_sessions_list: ACCOUNT_SESSIONS,
  me_sessions_get: ACCOUNT_SESSIONS,
  me_sessions_end: ACCOUNT_SESSIONS,
  me_brains_markOpened: appOnly(
    'the app records a person opening a brain; work by agents and commands is not a visit',
  ),
  workspaces_create: appOnly('a person does this in the app: workspace setup'),
  workspaces_delete: ADMIN,
  workspaces_companyDomains_list: ADMIN,
  workspaces_companyDomains_get: ADMIN,
  brains_space_documents_list: SPACE_ITEMS_LIST,
  brains_space_documents_get: SPACE_ITEM_GET,
  brains_space_assets_list: SPACE_ITEMS_LIST,
  brains_space_assets_get: SPACE_ITEM_GET,
  workspaces_billing_checkout_create: BILLING,
  workspaces_billing_portal_create: BILLING,
  workspaces_trial_get: appOnly(
    "agents read the trial as trial on the workspaces tool's get, which answers the same object",
  ),
  workspaces_trial_update: BILLING,
  workspaces_companyDomains_approve: ADMIN,
  workspaces_companyDomains_remove: ADMIN,
  workspaces_members_update: ADMIN,
  workspaces_members_remove: ADMIN,
  invitations_preview: appOnly('read by the invitation page before anyone signs in'),
  workspaces_invitations_get: SENT_INVITATION_ITEM,
  workspaces_invitations_update: SENT_INVITATION_ITEM,
  workspaces_invitations_delete: SENT_INVITATION_ITEM,
  workspaces_invitations_resend: SENT_INVITATION_ITEM,
  brains_server_get: {
    ...appOnly('the app reads the facts about the server behind the brain it shows'),
    hosts: 'all-hosts',
  },
  brains_server_status_get: {
    ...appOnly('the app follows the live state of the server behind the brain it shows'),
    hosts: 'all-hosts',
  },
  brains_files_list: FILES_READ,
  brains_folders_get: FILES_READ,
  brains_folders_lookup: FILES_READ,
  brains_folders_revisions_get: EDITOR_ONLY,
  brains_symlinks_get: FILES_READ,
  brains_documents_create: FILES_WRITE,
  brains_files_import: FILES_WRITE,
  brains_folders_create: FILES_WRITE,
  brains_documents_move: FILES_WRITE,
  brains_folders_move: FILES_WRITE,
  brains_assets_move: FILES_WRITE,
  brains_documents_duplicate: FILES_WRITE,
  brains_folders_duplicate: FILES_WRITE,
  brains_assets_duplicate: FILES_WRITE,
  brains_documents_delete: FILES_WRITE,
  brains_folders_delete: FILES_WRITE,
  brains_assets_delete: FILES_WRITE,
  brains_symlinks_delete: FILES_WRITE,
  brains_skills_get: FILES_READ,
  brains_skills_delete: FILES_WRITE,
  brains_skills_duplicate: FILES_WRITE,
  brains_skills_move: FILES_WRITE,
  brains_skills_moveToAgents: appOnly(
    'moving a skill between AI tool folders happens in the Skills Studio',
  ),
  brains_skills_resolveFork: appOnly(
    'choosing which copy of a skill wins happens in the Skills Studio',
  ),
  brains_documents_slideSource_get: appOnly('the desktop app previews and presents slide decks'),
  brains_assetLinks_rewrite: appOnly(
    'the folder sync daemon points links at the name the cloud gave an uploaded file',
  ),
  brains_assetLinks_remove: appOnly('the folder sync daemon removes links to a file it dropped'),
  brains_uploads_end: appOnly(
    "the app stops a person's upload and keeps it listed for them to retry; an upload an agent started is discarded instead, never left unfinished, so agents end one with delete",
  ),
  brains_audience_get: ADMIN,
  brains_audience_update: ADMIN,
  brains_links_backlinkCounts_get: LINK_INDEX,
  brains_links_graph_get: LINK_INDEX,
  brains_tags_list: LINK_INDEX,
  brains_tags_documents_list: LINK_INDEX,
  brains_assets_get: {
    exposure: 'own-tool-shape',
    reason:
      'the read_asset tool names a file by path or by assetId in one flat input, which this route and the by-path read serve between them',
  },
  brains_folderSync_capabilities_get: FOLDER_SYNC,
  brains_folderSync_bindings_register: FOLDER_SYNC,
  brains_folderSync_bindings_replace: FOLDER_SYNC,
  brains_folderSync_batches_register: FOLDER_SYNC,
  brains_folderSync_batches_stage: FOLDER_SYNC,
  brains_folderSync_batches_pages_add: FOLDER_SYNC,
  brains_folderSync_batches_finalize: FOLDER_SYNC,
  brains_folderSync_batches_get: FOLDER_SYNC,
  brains_folderSync_batches_seal: FOLDER_SYNC,
  brains_folderSync_batches_acknowledge: FOLDER_SYNC,
  brains_folderSync_bindings_snapshot_get: FOLDER_SYNC,
  brains_folderSync_batches_execute: FOLDER_SYNC,
};
