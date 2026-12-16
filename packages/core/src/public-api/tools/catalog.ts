export interface ToolIdentity {
  readonly prefixes: readonly string[];
  readonly title: string;
  readonly referenceTitle?: string;
  readonly referenceGroup: 'me' | 'workspaces' | 'brains' | 'skillRegistry';
  readonly referenceDescription: string;
}

export const TOOL_CATALOG = {
  account: {
    prefixes: ['me'],
    title: 'Account',
    referenceGroup: 'me',
    referenceDescription:
      'Manage your profile, general settings, custom themes, notifications and signed-in devices.',
  },
  bug_report: {
    prefixes: ['me_bugReports'],
    title: 'Bug reports',
    referenceGroup: 'me',
    referenceDescription: 'Submit a bug report to the OpenKnowledge team.',
  },
  workspaces: {
    prefixes: ['workspaces', 'workspaces_brains', 'me_joinableWorkspaces', 'plans', 'trialOffers'],
    title: 'Workspaces',
    referenceTitle: 'Manage workspaces',
    referenceGroup: 'workspaces',
    referenceDescription:
      'Create, join and manage workspaces. Check storage, plan limits, trial offers and company access.',
  },
  members: {
    prefixes: ['brains_members', 'workspaces_members'],
    title: 'Members',
    referenceGroup: 'workspaces',
    referenceDescription:
      'Find members by name or email and manage workspace and brain roles. Workspace member replies put the profile under `user` and keep `role` and `capabilities` on the membership. Only Owners and Admins can list removed workspace members.',
  },
  invitations: {
    prefixes: ['invitations', 'workspaces_invitations', 'brains_invitations', 'me_invitations'],
    title: 'Invitations',
    referenceGroup: 'workspaces',
    referenceDescription:
      'Send, preview and manage workspace and document invitations. Recipients can accept invitations or decline a workspace invitation.',
  },
  billing: {
    prefixes: ['workspaces_billing', 'workspaces_trial'],
    title: 'Billing',
    referenceGroup: 'workspaces',
    referenceDescription: 'Manage payment methods, subscriptions and free trials.',
  },
  brains: {
    prefixes: ['brains', 'workspaces_brainAliases'],
    title: 'Brains',
    referenceTitle: 'Manage brains',
    referenceGroup: 'brains',
    referenceDescription: [
      'Create, find, rename, transfer or delete a brain. Check setup progress, access and storage usage. List its files, create, move, copy and delete its folders, and read or delete its links.',
      'Use `/v1/brains/{brainId}` for IDs. The cloud also accepts IDs or aliases under `/v1/workspaces/{workspaceId}/brains/{brainId}`. See [Addressing brains](#tag/addressing-brains).',
    ].join('\n\n'),
  },
  search: {
    prefixes: ['brains_search'],
    title: 'Search',
    referenceGroup: 'brains',
    referenceDescription: 'Ranked search across one brain.',
  },
  shared_with_me: {
    prefixes: ['brains_documents', 'brains_files_import', 'me_sharedDocuments'],
    title: 'Shared with me',
    referenceTitle: 'Documents and sharing',
    referenceGroup: 'brains',
    referenceDescription:
      'Read, create, import, edit, move, copy and delete documents. Undo agent edits and find documents shared directly with you.',
  },
  properties: {
    prefixes: ['brains_documents_content_frontmatter'],
    title: 'Document properties',
    referenceGroup: 'brains',
    referenceDescription: 'Update document properties in frontmatter.',
  },
  versions: {
    prefixes: ['brains_documents_versions', 'brains_assets_versions'],
    title: 'Version history',
    referenceGroup: 'brains',
    referenceDescription: 'List, read and restore document and asset versions.',
  },
  share: {
    prefixes: ['brains_documents_access'],
    title: 'Sharing',
    referenceGroup: 'brains',
    referenceDescription:
      'Share a document with individuals or the workspace. View, change or remove access.',
  },
  comments: {
    prefixes: ['brains_comments'],
    title: 'Comments',
    referenceGroup: 'brains',
    referenceDescription:
      'Discuss documents in comment threads. Only the thread owner can see a private thread.',
  },
  links: {
    prefixes: ['brains_links', 'brains_tags'],
    title: 'Links',
    referenceTitle: 'Links and tags',
    referenceGroup: 'brains',
    referenceDescription:
      'Find links, backlinks, unlinked documents and tags in text or frontmatter.',
  },
  settings: {
    prefixes: ['brains_settings'],
    title: 'Settings',
    referenceGroup: 'brains',
    referenceDescription:
      'The settings of one brain by name, with where each value in effect comes from.',
  },
  read_asset: {
    prefixes: ['brains_assets'],
    title: 'Assets',
    referenceGroup: 'brains',
    referenceDescription:
      'Get file details and temporary download links for assets such as images, PDFs and large Markdown files, and move, copy or delete them.',
  },
  upload: {
    prefixes: ['brains_uploads'],
    title: 'Upload',
    referenceGroup: 'brains',
    referenceDescription:
      'Start, track, complete or cancel uploads. Send file data through [File transfer](#tag/file-transfer).',
  },
  files: {
    prefixes: ['brains_assetLinks'],
    title: 'Files and folders',
    referenceGroup: 'brains',
    referenceDescription: 'Rewrite or remove the links that point at an asset.',
  },
  trash: {
    prefixes: ['brains_trash'],
    title: 'Trash',
    referenceGroup: 'brains',
    referenceDescription: 'Restore deleted items or remove them permanently.',
  },
  skills: {
    prefixes: ['brains_skills'],
    title: 'Skills',
    referenceGroup: 'brains',
    referenceDescription:
      'Manage agent skills in folders such as `.claude/skills`. Import a skill from skills.sh, GitHub or a bundle of files.',
  },
  publish: {
    prefixes: ['brains_site'],
    title: 'Publish',
    referenceGroup: 'brains',
    referenceDescription: 'Publish and unpublish pages and check the status of site builds.',
  },
  folder_sync: {
    prefixes: ['brains_folderSync'],
    title: 'Folder sync',
    referenceGroup: 'brains',
    referenceDescription:
      'Connect a local folder to a brain, submit batches of changes and confirm sync progress.',
  },
  skill_registry: {
    prefixes: ['skillRegistry'],
    title: 'Skill registry',
    referenceGroup: 'skillRegistry',
    referenceDescription: 'Browse the skill registry and preview skills before importing them.',
  },
} as const satisfies Readonly<Record<string, ToolIdentity>>;

export type PrefixTool = keyof typeof TOOL_CATALOG;
