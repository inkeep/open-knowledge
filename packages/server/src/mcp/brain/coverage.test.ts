import {
  isPublishedProcedure,
  listPublicApiProcedures,
  PUBLIC_API_HOST_COVERAGE,
  type PublicApiHostCoverage,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { TOOL_OPERATIONS, UNEXPOSED_OPERATIONS } from './catalog.ts';
import { type ToolOperation, toolAnnotations } from './definitions/derive.ts';
import { brainToolDefinitions, cloudMcpToolDefinitions } from './definitions.ts';
import { generatedToolProcedures } from './generated/binding/brain-host.ts';
import { cloudMcpApiTools, federatedApiTools } from './generated/definitions.ts';
import { cloudMcpServed, requiredGeneratedTool } from './generated/tools/assemble.ts';
import { apiOperationsOf, generatedToolOf } from './generated/tools/operations.ts';
import { TOOL_TABLE, type ToolRow } from './generated/tools/registry.ts';

const procedures = listPublicApiProcedures(publicApiContract);

const covered = new Set<string>(Object.values(TOOL_OPERATIONS).flat());

const servedOperations = TOOL_TABLE.flatMap(({ name }) =>
  apiOperationsOf(name).map((served) => ({ tool: name, served })),
);

const servedByGeneratedTools = new Set(
  servedOperations.map(({ served }) => served.route.operationId),
);

const PINNED_HINTS: Record<string, readonly string[]> = {
  skills: ['openWorldHint'],
};

const modules = brainToolDefinitions().flatMap(({ name, config, operations }) =>
  operations === undefined ? [] : [{ name, config, operations }],
);

function backed(operations: readonly ToolOperation[]) {
  return operations.flatMap((entry) => (entry.operation === undefined ? [] : [entry.operation]));
}

test('every /v1 operation is an MCP tool, an operation of one, or says why it is not', () => {
  const unexposed = procedures
    .filter(
      (entry) =>
        !servedByGeneratedTools.has(entry.route.operationId) &&
        !covered.has(entry.route.operationId),
    )
    .map((entry) => entry.route.operationId);
  expect(unexposed.sort()).toEqual(Object.keys(UNEXPOSED_OPERATIONS).sort());
});

test('an operation left out of the API reference is kept out of MCP tools and commands as app-only', () => {
  const unlisted = procedures.filter(({ procedure }) => !isPublishedProcedure(procedure));
  expect(unlisted).not.toHaveLength(0);
  for (const { route } of unlisted)
    expect(UNEXPOSED_OPERATIONS[route.operationId]?.exposure, route.operationId).toBe('app-only');
});

test('the contract host coverage and the catalog host class agree', () => {
  const coverages = Object.keys(PUBLIC_API_HOST_COVERAGE) as PublicApiHostCoverage[];
  const contractHosts = (description: string | undefined) =>
    coverages.find((hosts) => description?.endsWith(PUBLIC_API_HOST_COVERAGE[hosts]) ?? false);
  const declared = new Map(
    procedures.flatMap((entry) => {
      const hosts = contractHosts(entry.route.description);
      return hosts === undefined || generatedToolOf(entry.route.operationId) !== undefined
        ? []
        : [[entry.route.operationId, hosts] as const];
    }),
  );
  expect([...declared.keys()].sort()).toEqual([
    'brains_links_backlinkCounts_get',
    'brains_links_graph_get',
    'brains_server_get',
    'brains_server_status_get',
    'brains_space_assets_get',
    'brains_space_assets_list',
    'brains_space_documents_get',
    'brains_space_documents_list',
    'brains_tags_documents_list',
    'brains_tags_list',
  ]);
  const catalogued = new Map(
    Object.entries(UNEXPOSED_OPERATIONS).map(([id, entry]) => [id, entry.hosts]),
  );
  const served = (tool: boolean) =>
    Object.fromEntries([...declared].filter(([id]) => covered.has(id) === tool));
  expect(Object.fromEntries(catalogued)).toEqual(served(false));
  expect(served(true)).toEqual({});
});

test('every /v1 operation behind a published tool is beta or stable', () => {
  const behind = new Set(
    modules.flatMap(({ operations }) => backed(operations).map(({ route }) => route.operationId)),
  );
  const served = generatedToolProcedures();
  const unguarded = listPublicApiProcedures(publicApiContract)
    .filter(
      (entry) =>
        servedByGeneratedTools.has(entry.route.operationId) ||
        behind.has(entry.route.operationId) ||
        served.has(entry.path.join('.')),
    )
    .filter((entry) => !['beta', 'stable'].includes(entry.meta.stability))
    .map((entry) => entry.path.join('.'));
  expect(unguarded).toEqual([]);
});

test('tool modules and the prefix table agree', () => {
  const generated = new Set(federatedApiTools.map((tool) => tool.name));
  for (const entry of procedures) {
    const tool = generatedToolOf(entry.route.operationId);
    if (tool === undefined) continue;
    const module = modules.find(({ name }) => name === tool);
    if (module === undefined) {
      expect(generated, tool).toContain(tool);
      expect(
        apiOperationsOf(tool).map(({ path }) => path.join('.')),
        entry.route.operationId,
      ).toContain(entry.path.join('.'));
    } else expect(backed(module.operations), tool).toContainEqual(entry);
  }
  const rows: readonly ToolRow[] = TOOL_TABLE;
  const borrowed = (tool: string): readonly string[] =>
    rows.find((row) => row.name === tool)?.alsoServes ?? [];
  for (const { name, operations } of modules)
    for (const operation of backed(operations))
      if (!borrowed(name).includes(operation.route.operationId))
        expect(generatedToolOf(operation.route.operationId) ?? name, name).toBe(name);
});

test('each operation reaches one tool, and each module names every op its tool takes', () => {
  const owners = new Map<string, string>();
  for (const { name, config, operations } of modules) {
    for (const id of new Set(backed(operations).map(({ route }) => route.operationId))) {
      expect(owners.get(id), id).toBeUndefined();
      owners.set(id, name);
    }
    const declared = config.inputSchema.shape.op;
    const op = (declared instanceof z.ZodOptional ? declared.unwrap() : declared) as
      | z.ZodDiscriminatedUnion
      | undefined;
    const kinds = (op?.options ?? []).map(
      (branch) => (branch as z.ZodObject).shape.kind as z.ZodLiteral,
    );
    if (op === undefined) {
      expect(
        operations.map((entry) => entry.op ?? null),
        name,
      ).toEqual(operations.map(() => null));
      const flags = operations.map((entry) => entry.when);
      expect(
        flags.filter((flag) => flag === undefined),
        name,
      ).toHaveLength(1);
      for (const flag of flags)
        if (flag !== undefined) expect(Object.keys(config.inputSchema.shape), name).toContain(flag);
    } else
      expect([...new Set(operations.map((entry) => entry.op))], name).toEqual(
        kinds.map((kind) => kind.value),
      );
  }
});

test('grouped tool hints follow the aggregation rule unless pinned', () => {
  for (const { name, config, operations } of modules) {
    const derived = toolAnnotations(config.annotations.title, operations);
    const differing = Object.keys(derived).filter(
      (hint) =>
        derived[hint as keyof typeof derived] !==
        config.annotations[hint as keyof typeof config.annotations],
    );
    expect(differing, name).toEqual(PINNED_HINTS[name] ?? []);
  }
});

test('an operation whose outcome the files cover is app-only, and editor bookkeeping is not files-covered', () => {
  const covered = Object.entries(UNEXPOSED_OPERATIONS).filter(
    ([, entry]) => entry.outcomeCoveredBy === 'files',
  );
  expect(covered.length).toBeGreaterThan(0);
  expect(covered.filter(([, entry]) => entry.exposure !== 'app-only')).toEqual([]);
  expect(brainToolDefinitions().some((tool) => tool.name === 'exec')).toBe(true);
  for (const id of ['brains_folders_revisions_get'])
    expect(UNEXPOSED_OPERATIONS[id], id).toEqual({
      exposure: 'app-only',
      reason: 'editor-only: editor bookkeeping, not file content',
    });
});

test('the hosted MCP serves no operation that reaches an outside service, and the CLI and desktop MCP serve each one', () => {
  const marked = procedures
    .filter((entry) => entry.meta.reachesOutside !== undefined)
    .map((entry) => entry.route.operationId)
    .sort();
  expect(marked).toEqual([
    'brains_skills_import',
    'brains_skills_reimport',
    'brains_skills_upstream_get',
    'skillRegistry_discover',
    'skillRegistry_get',
    'skillRegistry_list',
    'skillRegistry_search',
  ]);
  const idsOf = (tools: readonly { readonly operations?: readonly ToolOperation[] }[]) =>
    new Set(
      tools.flatMap(({ operations = [] }) =>
        backed(operations).map(({ route }) => route.operationId),
      ),
    );
  const hosted = new Set([
    ...idsOf(cloudMcpToolDefinitions()),
    ...cloudMcpApiTools().flatMap(({ ops }) => ops.map(({ route }) => route.operationId)),
  ]);
  const local = new Set([
    ...idsOf(brainToolDefinitions()),
    ...federatedApiTools.flatMap(({ ops }) => ops.map(({ route }) => route.operationId)),
  ]);
  expect(marked.filter((id) => hosted.has(id))).toEqual([]);
  expect(marked.filter((id) => !local.has(id))).toEqual([]);
  const servedOnCloud = cloudMcpServed(procedures.map((entry) => entry.path.join('.')));
  expect(
    procedures
      .filter((entry) => servedOnCloud.has(entry.path.join('.')))
      .filter((entry) => entry.meta.reachesOutside !== undefined),
  ).toEqual([]);
});

test('hints follow every op a tool takes', () => {
  expect(requiredGeneratedTool('skills').config.annotations).toMatchObject({
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
});

function containsBinary(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.some(containsBinary);
  if (typeof schema !== 'object' || schema === null) return false;
  const record = schema as Record<string, unknown>;
  if (record.format === 'binary' || record.contentEncoding === 'binary') return true;
  return Object.values(record).some(containsBinary);
}

test('keeps MCP-exposed procedures representable, unique and free of binary input', () => {
  expect(
    servedOperations.map(({ tool, served }) => `${tool}.${served.route.operationId}`).sort(),
  ).toEqual([
    'account.me_get',
    'account.me_settings_get',
    'account.me_settings_themes_create',
    'account.me_settings_themes_delete',
    'account.me_settings_themes_get',
    'account.me_settings_themes_list',
    'account.me_settings_themes_update',
    'account.me_settings_update',
    'account.me_update',
    'brains.brains_create',
    'brains.brains_delete',
    'brains.brains_get',
    'brains.brains_leave',
    'brains.brains_list',
    'brains.brains_space_get',
    'brains.brains_transfer',
    'brains.brains_transfers_preview',
    'brains.brains_update',
    'brains.workspaces_brainAliases_preview',
    'bug_report.me_bugReports_create',
    'comments.brains_comments_create',
    'comments.brains_comments_delete',
    'comments.brains_comments_get',
    'comments.brains_comments_list',
    'comments.brains_comments_messages_create',
    'comments.brains_comments_messages_delete',
    'comments.brains_comments_messages_update',
    'comments.brains_comments_update',
    'invitations.brains_invitations_list',
    'invitations.invitations_accept',
    'invitations.invitations_decline',
    'invitations.invitations_get',
    'invitations.invitations_resend',
    'invitations.invitations_revoke',
    'invitations.invitations_update',
    'invitations.me_invitations_accept',
    'invitations.me_invitations_decline',
    'invitations.me_invitations_get',
    'invitations.me_invitations_list',
    'invitations.workspaces_invitations_create',
    'invitations.workspaces_invitations_delete',
    'invitations.workspaces_invitations_list',
    'links.brains_links_backlinks_list',
    'links.brains_links_dead_list',
    'links.brains_links_forward_list',
    'links.brains_links_hubs_list',
    'links.brains_links_orphans_list',
    'members.brains_members_add',
    'members.brains_members_get',
    'members.brains_members_list',
    'members.brains_members_remove',
    'members.brains_members_update',
    'members.workspaces_members_get',
    'members.workspaces_members_list',
    'properties.brains_documents_content_frontmatter_patch',
    'publish.brains_documents_lookup',
    'publish.brains_site_get',
    'publish.brains_site_pages_get',
    'publish.brains_site_pages_list',
    'publish.brains_site_pages_publish',
    'publish.brains_site_pages_unpublish',
    'publish.brains_site_snapshots_get',
    'read_asset.brains_assets_lookup',
    'search.brains_search',
    'settings.brains_settings_get',
    'settings.brains_settings_update',
    'share.brains_documents_access_add',
    'share.brains_documents_access_get',
    'share.brains_documents_access_list',
    'share.brains_documents_access_remove',
    'share.brains_documents_access_update',
    'share.brains_documents_lookup',
    'shared_with_me.brains_documents_content_findReplace',
    'shared_with_me.brains_documents_content_get',
    'shared_with_me.brains_documents_content_lookup',
    'shared_with_me.brains_documents_content_write',
    'shared_with_me.brains_documents_get',
    'shared_with_me.brains_documents_headings_list',
    'shared_with_me.brains_documents_lookup',
    'shared_with_me.brains_documents_undo',
    'shared_with_me.me_sharedDocuments_list',
    'skill_registry.skillRegistry_discover',
    'skill_registry.skillRegistry_get',
    'skill_registry.skillRegistry_list',
    'skill_registry.skillRegistry_search',
    'skills.brains_skills_import',
    'skills.brains_skills_list',
    'skills.brains_skills_patch',
    'skills.brains_skills_reimport',
    'skills.brains_skills_revert',
    'skills.brains_skills_update',
    'skills.brains_skills_upstream_get',
    'trash.brains_trash_delete',
    'trash.brains_trash_empty',
    'trash.brains_trash_get',
    'trash.brains_trash_list',
    'trash.brains_trash_restore',
    'upload.brains_uploads_complete',
    'upload.brains_uploads_create',
    'upload.brains_uploads_delete',
    'upload.brains_uploads_get',
    'upload.brains_uploads_list',
    'upload.brains_uploads_refresh',
    'versions.brains_assets_versions_get',
    'versions.brains_assets_versions_list',
    'versions.brains_assets_versions_restore',
    'versions.brains_documents_lookup',
    'versions.brains_documents_versions_get',
    'versions.brains_documents_versions_list',
    'versions.brains_documents_versions_restore',
    'workspaces.me_joinableWorkspaces_list',
    'workspaces.plans_get',
    'workspaces.plans_list',
    'workspaces.trialOffers_get',
    'workspaces.trialOffers_list',
    'workspaces.workspaces_get',
    'workspaces.workspaces_join',
    'workspaces.workspaces_leave',
    'workspaces.workspaces_list',
    'workspaces.workspaces_update',
  ]);
  for (const { served } of servedOperations) {
    const entry = served.operation;
    const shape = entry.input?.shape ?? {};
    const toolInput =
      entry.route.inputStructure === 'detailed'
        ? z.object(
            Object.fromEntries(
              ['params', 'query', 'body'].flatMap((part) => {
                const field = shape[part];
                const inner = field instanceof z.ZodOptional ? field.unwrap() : field;
                return inner instanceof z.ZodObject ? [[part, field]] : [];
              }),
            ),
          )
        : entry.input;
    const input = z.toJSONSchema(toolInput ?? z.object({}), {
      io: 'input',
      unrepresentable: 'throw',
    });
    expect(containsBinary(input), entry.route.operationId).toBe(false);
    if (entry.output) z.toJSONSchema(entry.output, { io: 'output', unrepresentable: 'throw' });
    expect(entry.meta.description.length).toBeLessThanOrEqual(400);
    expect(
      served.branch.description?.length,
      `${served.op} published description of ${entry.route.operationId}`,
    ).toBeLessThanOrEqual(400);
    for (const omitted of entry.meta.mcp?.omit ?? [])
      expect(entry.input?.shape, `${entry.route.operationId} omits ${omitted}`).toHaveProperty(
        omitted,
      );
  }
});
