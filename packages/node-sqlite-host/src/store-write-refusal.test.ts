import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  BrainActionDeniedError,
  type BrainLimitStatuses,
  type BrainRole,
  brainRoleCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import type {
  RequestPrincipalBindings,
  ResolvedPrincipalResolution,
} from '@inkeep/openknowledge-server';
import { type BrainRuntime, createBrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import { publicBrainHandle } from '@inkeep/openknowledge-server/public-brain-actions';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyLocalBrainMigrations,
  createBrainStorageProviders,
  type NodeBrainDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, expect, test } from 'vitest';
import { localTokenResolver } from './token-resolver.ts';

const BRAIN_ID = '52345678-1234-4234-8234-123456789012';
const TOKEN = 'write-refusal-secret';
const ATTRIBUTION = { actor: 'test-seed', session: 'seed', summary: undefined };

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startRuntime(): Promise<BrainRuntime> {
  const directory = await mkdtemp(join(tmpdir(), 'ok-store-write-refusal-'));
  const dbFile = join(directory, 'project.sqlite');
  let db: NodeBrainDb | undefined;
  cleanups.push(async () => {
    db?.close();
    await rm(directory, { recursive: true, force: true });
  });
  db = openNodeSqliteDb(dbFile);
  await applyLocalBrainMigrations(db);
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId: BRAIN_ID,
    holderId: BRAIN_ID,
  });
  const runtime = await createBrainRuntime({
    websiteTransport: { fetch: globalThis.fetch },

    projectId: BRAIN_ID,
    acceptLocalAlias: true,
    storage,
    serverInstanceId: BRAIN_ID,
    maxResidentDocuments: 64,
    principalResolver: localTokenResolver(TOKEN, 'template-person'),
  });
  cleanups.push(() => runtime.destroy());
  return runtime;
}

function call(
  runtime: BrainRuntime,
  path: string,
  init: { method?: string; json?: unknown; headers?: Record<string, string> } = {},
  actions?: Parameters<BrainRuntime['httpApi']>[2],
  principal?: ResolvedPrincipalResolution,
): Promise<Response> {
  return Promise.resolve(
    runtime.httpApi(
      new Request(`http://project.test/v1/brains/local/${path}`, {
        method: init.method ?? 'GET',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
          'openknowledge-connection-type': 'cli',
          ...init.headers,
        },
        ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
      }),
      principal,
      actions,
    ),
  );
}

async function signedInPrincipal(): Promise<ResolvedPrincipalResolution> {
  const principal = await localTokenResolver(TOKEN, 'template-person').resolve({
    transport: 'http',
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  if (principal.outcome !== 'resolved') throw new Error('the token did not resolve');
  return principal;
}

async function seed(runtime: BrainRuntime, path: DocumentPath, content: string): Promise<void> {
  const created = await runtime.application.createDocumentWithContent?.(path, ATTRIBUTION, content);
  expect(created?.ok).toBe(true);
}

function accessDecision(
  role: BrainRole,
  limits: BrainLimitStatuses = { documentStorage: 'within', assetStorage: 'within' },
) {
  return async () => ({
    decision: {
      allowed: true as const,
      scope: 'project' as const,
      role,
      authorizationRevision: '1',
      capabilities: { ...brainRoleCapabilities(role), canView: true as const },
    },
    workspaceReadOnly: false,
    limits,
    assertCurrent() {},
  });
}

async function read(runtime: BrainRuntime, name: DocumentPath): Promise<string | null> {
  const result = await runtime.application.documentReadService.readDoc(name);
  return result.ok ? result.content : null;
}

test('a Viewer denied by the brain answers the permission refusal on every /v1 write, not a server error', async () => {
  const runtime = await startRuntime();
  await seed(runtime, storedDocumentPath('alpha.md'), '# Alpha\n');
  const metadata = await call(runtime, 'documents/lookup?path=alpha.md');
  expect(metadata.status, await metadata.clone().text()).toBe(200);
  const { id: alphaId } = (await metadata.json()) as { id: string };
  const viewer: Pick<RequestPrincipalBindings, 'actionAccess'> = {
    actionAccess: {
      require: async (permission) => {
        if (permission !== 'can_edit') return { assertCurrent() {} };
        throw new BrainActionDeniedError('permission', { permission });
      },
    },
  };
  const viewerDecision = { ...viewer, getAuthorization: accessDecision('viewer') };
  const principal = await signedInPrincipal();
  const refusal = (reasons: readonly string[]) => ({
    defined: true,
    code: 'INSUFFICIENT_ROLE',
    message: 'This action needs edit access. Ask a brain Owner or Editor to grant it.',
    data: { permission: 'can_edit', reasons },
  });
  for (const [method, path, json, expected] of [
    ['POST', `documents/${alphaId}/versions/x.1/restore`, {}, refusal(['insufficient_role'])],
    ['POST', 'documents', { path: 'beta.md', content: '' }, refusal(['insufficient_role'])],
    [
      'POST',
      `documents/${alphaId}/content/write`,
      { content: 'x', mode: 'append' },
      refusal(['insufficient_role']),
    ],
    ['POST', 'folders', { path: 'folder' }, refusal(['insufficient_role'])],
  ] as const) {
    const response = await call(runtime, path, { method, json }, viewerDecision, principal);
    expect(response.status, `${path}: ${await response.clone().text()}`).toBe(403);
    expect(await response.json()).toEqual(expected);
  }
  expect(await read(runtime, storedDocumentPath('alpha.md'))).toBe('# Alpha\n');
  expect(await read(runtime, storedDocumentPath('beta.md'))).toBeNull();
});

const editor: Pick<RequestPrincipalBindings, 'actionAccess'> = {
  actionAccess: { require: async () => ({ assertCurrent() {} }) },
};

test('the brain action guard refuses a Viewer creating a document before the route judges its name, and leaves the storage limit of a create to the write', async () => {
  const runtime = await startRuntime();
  const principal = await signedInPrincipal();
  const reservedName = { path: '.openknowledge/notes.md', content: '' };
  const withinLimits = await call(
    runtime,
    'documents',
    { method: 'POST', json: reservedName },
    { ...editor, getAuthorization: accessDecision('editor') },
    principal,
  );
  expect(withinLimits.status, await withinLimits.clone().text()).toBe(400);
  const overPageLimit = await call(
    runtime,
    'documents',
    { method: 'POST', json: { path: 'notes.md', content: '' } },
    {
      ...editor,
      getAuthorization: accessDecision('editor', {
        documentStorage: 'over',
        assetStorage: 'within',
      }),
    },
    principal,
  );
  expect(overPageLimit.status, await overPageLimit.clone().text()).toBe(201);
  const overBoth = await call(
    runtime,
    'documents',
    { method: 'POST', json: reservedName },
    {
      ...editor,
      getAuthorization: accessDecision('viewer', { documentStorage: 'over', assetStorage: 'over' }),
    },
    principal,
  );
  expect(overBoth.status, await overBoth.clone().text()).toBe(403);
  expect(await overBoth.json()).toMatchObject({
    code: 'INSUFFICIENT_ROLE',
    data: { reasons: ['insufficient_role'] },
  });
});

test('a superseded access read on a guarded write answers as the write refusal, not as the principal read', async () => {
  const runtime = await startRuntime();
  await seed(runtime, storedDocumentPath('alpha.md'), '# Alpha\n');
  const metadata = await call(runtime, 'documents/lookup?path=alpha.md');
  expect(metadata.status, await metadata.clone().text()).toBe(200);
  const { id: alphaId } = (await metadata.json()) as { id: string };
  const response = await call(
    runtime,
    `documents/${alphaId}/content/write`,
    { method: 'POST', json: { content: 'x', mode: 'append' } },
    {
      ...editor,
      getAuthorization: () =>
        publicBrainHandle(
          async () => {
            throw new BrainActionDeniedError('superseded', { permission: 'can_view' });
          },
          { principalRead: true },
        ),
    },
    await signedInPrincipal(),
  );
  expect(response.status, await response.clone().text()).toBe(403);
  expect(await response.json()).toMatchObject({
    code: 'BRAIN_ACTION_SUPERSEDED',
    data: { permission: 'can_edit' },
  });
  expect(await read(runtime, storedDocumentPath('alpha.md'))).toBe('# Alpha\n');
});
