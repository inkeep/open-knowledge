import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { localApiContract } from '../local-api/contract.ts';
import { VersionNotFoundSchema } from './brain-content-schemas.ts';
import { publicApiContract } from './contract.ts';
import { getPublicApiDeprecation, procedure } from './define.ts';
import { CAUSES } from './errors/causes/index.ts';
import namingBacklogFile from './naming-convention.allowlist.json' with { type: 'json' };
import {
  localOperationTag,
  METHODS_BY_EFFECT,
  NAMING_RULES,
  type NamedOperation,
  namingViolations,
} from './naming-convention.ts';
import { eachSchemaNode, isRecord } from './openapi-error-lists.ts';
import { listPublicApiProcedures, type PublicApiProcedure } from './procedures.ts';
import { BrainSchema, NOT_FOUND_RESOURCES, NotFoundResourceSchema } from './schemas.ts';
import { WORKSPACE_ACTION_REGISTRY } from './workspace/actions.ts';

function knownResources(data: z.ZodType): unknown {
  const values: unknown[] = [];
  eachSchemaNode(z.toJSONSchema(data, { io: 'output', unrepresentable: 'any' }), (node) => {
    const resource = isRecord(node.properties) ? node.properties.resource : undefined;
    const known = isRecord(resource) ? resource['x-extensible-enum'] : undefined;
    if (Array.isArray(known)) values.push(...known);
  });
  return values;
}

const procedures = listPublicApiProcedures(publicApiContract);

describe('upload operation refusals', () => {
  const uploads = publicApiContract.brains.uploads;
  const read = [
    'BAD_REQUEST',
    'UNAUTHORIZED',
    'FORBIDDEN',
    'NOT_FOUND',
    'SERVICE_UNAVAILABLE',
    'MEMBERSHIP_PENDING',
    'BRAIN_ACTION_STALE',
    'BRAIN_ACTION_SUPERSEDED',
    'INSUFFICIENT_ROLE',
  ] as const;
  const control = [...read, 'UPLOAD_NOT_FOUND', 'UPLOAD_STATE_CONFLICT'] as const;
  const end = [...control, 'CONCURRENT_OPERATION'] as const;
  const publish = [
    ...end,
    'WORKSPACE_READ_ONLY',
    'BRAIN_BUSY',
    'ASSET_NAME_REFUSED',
    'NAME_COLLISION',
    'PRECONDITION_FAILED',
    'TOO_MANY_REQUESTS',
    'SYNC_NOT_ACTIVE',
    'UPGRADE_REQUIRED',
    'FOLDER_SYNC_BINDING_NOT_CURRENT',
    'FOLDER_SYNC_OPERATION_REQUIRED',
    'INTERNAL_SERVER_ERROR',
    'STORAGE_QUOTA_EXCEEDED',
    'STORAGE_LIMIT_REACHED',
  ] as const;

  const expected = {
    get: [...read, 'UPLOAD_NOT_FOUND'],
    list: read,
    end,
    delete: end,
    refresh: [...control, 'WORKSPACE_READ_ONLY'],
    create: [
      ...publish,
      'FILE_TOO_LARGE',
      'IDEMPOTENCY_KEY_REUSED',
      'ASSET_UPLOADING',
      'UPLOAD_PAGE_LINK_UNAVAILABLE',
    ],
    complete: [
      ...publish,
      'CONTENT_MISMATCH',
      'STORAGE_FULL',
      'STORAGE_ERROR',
      'NOT_A_FOLDER',
      'RESERVED_DOCUMENT_NAME',
      'DOCUMENT_ALREADY_EXISTS',
      'UNSUPPORTED_ASSET_TYPE',
    ],
  } as const satisfies {
    [Op in keyof typeof uploads]: readonly (keyof (typeof uploads)[Op]['~orpc']['errorMap'])[];
  };

  for (const [operation, contract] of Object.entries(uploads)) {
    it(`declares exactly the Cloud and local refusals for ${operation}`, () => {
      expect(Object.keys(contract['~orpc'].errorMap).sort()).toEqual(
        expected[operation as keyof typeof uploads].toSorted(),
      );
    });
  }
});

const readsOnQuery: Readonly<Record<string, string>> = {
  brains_links_backlinkCounts_get:
    'It takes up to 500 document names, more than a query string can carry, so they travel as a JSON request body.',
  brains_links_dead_list:
    'Its optional filter takes up to 500 source document names, more than a query string can carry, so they travel as a JSON request body.',
  brains_folders_revisions_get:
    'It takes up to 500 folder IDs, more than a query string can carry, so they travel as a JSON request body.',
  brains_folderSync_bindings_snapshot_get:
    'It takes up to 1,000 exact subjects and 64 renames, more than a query string can carry, so they travel as a JSON request body.',
  brains_search:
    'Its structured search options (intent, ranking, scopes) travel as a JSON request body.',
};

const accessChangeRetry =
  'Check current access after an uncertain outcome. Reusing a stale role version or audience preview returns 412.';

const alreadyExists =
  'A repeat answers 409 because the first call created the name, and without an idempotency key a caller cannot tell its own earlier success from an older one.';

const editKeyLifetime =
  'Cloud keeps an edit key for 10 minutes across brain unloads. A local server can forget it sooner when it stops. After that the edit can apply again. Use `ifMatch` to reject a retry if the text has changed.';

const themeChangeRetry =
  'A repeat sends an `ifMatch` the first call made stale and answers 412. Read the theme before retrying.';

const writesNotIdempotent: Readonly<Record<string, string>> = {
  brains_documents_access_add: 'Repeating an add after a removal can restore access.',
  brains_documents_access_remove: accessChangeRetry,
  brains_documents_access_update: accessChangeRetry,
  brains_members_add: 'Repeating an add after a removal can restore access.',
  brains_members_update: accessChangeRetry,
  brains_members_remove: accessChangeRetry,
  brains_leave: 'Repeating a leave after someone grants access again removes the new role.',
  brains_audience_switch: accessChangeRetry,
  brains_comments_create:
    'Without an `idempotencyKey`, a repeat starts a second thread. Send a key on the first request and repeat it on every retry to post once.',
  brains_comments_messages_create:
    'Without an `idempotencyKey`, a repeat posts a second reply. Send a key on the first request and repeat it on every retry to post once.',
  brains_transfer:
    'A repeat finds the brain already in the target workspace and answers 409 with `data.reason: same_workspace`. Read the brain before retrying.',
  brains_skills_moveToAgents:
    'A repeat, once the first call has put the skill in `.agents/skills`, answers `moved: false` rather than the first answer. Read the skill and check its `path` and `symlinkedHosts` before retrying.',
  brains_skills_resolveFork:
    'A repeat finds the fork already resolved and answers 409 with `data.reason: not_forked`. Read the skill and check that `forks` is empty before retrying.',
  brains_skills_rename:
    'A repeat finds the old name gone and answers 404. Read the skills list to see whether the new name exists before retrying.',
  workspaces_invitations_create:
    'A repeat while the first invitation is pending and unexpired answers 409 with `ALREADY_INVITED` instead of the first answer, and creates nothing. After a lost response, workspaces_invitations_list with sender=me shows whether the invitation exists.',
  workspaces_invitations_resend:
    'Each call emails the invitation again and restarts its expiry, and a document invitation gets a new link each time, so a repeat sends another email. The hourly limits are ten resends per address in a workspace and one hundred per caller across workspaces.',
  workspaces_create:
    'Each call creates another workspace owned by the caller. A refusal creates nothing, and once the creating transaction commits the call answers 201 even when the owner grant is still being applied, so only a lost response leaves the outcome unknown. A repeat then creates another workspace. There is no per-account workspace creation limit.',
  me_settings_themes_delete: themeChangeRetry,
  me_settings_themes_create:
    'A repeat answers 409 for the existing name, and without an idempotency key a caller cannot tell its own earlier success from an older theme of the same name.',
  me_bugReports_create:
    'Each call files another ticket, so a repeat after a lost answer files the report twice. An account can send ten reports an hour, which bounds what repeats can file.',
  me_notifications_markRead:
    'A repeat with a thread or workspace ID takes a new server cutoff and can mark additional notifications.',
  me_deletion_reactivate:
    'A repeat finds the account already active and answers 409 with `data.reason: account_active`. Read the account with me_get before retrying.',
  brains_documents_create: alreadyExists,
  brains_skills_duplicate: alreadyExists,
  brains_skills_import: alreadyExists,
  brains_folders_create: alreadyExists,
  brains_documents_duplicate:
    'Without an `idempotencyKey`, each call makes another copy under the next free name, so a repeat leaves a second copy.',
  brains_folders_duplicate:
    'Without an `idempotencyKey`, each call makes another copy under the next free name, so a repeat leaves a second copy.',
  brains_assets_duplicate:
    'Without an `idempotencyKey`, each call makes another copy under the next free name, so a repeat leaves a second copy.',
  brains_documents_undo:
    'Without an `idempotencyKey`, each call undoes further edits of the session, so a repeat undoes more than the first call did. Send a key on the first request and repeat it on every retry to undo once.',
  brains_documents_content_write: `Without an \`idempotencyKey\`, a repeated \`append\` or \`prepend\` adds the content again. ${editKeyLifetime}`,
  brains_documents_content_findReplace: `Without an \`idempotencyKey\`, a repeat can replace the next match of \`find\` when \`replace\` contains it. ${editKeyLifetime}`,
  brains_documents_versions_restore:
    'A restore is itself a new version, so a repeat adds another version even though the content is already restored.',
  brains_uploads_create:
    'The idempotency key is optional so a client can start an upload without one; a repeat without it reserves a second upload under a numbered name. With the same key and body a repeat returns the same upload.',
  brains_site_pages_publish:
    'Without an `idempotencyKey`, a repeat can start a second build once the first finishes. The same key and body return the original snapshot.',
  brains_site_pages_unpublish:
    'The request identifies a page. Repeating it can take down a newer version or cancel a new build.',
  brains_uploads_refresh:
    'Each call issues a new part token and invalidates the previous one, so a repeat leaves different descriptors live than the first call did.',
  workspaces_billing_openPortal:
    'Each call creates a new Stripe customer portal session with a new URL, so a repeat leaves another session open than the first call did.',
};

const NAMING_BACKLOG_FILE = 'packages/core/src/public-api/naming-convention.allowlist.json';

const namingBacklog: Readonly<Record<string, readonly string[]>> = namingBacklogFile;

const contracts = [
  { namespace: [], contract: publicApiContract },
  { namespace: ['local'], contract: localApiContract },
];

function strayReplacements(contract: Parameters<typeof listPublicApiProcedures>[0]): string[] {
  const entries = listPublicApiProcedures(contract);
  const current = new Set(
    entries
      .filter((entry) => getPublicApiDeprecation(entry.procedure) === undefined)
      .map((entry) => entry.route.operationId),
  );
  return entries.flatMap((entry) => {
    const replacement = getPublicApiDeprecation(entry.procedure)?.replacement;
    return replacement === undefined || current.has(replacement)
      ? []
      : [`${entry.route.operationId}: ${replacement}`];
  });
}

const taggedOperations = contracts.flatMap(({ namespace, contract }) =>
  listPublicApiProcedures(contract).map((entry) => ({
    document: namespace.join('.') || 'public',
    routerKey: [...namespace, ...entry.path],
    tags: entry.route.tags ?? [],
  })),
);

const namedOperations: NamedOperation[] = contracts.flatMap(({ namespace, contract }) =>
  listPublicApiProcedures(contract).map((entry) => ({
    routerKey: [...namespace, ...entry.path],
    operationId: entry.route.operationId,
    method: entry.route.method,
    path: entry.route.path,
    effect: entry.meta.effect,
  })),
);

const namedOperationsByKey = new Map(
  namedOperations.map((operation) => [operation.routerKey.join('.'), operation]),
);

function pathInput(entry: PublicApiProcedure): z.ZodObject | undefined {
  if (entry.route.inputStructure !== 'detailed') return entry.input;
  const params = entry.input?.shape.params;
  expect(params, entry.route.operationId).toBeInstanceOf(z.ZodObject);
  return params instanceof z.ZodObject ? params : undefined;
}

function queryInput(entry: PublicApiProcedure): z.ZodObject | undefined {
  if (entry.route.inputStructure !== 'detailed') return entry.input;
  const query = entry.input?.shape.query;
  expect(query, entry.route.operationId).toBeInstanceOf(z.ZodObject);
  return query instanceof z.ZodObject ? query : undefined;
}

function operationIds(entries: readonly PublicApiProcedure[]): string[] {
  return entries.map((entry) => entry.route.operationId).sort();
}

function describeExceptions(exceptions: Readonly<Record<string, string>>): string {
  return Object.entries(exceptions)
    .map(([operationId, reason]) => `${operationId}: ${reason}`)
    .join('\n');
}

describe('public API contract', () => {
  it('declares the public procedures', () => {
    expect(procedures.map((entry) => entry.route.operationId).sort()).toEqual([
      'brains_assetLinks_remove',
      'brains_assetLinks_rewrite',
      'brains_assets_delete',
      'brains_assets_duplicate',
      'brains_assets_get',
      'brains_assets_lookup',
      'brains_assets_move',
      'brains_assets_versions_get',
      'brains_assets_versions_list',
      'brains_assets_versions_restore',
      'brains_audience_get',
      'brains_audience_switch',
      'brains_bootstrap_get',
      'brains_comments_create',
      'brains_comments_delete',
      'brains_comments_get',
      'brains_comments_list',
      'brains_comments_messages_create',
      'brains_comments_messages_delete',
      'brains_comments_messages_get',
      'brains_comments_messages_update',
      'brains_comments_update',
      'brains_create',
      'brains_delete',
      'brains_documentShares_list',
      'brains_documents_access_add',
      'brains_documents_access_get',
      'brains_documents_access_list',
      'brains_documents_access_remove',
      'brains_documents_access_update',
      'brains_documents_content_findReplace',
      'brains_documents_content_frontmatter_patch',
      'brains_documents_content_get',
      'brains_documents_content_lookup',
      'brains_documents_content_write',
      'brains_documents_create',
      'brains_documents_delete',
      'brains_documents_duplicate',
      'brains_documents_get',
      'brains_documents_headings_list',
      'brains_documents_lookup',
      'brains_documents_move',
      'brains_documents_slideSource_get',
      'brains_documents_undo',
      'brains_documents_versions_get',
      'brains_documents_versions_list',
      'brains_documents_versions_restore',
      'brains_files_import',
      'brains_files_list',
      'brains_folderSync_batches_acknowledge',
      'brains_folderSync_batches_execute',
      'brains_folderSync_batches_finalize',
      'brains_folderSync_batches_get',
      'brains_folderSync_batches_pages_add',
      'brains_folderSync_batches_register',
      'brains_folderSync_batches_seal',
      'brains_folderSync_batches_stage',
      'brains_folderSync_bindings_register',
      'brains_folderSync_bindings_replace',
      'brains_folderSync_bindings_snapshot_get',
      'brains_folderSync_capabilities_get',
      'brains_folders_create',
      'brains_folders_delete',
      'brains_folders_duplicate',
      'brains_folders_get',
      'brains_folders_lookup',
      'brains_folders_move',
      'brains_folders_revisions_get',
      'brains_get',
      'brains_leave',
      'brains_links_backlinkCounts_get',
      'brains_links_backlinks_list',
      'brains_links_dead_list',
      'brains_links_forward_list',
      'brains_links_graph_get',
      'brains_links_hubs_list',
      'brains_links_orphans_list',
      'brains_list',
      'brains_members_add',
      'brains_members_get',
      'brains_members_list',
      'brains_members_remove',
      'brains_members_update',
      'brains_previewTransfer',
      'brains_search',
      'brains_server_get',
      'brains_server_status_get',
      'brains_settings_get',
      'brains_settings_update',
      'brains_site_get',
      'brains_site_pages_get',
      'brains_site_pages_list',
      'brains_site_pages_publish',
      'brains_site_pages_unpublish',
      'brains_site_snapshots_get',
      'brains_skills_delete',
      'brains_skills_duplicate',
      'brains_skills_get',
      'brains_skills_import',
      'brains_skills_list',
      'brains_skills_moveToAgents',
      'brains_skills_reimport',
      'brains_skills_rename',
      'brains_skills_replace',
      'brains_skills_resolveFork',
      'brains_skills_revert',
      'brains_skills_update',
      'brains_skills_upstream_get',
      'brains_symlinks_delete',
      'brains_symlinks_get',
      'brains_tags_documents_list',
      'brains_tags_list',
      'brains_transfer',
      'brains_trash_delete',
      'brains_trash_empty',
      'brains_trash_get',
      'brains_trash_list',
      'brains_trash_restore',
      'brains_update',
      'brains_uploads_complete',
      'brains_uploads_create',
      'brains_uploads_delete',
      'brains_uploads_end',
      'brains_uploads_get',
      'brains_uploads_list',
      'brains_uploads_refresh',
      'invitations_get',
      'me_brains_markOpened',
      'me_bugReports_create',
      'me_deletion_reactivate',
      'me_get',
      'me_invitations_accept',
      'me_invitations_decline',
      'me_invitations_get',
      'me_invitations_list',
      'me_joinableWorkspaces_list',
      'me_notifications_get',
      'me_notifications_list',
      'me_notifications_markRead',
      'me_sessions_end',
      'me_sessions_get',
      'me_sessions_list',
      'me_settings_get',
      'me_settings_themes_create',
      'me_settings_themes_delete',
      'me_settings_themes_get',
      'me_settings_themes_list',
      'me_settings_themes_replace',
      'me_settings_update',
      'me_sharedDocuments_list',
      'me_update',
      'plans_get',
      'plans_list',
      'skillRegistry_discover',
      'skillRegistry_get',
      'skillRegistry_list',
      'skillRegistry_search',
      'trialOffers_get',
      'trialOffers_list',
      'workspaces_billing_openCheckout',
      'workspaces_billing_openPortal',
      'workspaces_brainAliases_preview',
      'workspaces_brains_get',
      'workspaces_companyDomains_approve',
      'workspaces_companyDomains_get',
      'workspaces_companyDomains_list',
      'workspaces_companyDomains_remove',
      'workspaces_create',
      'workspaces_delete',
      'workspaces_get',
      'workspaces_invitations_create',
      'workspaces_invitations_delete',
      'workspaces_invitations_get',
      'workspaces_invitations_list',
      'workspaces_invitations_resend',
      'workspaces_invitations_update',
      'workspaces_join',
      'workspaces_leave',
      'workspaces_list',
      'workspaces_members_get',
      'workspaces_members_list',
      'workspaces_members_remove',
      'workspaces_members_update',
      'workspaces_trial_get',
      'workspaces_trial_update',
      'workspaces_update',
    ]);
  });

  it.each(['brains_documents_access_list', 'brains_documents_access_get'])(
    '%s declares brain sharing permission for deleted files and document sharing permission for live files',
    (operationId) => {
      const entry = procedures.find(({ route }) => route.operationId === operationId);
      expect(entry?.meta.permission.requires).toMatchObject({
        kind: 'document-relation',
        document: { object: 'document', relation: 'can_share' },
        whenDeleted: { brain: { object: 'brain', relation: 'can_share' } },
      });
    },
  );

  it('keeps the new brain alias suggestion on an unlisted workspace route', () => {
    const preview = procedures.find(
      ({ route }) => route.operationId === 'workspaces_brainAliases_preview',
    );
    expect(preview).toMatchObject({
      route: { method: 'GET', path: '/v1/workspaces/{workspaceId}/brain-aliases/preview' },
      meta: { unlisted: true, credentials: 'api-client' },
    });
  });

  it('keeps the desktop sign-out Keep action on an unlisted upload route', () => {
    const end = procedures.find(({ route }) => route.operationId === 'brains_uploads_end');
    expect(end).toMatchObject({
      route: { method: 'POST', path: '/v1/brains/{brainId}/uploads/{uploadId}/end' },
      meta: { unlisted: true, credentials: 'api-client' },
    });
  });

  it('lists each brain route once, with workspaces_brains_get accepting IDs or aliases', () => {
    const aliasForm = procedures.filter(({ route }) =>
      route.path.startsWith('/v1/workspaces/{workspaceId}/brains/{brainId}'),
    );
    expect(aliasForm.map(({ route }) => route.operationId)).toEqual(['workspaces_brains_get']);
    const lookup = aliasForm[0];
    const source = procedures.find(({ route }) => route.operationId === 'brains_get');
    expect(lookup?.route).toMatchObject({
      method: 'GET',
      path: '/v1/workspaces/{workspaceId}/brains/{brainId}',
    });
    expect(source?.route).toMatchObject({ method: 'GET', path: '/v1/brains/{brainId}' });
    expect(source?.output).toBe(BrainSchema);
    const sourceRequires = source?.meta.permission?.requires;
    if (sourceRequires?.kind !== 'brain-reader')
      throw new Error('brains_get reads as brain-reader');
    const { failedCreator, ...readersBoth } = sourceRequires;
    expect(lookup?.meta.permission?.requires).toEqual(readersBoth);
    expect(failedCreator).toMatchObject({ identity: 'brain.createdBy', whileStatus: 'failed' });
    expect([lookup?.meta.effect, lookup?.meta.stability]).toEqual([
      source?.meta.effect,
      source?.meta.stability,
    ]);
    expect(lookup?.meta.mcp).toBeUndefined();
    const { BRAIN_BUSY, ...answeredByBoth } = source?.procedure['~orpc'].errorMap ?? {};
    expect(BRAIN_BUSY).toBeDefined();
    expect(Object.keys(lookup?.procedure['~orpc'].errorMap ?? {})).toEqual(
      Object.keys(answeredByBoth),
    );
    expect(Object.keys(lookup?.input?.shape ?? {}).sort()).toEqual([
      'brainId',
      'includeUsage',
      'workspaceId',
    ]);
  });

  it('requires path identity and accepts only role and ifMatch in a recipient patch body', () => {
    for (const entry of procedures.filter(
      ({ route }) => route.operationId === 'brains_members_update',
    )) {
      const params = {
        brainId: 'brain-one',
        userId: 'user-one',
      };
      const body = { role: 'viewer', ifMatch: '"3"' };
      expect(entry.input?.safeParse({ params, body }).success).toBe(true);
      for (const extra of [
        { brainId: 'other' },
        { userId: 'other' },
        { members: [] },
        { revision: '1' },
      ])
        expect(entry.input?.safeParse({ params, body: { ...body, ...extra } }).success).toBe(false);
      expect(entry.input?.safeParse({ params, body: { ...body, role: 'owner' } }).success).toBe(
        true,
      );
      expect(entry.input?.safeParse({ params, body: { role: 'viewer' } }).success).toBe(false);
      for (const ifMatch of ['3', 'W/"3"', '"3" '])
        expect(entry.input?.safeParse({ params, body: { ...body, ifMatch } }).success).toBe(false);
      expect(entry.input?.safeParse({ ...params, ...body }).success).toBe(false);
    }
  });

  it('requires the ifMatch query parameter and rejects a recipient removal body', () => {
    for (const entry of procedures.filter(
      ({ route }) => route.operationId === 'brains_members_remove',
    )) {
      const params = {
        brainId: 'brain-one',
        userId: 'user-one',
      };
      const input = { params, query: { ifMatch: '"3"' } };
      expect(entry.input?.safeParse(input).success).toBe(true);
      expect(entry.input?.safeParse({ ...input, body: {} }).success).toBe(false);
      expect(entry.input?.safeParse({ params, query: {} }).success).toBe(false);
      expect(entry.input?.safeParse({ params, body: { ifMatch: '"3"' } }).success).toBe(false);
    }
  });

  it('leaves a brain with only the brain ID', () => {
    const entry = procedures.find(({ route }) => route.operationId === 'brains_leave');
    const input = { brainId: 'brain-one' };
    expect(entry?.route.method).toBe('POST');
    expect(entry?.input?.safeParse(input).success).toBe(true);
    for (const extra of [{ ifMatch: '"3"' }, { revision: '3' }, { userId: 'user-two' }])
      expect(entry?.input?.safeParse({ ...input, ...extra }).success).toBe(false);
    expect(entry?.procedure['~orpc'].errorMap).not.toHaveProperty('PRECONDITION_FAILED');
  });

  it('deletes a brain by its path without a revision or body', () => {
    const entry = procedures.find(({ route }) => route.operationId === 'brains_delete');
    const params = { brainId: 'brain-one' };
    expect(entry?.route.method).toBe('DELETE');
    expect(entry?.input?.safeParse({ params }).success).toBe(true);
    expect(
      entry?.input?.safeParse({ params, query: { expectedWorkspaceId: 'workspace-one' } }).success,
    ).toBe(true);
    expect(entry?.input?.safeParse({ params, query: { revision: '3' } }).success).toBe(false);
    expect(entry?.input?.safeParse({ params, body: {} }).success).toBe(false);
  });

  it.each([
    [
      'me_settings_themes_delete',
      procedures,
      { themeId: 'saved-ocean' },
      { ifMatch: '"theme-tag"' },
    ],
    [
      'local_me_settings_themes_delete',
      listPublicApiProcedures(localApiContract),
      { themeId: 'saved-ocean' },
      { ifMatch: '"theme-tag"' },
    ],
  ] as const)(
    '%s requires a conditional query and rejects a body',
    (operationId, entries, params, query) => {
      const entry = entries.find(({ route }) => route.operationId === operationId);
      expect(entry?.route.method).toBe('DELETE');
      const input = { params, query };
      expect(entry?.input?.safeParse(input).success).toBe(true);
      expect(entry?.input?.safeParse({ ...input, body: query }).success).toBe(false);
      expect(entry?.input?.safeParse({ params, query: {} }).success).toBe(false);
      expect(entry?.input?.safeParse({ params, body: query }).success).toBe(false);
      expect(entry?.input?.safeParse({ ...params, ...query }).success).toBe(false);
    },
  );

  it('takes undo steps as a count from 1 to 1000 or all, one by default', () => {
    const input = procedures.find(
      ({ route }) => route.operationId === 'brains_documents_undo',
    )?.input;
    const ref = {
      brainId: 'local',
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      sessionId: 'agent-1',
    };
    expect(input?.parse(ref)).toMatchObject({ steps: 1 });
    expect(input?.safeParse({ ...ref, steps: 3 }).success).toBe(true);
    expect(input?.safeParse({ ...ref, steps: 1000 }).success).toBe(true);
    expect(input?.safeParse({ ...ref, steps: 'all' }).success).toBe(true);
    for (const steps of [0, 1001, 1.5, 'last', 'session'])
      expect(input?.safeParse({ ...ref, steps }).success, String(steps)).toBe(false);
    for (const legacy of [
      { session: 'agent-1' },
      { scope: 'last' },
      { count: 2 },
      { documentPath: 'a' },
    ])
      expect(input?.safeParse({ ...ref, ...legacy }).success, JSON.stringify(legacy)).toBe(false);
  });

  it('names the missing resource on every document read', () => {
    const documentReads = procedures.filter((entry) =>
      /^(brains_documents_get|brains_documents_lookup|brains_documents_content_get|brains_documents_content_lookup|brains_documents_headings_list|brains_documents_versions_list)$/.test(
        entry.route.operationId,
      ),
    );
    expect(documentReads).toHaveLength(6);
    for (const entry of documentReads) {
      const errors = entry.procedure['~orpc'].errorMap as Record<string, { data?: z.ZodType }>;
      const declared = errors.NOT_FOUND?.data;
      expect(declared && knownResources(declared), entry.route.operationId).toEqual([
        ...NOT_FOUND_RESOURCES,
      ]);
      expect(declared?.safeParse({ resource: 'route' }).success, entry.route.operationId).toBe(
        true,
      );
    }
    expect(NotFoundResourceSchema.parse({ resource: 'document' })).toEqual({
      resource: 'document',
    });
    expect(NotFoundResourceSchema.parse({ resource: 'brain' })).toEqual({ resource: 'brain' });
    expect(NotFoundResourceSchema.safeParse(undefined).success).toBe(false);
  });

  it('declares the plan limit refusal on every operation whose workspace action is limited by a plan limit', () => {
    const limited = procedures.flatMap(({ route, meta, procedure }) => {
      const requires = meta.permission.requires;
      return requires?.kind === 'action' && requires.resource === 'workspace'
        ? WORKSPACE_ACTION_REGISTRY[requires.action].limitedBy.map((limit) => ({
            route,
            procedure,
            limit,
          }))
        : [];
    });
    expect(limited.map(({ route }) => route.operationId)).toContain('brains_create');
    const undeclared = limited.flatMap(({ route, procedure, limit }) => {
      const schema = (
        procedure['~orpc'].errorMap as Record<string, { data?: z.ZodType } | undefined>
      ).PLAN_LIMIT?.data;
      const parsed = schema?.safeParse({ limit, maximum: 2, reasons: ['plan_limit'] });
      return parsed?.success === true &&
        (parsed.data as { readonly limit?: unknown }).limit === limit
        ? []
        : [`${route.operationId} ${limit}`];
    });
    expect(undeclared).toEqual([]);
  });

  const errorMapOf = (operationId: string) =>
    procedures.find((candidate) => candidate.route.operationId === operationId)?.procedure['~orpc']
      .errorMap as Record<string, { data?: z.ZodType } | undefined>;

  it('uses named causes for invitation conflicts and hides unknown invitations on each read', () => {
    for (const { route } of procedures) {
      if (!route.operationId.includes('invitations_')) continue;
      const codes = Object.keys(errorMapOf(route.operationId));
      expect(codes, route.operationId).not.toContain('CONFLICT');
      if (route.operationId.endsWith('_get'))
        expect(codes, route.operationId).toContain('NOT_FOUND');
    }
  });

  it.each(['me_invitations_accept', 'workspaces_join'])(
    'declares on %s every cause an accept or join answers with, the temporary seat refusal as a retryable cause, and no reason-carrying conflict',
    (operationId) => {
      const errors = errorMapOf(operationId);
      for (const code of [
        'SEAT_BILLING_REFUSED',
        'CONCURRENT_OPERATION',
        'INVITATION_UNUSABLE',
        'BRAIN_SETTING_UP',
        'WORKSPACE_MEMBERSHIP_LIMIT',
        'ADMINISTRATOR_REQUIRED',
        'BRAIN_ACCESS_BLOCKED',
        'BILLING_UNAVAILABLE',
      ] as const)
        expect(Object.keys(errors), code).toContain(code);
      expect(CAUSES.BILLING_UNAVAILABLE).toMatchObject({ status: 503, retryable: true });
      expect(CAUSES.BRAIN_SETTING_UP).toMatchObject({ status: 409, retryable: true });
      expect(CAUSES.SEAT_BILLING_REFUSED).toMatchObject({ status: 409, retryable: false });
      expect(Object.keys(errors)).not.toContain('CONFLICT');
    },
  );

  it('declares the workspace limit causes on workspaces_create and no company domain cause', () => {
    const errors = errorMapOf('workspaces_create');
    expect(Object.keys(errors)).toEqual(
      expect.arrayContaining(['WORKSPACE_MEMBERSHIP_LIMIT', 'PERSONAL_WORKSPACE_LIMIT']),
    );
    expect(Object.keys(errors)).not.toContain('COMPANY_DOMAIN_REFUSED');
    expect(Object.keys(errors)).not.toContain('CONFLICT');
  });

  it('declares read-only file invitations and unusable invitations as causes that refuse direct acceptance', () => {
    const errors = errorMapOf('me_invitations_accept');
    const readOnly = { permission: 'can_view', reasons: ['workspace_read_only'] };
    expect(errors.WORKSPACE_READ_ONLY?.data?.parse(readOnly)).toEqual(readOnly);
    expect(errors.WORKSPACE_READ_ONLY?.data?.safeParse({}).success).toBe(true);
    expect(Object.keys(errors)).toContain('INVITATION_UNUSABLE');
    expect(errors.INVITATION_UNUSABLE?.data).toBeUndefined();
  });

  it('never describes workspaces_join as giving a joiner no brain access', () => {
    const description = procedures.find(
      (candidate) => candidate.route.operationId === 'workspaces_join',
    )?.route.description;
    expect(description).not.toContain('no brain access');
  });

  it('marks workspaces_update stable', () => {
    const entry = procedures.find(
      (candidate) => candidate.route.operationId === 'workspaces_update',
    );
    expect(entry?.meta.stability).toBe('stable');
  });

  it.each([
    'workspaces_members_remove',
    'workspaces_leave',
    'brains_transfer',
    'brains_audience_get',
    'brains_audience_switch',
  ])('marks %s stable, as the product owner promoted it in PRD-12095', (operationId) => {
    const entry = procedures.find((candidate) => candidate.route.operationId === operationId);
    expect(entry?.meta.stability).toBe('stable');
  });

  it('declares on brains_settings_get the role refusal its can_view check answers, beside a 403 with no data', () => {
    const entry = procedures.find(
      (candidate) => candidate.route.operationId === 'brains_settings_get',
    );
    const errors = entry?.procedure['~orpc'].errorMap as Record<string, { data?: z.ZodType }>;
    const refusal = { permission: 'can_view' };
    expect(errors.INSUFFICIENT_ROLE?.data?.parse(refusal)).toEqual(refusal);
    expect(errors.INSUFFICIENT_ROLE?.data?.safeParse(undefined).success).toBe(true);
    expect(errors.FORBIDDEN?.data).toBeUndefined();
  });

  it('declares on me_invitations_decline that an invitation which no longer needs an answer is unusable, with no data', () => {
    const errors = errorMapOf('me_invitations_decline');
    expect(Object.keys(errors)).toContain('INVITATION_UNUSABLE');
    expect(errors.INVITATION_UNUSABLE?.data).toBeUndefined();
    expect(Object.keys(errors)).not.toContain('CONFLICT');
  });

  it('names a missing version, document or brain when reading one version', () => {
    const versionReads = procedures.filter(
      (entry) => entry.route.operationId === 'brains_documents_versions_get',
    );
    expect(versionReads).toHaveLength(1);
    for (const entry of versionReads) {
      const errors = entry.procedure['~orpc'].errorMap as Record<string, { data?: z.ZodType }>;
      const declared = errors.NOT_FOUND?.data;
      expect(declared && knownResources(declared), entry.route.operationId).toEqual([
        'brain',
        'document',
        'version',
      ]);
    }
    expect(VersionNotFoundSchema.parse({ resource: 'version' })).toEqual({ resource: 'version' });
  });

  it('says before its permissions what every delete removes and keeps', () => {
    for (const entry of procedures.filter((item) => item.meta.effect === 'delete')) {
      const [effect] = (entry.route.description ?? '').split('### Required permissions');
      expect(effect?.trim(), entry.route.operationId).not.toBe('');
    }
  });

  it.each([
    ['me_update', {}, { name: 'Ada' }],
    ['workspaces_update', { workspaceId: 'acme' }, { workspaceId: 'acme', name: 'Acme' }],
    ['brains_update', { brainId: 'roadmap' }, { brainId: 'roadmap', name: 'Roadmap' }],
  ] as const)('%s refuses an update that names no field', (operationId, empty, named) => {
    const input = procedures.find((entry) => entry.route.operationId === operationId)?.input;
    expect(input?.safeParse(empty).success).toBe(false);
    expect(input?.safeParse(named).success).toBe(true);
  });

  it('sets the idempotent flag only on writes', () => {
    for (const entry of procedures.filter((item) => item.meta.effect === 'read'))
      expect(entry.meta.idempotent, entry.route.operationId).toBeUndefined();
  });

  it('marks every write idempotent except the named exceptions', () => {
    const notIdempotent = procedures.filter(
      (entry) => entry.meta.effect !== 'read' && entry.meta.idempotent !== true,
    );
    expect(
      operationIds(notIdempotent),
      `A write is idempotent when it meets the definition in the "Retries and removals" guide of the OpenAPI description. Current exceptions:\n${describeExceptions(writesNotIdempotent)}`,
    ).toEqual(Object.keys(writesNotIdempotent).sort());
  });

  it('marks PUT and DELETE idempotent except conditional role mutations', () => {
    for (const entry of procedures)
      if (entry.route.method === 'PUT' || entry.route.method === 'DELETE')
        expect(entry.meta.idempotent, entry.route.operationId).toBe(
          !Object.hasOwn(writesNotIdempotent, entry.route.operationId),
        );
  });

  it('keeps operation ids, routes and CLI paths unique', () => {
    const unique = (values: string[]) => new Set(values).size === values.length;
    expect(unique(procedures.map((entry) => entry.route.operationId))).toBe(true);
    expect(unique(procedures.map((entry) => `${entry.route.method} ${entry.route.path}`))).toBe(
      true,
    );
    expect(unique(procedures.map((entry) => entry.path.join(' ')))).toBe(true);
  });

  it('gives every procedure a description and a /v1 path', () => {
    for (const entry of procedures) {
      expect(entry.meta.description.length, entry.route.operationId).toBeGreaterThan(0);
      expect(entry.route.path.startsWith('/v1/')).toBe(true);
    }
  });

  it('names every path parameter as an input field', () => {
    for (const entry of procedures) {
      const names = [...entry.route.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
      if (names.length === 0) continue;
      const input: z.ZodType | undefined = entry.input;
      const variants =
        input instanceof z.ZodUnion || input instanceof z.ZodDiscriminatedUnion
          ? input.options
          : [pathInput(entry)];
      for (const variant of variants) {
        expect(variant, entry.route.operationId).toBeInstanceOf(z.ZodObject);
        if (!(variant instanceof z.ZodObject)) continue;
        for (const name of names)
          expect(variant.shape, entry.route.operationId).toHaveProperty(name);
      }
    }
  });

  it('shapes paginated procedures as cursor and limit in, items and nextCursor out', () => {
    const paginated = procedures.filter((entry) => entry.meta.pagination);
    expect(paginated.length).toBeGreaterThan(0);
    for (const entry of paginated) {
      expect(queryInput(entry)?.shape, entry.route.operationId).toHaveProperty('cursor');
      expect(queryInput(entry)?.shape, entry.route.operationId).toHaveProperty('limit');
      const output =
        entry.route.outputStructure === 'detailed'
          ? (entry.output as z.ZodUnion<readonly z.ZodObject[]>).options
              .map((variant) => variant.shape.body)
              .find((body) => body !== undefined)
          : entry.output;
      expect(output, entry.route.operationId).toBeInstanceOf(z.ZodObject);
      if (!(output instanceof z.ZodObject)) continue;
      expect(output.shape).toHaveProperty('items');
      expect(output.shape).toHaveProperty('nextCursor');
    }
  });

  it('marks every write with the error it can return on a stale version', () => {
    for (const entry of procedures.filter((item) =>
      [item.input, item.input?.shape?.body, item.input?.shape?.query].some(
        (schema) =>
          schema instanceof z.ZodObject && ['revision', 'ifMatch'].some((key) => schema.shape[key]),
      ),
    )) {
      const errors = (entry.procedure['~orpc'] as { errorMap: Record<string, unknown> }).errorMap;
      expect(errors, entry.route.operationId).toHaveProperty('PRECONDITION_FAILED');
    }
  });

  it.each([
    'brains_members_update',
    'brains_members_remove',
    'brains_documents_access_update',
    'brains_documents_access_remove',
    'brains_audience_switch',
  ])('answers a stale %s with the current etag in data', (operationId) => {
    const entry = procedures.find(({ route }) => route.operationId === operationId);
    const errors = entry?.procedure['~orpc'].errorMap as Record<
      string,
      { data?: z.ZodType } | undefined
    >;
    const data = errors.PRECONDITION_FAILED?.data;
    expect(data?.safeParse({ etag: '"sha256-1"' }).success).toBe(true);
    expect(data?.safeParse({}).success).toBe(false);
    expect(data?.safeParse({ etag: 'sha256-1' }).success).toBe(false);
  });
});

describe('operation naming convention', () => {
  it('serves every effect on its METHODS_BY_EFFECT methods', () => {
    const offMethod = namedOperations
      .filter((operation) => !METHODS_BY_EFFECT[operation.effect].includes(operation.method))
      .map(
        (operation) =>
          `${operation.routerKey.join('.')} (${operation.operationId}): a ${operation.effect} on ${operation.method}, allowed ${METHODS_BY_EFFECT[operation.effect].join(' or ')}`,
      );
    expect(offMethod, 'Serve each effect on a method METHODS_BY_EFFECT allows').toEqual([]);
  });

  it('serves a read on QUERY only when readsOnQuery names why its input cannot use GET', () => {
    expect(
      namedOperations
        .filter((operation) => operation.method === 'QUERY')
        .map((operation) => operation.operationId)
        .sort(),
      `Every QUERY read has a readsOnQuery entry, and every entry names a QUERY read. Current entries:\n${describeExceptions(readsOnQuery)}`,
    ).toEqual(Object.keys(readsOnQuery).sort());
  });

  it('walks every public and local procedure under a unique router key', () => {
    expect(namedOperationsByKey.size).toBe(namedOperations.length);
    expect(namedOperations.some((operation) => operation.routerKey[0] === 'local')).toBe(true);
  });

  it('tags every local operation with the second level of its router key', () => {
    const mistagged = taggedOperations
      .filter(({ document }) => document === 'local')
      .filter(({ routerKey, tags }) => tags.join() !== localOperationTag(routerKey))
      .map(
        ({ routerKey, tags }) =>
          `${routerKey.join('.')}: tagged ${JSON.stringify(tags)}, expected ["${localOperationTag(routerKey)}"]`,
      );
    expect(mistagged, 'Tag each local operation with localOperationTag(routerKey)').toEqual([]);
  });

  it('names as a replacement only an operation of the same contract that is not deprecated', () => {
    expect(contracts.flatMap(({ contract }) => strayReplacements(contract))).toEqual([]);
  });

  it('reports a replacement that its contract lacks or that is deprecated itself', () => {
    const route = {
      method: 'GET',
      summary: 'List things',
      description: 'Lists the things.',
    } as const;
    const meta = {
      credentials: 'api-client',
      permission: { requires: { kind: 'authenticated-account' }, text: 'An account.' },
      stability: 'beta',
      effect: 'read',
    } as const;
    const retired = { deprecated: true, deprecatedAt: '2027-01-01', sunset: '2027-02-01' } as const;
    expect(
      strayReplacements({
        current: procedure(
          { ...route, path: '/v1/things', operationId: 'brains_things_list' },
          meta,
        ),
        replaced: procedure(
          {
            ...route,
            ...retired,
            path: '/v1/old-things',
            operationId: 'brains_oldThings_list',
            replacement: 'brains_things_list',
          },
          meta,
        ),
        missing: procedure(
          {
            ...route,
            ...retired,
            path: '/v1/lost-things',
            operationId: 'brains_lostThings_list',
            replacement: 'brains_goneThings_list',
          },
          meta,
        ),
        chained: procedure(
          {
            ...route,
            ...retired,
            path: '/v1/older-things',
            operationId: 'brains_olderThings_list',
            replacement: 'brains_oldThings_list',
          },
          meta,
        ),
      }),
    ).toEqual([
      'brains_lostThings_list: brains_goneThings_list',
      'brains_olderThings_list: brains_oldThings_list',
    ]);
  });

  it('keeps the migration backlog sorted and limited to known rules', () => {
    const keys = Object.keys(namingBacklog);
    expect(keys).toEqual([...keys].sort());
    for (const [key, rules] of Object.entries(namingBacklog))
      expect(rules, key).toEqual(NAMING_RULES.filter((rule) => rules.includes(rule)));
  });

  it('finds no naming violation the migration backlog does not list', () => {
    const unexpected = namedOperations.flatMap((operation) => {
      const key = operation.routerKey.join('.');
      return namingViolations(operation, namedOperations)
        .filter((violation) => !namingBacklog[key]?.includes(violation.rule))
        .map((violation) => `${key}: ${violation.rule}, expected ${violation.expected}`);
    });
    expect(
      unexpected,
      `Name these operations by the rules in packages/core/src/public-api/naming-convention.ts instead of adding them to ${NAMING_BACKLOG_FILE}`,
    ).toEqual([]);
  });

  it('lists only naming violations that still occur', () => {
    const stale = Object.entries(namingBacklog).flatMap(([key, rules]) => {
      const operation = namedOperationsByKey.get(key);
      const actual: readonly string[] = operation
        ? namingViolations(operation, namedOperations).map((violation) => violation.rule)
        : [];
      return rules.filter((rule) => !actual.includes(rule)).map((rule) => `${key}: ${rule}`);
    });
    expect(
      stale,
      `These operations follow the rule now or no longer exist; remove them from ${NAMING_BACKLOG_FILE}`,
    ).toEqual([]);
  });
});

describe('me_bugReports_create input', () => {
  const input = listPublicApiProcedures(publicApiContract).find(
    ({ route }) => route.operationId === 'me_bugReports_create',
  )?.input as z.ZodType;
  const report = {
    summary: 'exec timed out reading a large page',
    details: 'exec cat guides/setup.md answered timeout after 30 seconds.',
    approval: 'asked',
  };
  const withAttachments = (...filenames: string[]) => ({
    ...report,
    attachments: filenames.map((filename) => ({ filename, text: 'retrying the read' })),
  });

  it('refuses two attachments with one filename, which the report would keep as one file', () => {
    expect(
      input.safeParse(withAttachments('server.log', 'client.log')).error?.issues ?? [],
    ).toEqual([]);
    expect(
      input
        .safeParse(withAttachments('server.log', 'server.log'))
        .error?.issues.map(({ message }) => message),
    ).toEqual(['Each attachment needs its own filename.']);
  });
});

describe('brains skill write inputs', () => {
  const inputOf = (operationId: string) =>
    listPublicApiProcedures(publicApiContract).find(
      ({ route }) => route.operationId === operationId,
    )?.input as z.ZodType;
  const issues = (operationId: string, fields: object) =>
    inputOf(operationId)
      .safeParse({ brainId: '00000000-0000-4000-8000-000000000000', name: 'writer', ...fields })
      .error?.issues.map(({ path, message }) => ({ path, message })) ?? [];

  const frontmatter = { description: 'Writes' };
  const listChanges = { tags: { add: ['a'] } };

  it('requires both frontmatter and a body for PUT, including an explicit empty body', () => {
    expect(issues('brains_skills_replace', { frontmatter, body: '' })).toEqual([]);
    expect(issues('brains_skills_replace', { frontmatter, body: '', createOnly: true })).toEqual(
      [],
    );
    expect(
      issues('brains_skills_replace', { frontmatter: { ...frontmatter, license: null }, body: '' }),
    ).not.toEqual([]);
    expect(issues('brains_skills_replace', { frontmatter })).toMatchObject([{ path: ['body'] }]);
    expect(issues('brains_skills_replace', { body: 'Write' })).toMatchObject([
      { path: ['frontmatter'] },
    ]);
    expect(issues('brains_skills_replace', { frontmatter, body: '', listChanges })).not.toEqual([]);
  });

  it.each([
    { frontmatter },
    { frontmatter: { license: 'MIT' } },
    { body: '' },
    { listChanges },
    { frontmatter, body: 'Write', listChanges },
  ])('accepts a partial skill edit %j', (change) => {
    expect(issues('brains_skills_update', change)).toEqual([]);
  });

  it.each([
    {},
    { summary: 'No changes' },
    { frontmatter: {} },
    { frontmatter: { license: null } },
    { frontmatter: { metadata: { author: null } } },
    { body: '', createOnly: true },
    { listChanges: {} },
    { frontmatter: { tags: ['a'] }, listChanges },
    { body: '\u0000' },
  ])('refuses an empty, conflicting or invalid skill edit %j', (change) => {
    expect(issues('brains_skills_update', change)).not.toEqual([]);
  });

  it('refuses a list change to the text properties', () => {
    expect(
      issues('brains_skills_update', { listChanges: { description: { add: ['a'] } } }),
    ).toEqual([
      {
        path: ['listChanges', 'description'],
        message: 'description is text, not a list; set it with frontmatter',
      },
    ]);
  });

  it('takes no host on any skills operation', () => {
    for (const { route, input } of listPublicApiProcedures(publicApiContract)) {
      if (!route.operationId.startsWith('brains_skills_')) continue;
      const shape = input instanceof z.ZodObject ? Object.keys(input.shape) : [];
      expect(shape, route.operationId).not.toContain('host');
    }
  });
});
