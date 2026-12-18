import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { generatedToolRowOf } from '../tools/operations.ts';
import { deriveOpName, type OpNamingTool, singular } from './derive-op.ts';

const TOOLS = {
  comments: { scope: 'brains', resource: ['comments'] },
  versions: { scope: 'brains', resource: ['versions'] },
  brains: { scope: 'brains', resource: ['brains'] },
  members: { scope: 'brains', resource: ['members'] },
  share: { scope: 'brains', resource: ['documents', 'access'] },
  shared_with_me: { scope: 'brains', resource: ['documents'] },
  invitations: { scope: 'workspaces', resource: ['invitations'] },
  skill_registry: { scope: 'none', resource: ['skill', 'registry'] },
  skills: { scope: 'brains', resource: ['skills'] },
  properties: { scope: 'brains', resource: ['documents', 'content', 'frontmatter'] },
  upload: { scope: 'brains', resource: ['uploads'] },
  search: { scope: 'brains', resource: ['search'] },
  read_asset: { scope: 'brains', resource: ['assets'] },
  links: { scope: 'brains', resource: ['links'] },
  trash: { scope: 'brains', resource: ['trash'] },
  settings: { scope: 'brains', resource: ['settings'] },
  publish: { scope: 'brains', resource: ['site'] },
} as const satisfies Record<string, OpNamingTool>;

const TABLE: ReadonlyArray<readonly [keyof typeof TOOLS, string, string]> = [
  ['publish', 'brains_site_get', 'get'],
  ['publish', 'brains_site_pages_list', 'list_pages'],
  ['publish', 'brains_site_pages_get', 'get_page'],
  ['publish', 'brains_site_pages_publish', 'publish_page'],
  ['publish', 'brains_site_pages_unpublish', 'unpublish_page'],
  ['publish', 'brains_site_snapshots_get', 'get_snapshot'],
  ['trash', 'brains_trash_list', 'list'],
  ['trash', 'brains_trash_restore', 'restore'],
  ['trash', 'brains_trash_delete', 'delete'],
  ['trash', 'brains_trash_empty', 'empty'],
  ['links', 'brains_links_backlinks_list', 'list_backlinks'],
  ['links', 'brains_links_forward_list', 'list_forward'],
  ['links', 'brains_links_dead_list', 'list_dead'],
  ['links', 'brains_links_orphans_list', 'list_orphans'],
  ['links', 'brains_links_hubs_list', 'list_hubs'],
  ['comments', 'brains_comments_update', 'update'],
  ['comments', 'brains_comments_messages_create', 'create_message'],
  ['comments', 'brains_comments_messages_update', 'update_message'],
  ['comments', 'brains_comments_messages_delete', 'delete_message'],
  ['comments', 'brains_comments_list', 'list'],
  ['comments', 'brains_comments_get', 'get'],
  ['comments', 'brains_comments_create', 'create'],
  ['comments', 'brains_comments_delete', 'delete'],
  ['versions', 'brains_documents_versions_list', 'list_document'],
  ['versions', 'brains_documents_versions_get', 'get_document'],
  ['versions', 'brains_documents_versions_restore', 'restore_document'],
  ['versions', 'brains_assets_versions_list', 'list_asset'],
  ['versions', 'brains_assets_versions_get', 'get_asset'],
  ['versions', 'brains_assets_versions_restore', 'restore_asset'],
  ['brains', 'brains_list', 'list'],
  ['brains', 'brains_get', 'get'],
  ['brains', 'brains_create', 'create'],
  ['brains', 'brains_update', 'update'],
  ['brains', 'workspaces_list', 'list_workspaces'],
  ['settings', 'brains_settings_get', 'get'],
  ['settings', 'brains_settings_update', 'update'],
  ['members', 'brains_members_list', 'list'],
  ['members', 'brains_members_get', 'get'],
  ['members', 'brains_members_add', 'add'],
  ['members', 'brains_members_update', 'update'],
  ['members', 'brains_members_remove', 'remove'],
  ['members', 'workspaces_members_list', 'list_workspace'],
  ['members', 'workspaces_members_get', 'get_workspace'],
  ['share', 'brains_documents_access_list', 'list'],
  ['share', 'brains_documents_access_add', 'add'],
  ['share', 'brains_documents_access_get', 'get'],
  ['share', 'brains_documents_access_remove', 'remove'],
  ['shared_with_me', 'brains_documents_get', 'get'],
  ['shared_with_me', 'brains_documents_lookup', 'lookup'],
  ['shared_with_me', 'brains_documents_content_get', 'get_content'],
  ['shared_with_me', 'brains_documents_content_lookup', 'lookup_content'],
  ['shared_with_me', 'brains_documents_headings_list', 'list_headings'],
  ['shared_with_me', 'brains_documents_content_write', 'write_content'],
  ['shared_with_me', 'brains_documents_content_findReplace', 'find_replace_content'],
  ['invitations', 'workspaces_invitations_list', 'list'],
  ['invitations', 'workspaces_invitations_create', 'create'],
  ['invitations', 'workspaces_invitations_get', 'get'],
  ['invitations', 'workspaces_invitations_update', 'update'],
  ['invitations', 'workspaces_invitations_resend', 'resend'],
  ['invitations', 'workspaces_invitations_delete', 'delete'],
  ['invitations', 'me_invitations_get', 'get_my'],
  ['invitations', 'me_invitations_accept', 'accept_my'],
  ['invitations', 'me_invitations_decline', 'decline_my'],
  ['skill_registry', 'skillRegistry_search', 'search'],
  ['skill_registry', 'skillRegistry_discover', 'discover'],
  ['skills', 'brains_skills_list', 'list'],
  ['skills', 'brains_skills_import', 'import'],
  ['skills', 'brains_skills_replace', 'replace'],
  ['skills', 'brains_skills_update', 'update'],
  ['properties', 'brains_documents_content_frontmatter_patch', 'patch'],
  ['upload', 'brains_uploads_create', 'create'],
  ['upload', 'brains_uploads_complete', 'complete'],
  ['upload', 'brains_uploads_get', 'get'],
  ['upload', 'brains_uploads_list', 'list'],
  ['upload', 'brains_uploads_delete', 'delete'],
  ['upload', 'brains_uploads_refresh', 'refresh'],
];

const procedures = listPublicApiProcedures(publicApiContract);
const operationIds = new Set(procedures.map((entry) => entry.route.operationId));
const OP_NAME = /^[a-z]+(_[a-z]+)*$/;

describe('deriveOpName', () => {
  test.each(TABLE)('%s %s derives %s', (tool, operationId, expected) => {
    expect(operationIds.has(operationId)).toBe(true);
    expect(deriveOpName(operationId, TOOLS[tool])).toBe(expected);
  });

  test('every operation a contract tool names derives a snake_case name', () => {
    const named = procedures.flatMap((entry) => {
      const row = generatedToolRowOf(entry.route.operationId);
      return row === undefined ? [] : [[entry.route.operationId, row] as const];
    });
    expect(named.length).toBeGreaterThan(0);
    for (const [operationId, row] of named) expect(deriveOpName(operationId, row)).toMatch(OP_NAME);
  });

  test('every contract operation derives a snake_case name without a tool', () => {
    for (const operationId of operationIds)
      expect(deriveOpName(operationId, { scope: 'none', resource: [] })).toMatch(OP_NAME);
  });

  test('a resource that names the verb keeps the verb', () => {
    expect(deriveOpName('brains_search', TOOLS.search)).toBe('search');
  });
});

describe('singular', () => {
  test.each([
    ['candidates', 'candidate'],
    ['entries', 'entry'],
    ['aliases', 'alias'],
    ['access', 'access'],
    ['status', 'status'],
    ['analysis', 'analysis'],
    ['metadata', 'metadata'],
  ])('%s becomes %s', (word, expected) => {
    expect(singular(word)).toBe(expected);
  });
});

test.each([
  ['me_notifications_markRead', { scope: 'none', resource: [] }, 'mark_read_my_notification'],
  ['me_invitations_list', { scope: 'workspaces', resource: ['invitations'] }, 'list_my'],
  ['brains_folderSync_batches_get', { scope: 'brains', resource: ['folder', 'sync'] }, 'get_batch'],
  ['brains_trash_cleanUp', { scope: 'brains', resource: ['trash'] }, 'clean_up'],
] satisfies readonly [string, OpNamingTool, string][])(
  '%s derives %s',
  (operationId, tool, name) => {
    expect(deriveOpName(operationId, tool)).toBe(name);
  },
);
