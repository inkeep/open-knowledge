import type {
  FolderSyncReply,
  FolderSyncReport,
  FolderSyncRequest,
} from '@inkeep/openknowledge-core/server';
import { afterEach, expect, test } from 'vitest';
import { connectFetchMcpClient } from '../../../client.test-helper.ts';
import { createFederatedMcpFetch } from '../../federated/http.ts';
import type { FederatedBrains, FederatedServeOptions } from '../../federated/types.ts';
import { cloudMcpTool } from '../tools/assemble.ts';

const connections: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

const FOLDER = '/Users/ana/Documents/Handbook';

const SYNCED: FolderSyncReport = {
  result: 'synced',
  created: true,
  brain: {
    id: 'brn_1',
    name: 'Handbook',
    alias: 'handbook',
    qualifiedName: 'acme/handbook',
    url: 'https://cloud.example/acme/handbook/',
  },
  folder: FOLDER,
  phase: 'up-to-date',
  pending: 0,
  next: 'Synced.',
};

function host(answer: (request: FolderSyncRequest) => FolderSyncReply) {
  const asked: FolderSyncRequest[] = [];
  const projects: FederatedBrains = {
    list: async () => [],
    call: async () => {
      throw new Error('Brain tools are not called here');
    },
    resolve: async (selector) =>
      selector === 'acme/handbook'
        ? {
            ok: true,
            project: {
              id: 'cloud:acme/handbook',
              projectId: 'brn_1',
              scope: 'acme',
              name: 'handbook',
            },
          }
        : { ok: true, project: { id: 'local-notes', scope: 'local', name: 'notes' } },
    folderSync: async (request) => {
      asked.push(request);
      return answer(request);
    },
  };
  return { projects, asked };
}

async function connect(projects: FederatedBrains, options: FederatedServeOptions = {}) {
  const serve = createFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient('https://brains.invalid/mcp', async (url, init) => {
    const request = new Request(String(url), init as RequestInit);
    return serve(request, await request.clone().json(), projects, options);
  });
  connections.push({ close: () => client.close() });
  return {
    client,
    brains: async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'brains', arguments: args });
      return { isError: result.isError === true, answer: result.structuredContent };
    },
  };
}

test('create_from_folder asks the background process with consent only when it is true, and answers its report', async () => {
  const local = host(() => ({ kind: 'report', report: SYNCED }));
  const { brains } = await connect(local.projects);

  expect(
    await brains({ op: { kind: 'create_from_folder', folder: FOLDER, uploadConsent: true } }),
  ).toEqual({ isError: false, answer: SYNCED });
  await brains({ op: { kind: 'create_from_folder', folder: FOLDER } });
  expect(local.asked).toEqual([
    { kind: 'create_from_folder', folder: FOLDER, uploadConsent: true, waitMs: 50_000 },
    { kind: 'create_from_folder', folder: FOLDER, uploadConsent: false, waitMs: 50_000 },
  ]);
});

test('a refusal is a tool error that carries the folder size the user is asked about', async () => {
  const local = host(() => ({
    kind: 'refused',
    code: 'upload-consent-required',
    message: 'Ask the user first.',
    retryable: false,
    folder: FOLDER,
    files: 3,
    bytes: 1200,
  }));
  const { brains } = await connect(local.projects);
  expect(await brains({ op: { kind: 'create_from_folder', folder: FOLDER } })).toEqual({
    isError: true,
    answer: {
      error: {
        code: 'upload-consent-required',
        message: 'Ask the user first.',
        retryable: false,
        data: { folder: FOLDER, files: 3, bytes: 1200 },
      },
    },
  });
});

test('bind_folder and sync_folder name the Cloud brain as `brain`, and a brain on this computer is refused', async () => {
  const local = host(() => ({ kind: 'report', report: { ...SYNCED, created: false } }));
  const { brains } = await connect(local.projects);

  await brains({
    brain: 'acme/handbook',
    op: { kind: 'bind_folder', folder: FOLDER, waitSeconds: 5 },
  });
  await brains({ brain: 'acme/handbook', op: { kind: 'sync_folder' } });
  await brains({ op: { kind: 'sync_folder', folder: FOLDER } });
  expect(local.asked).toEqual([
    { kind: 'bind_folder', folder: FOLDER, brainId: 'brn_1', uploadConsent: false, waitMs: 5_000 },
    { kind: 'sync_folder', target: { brainId: 'brn_1' }, waitMs: 50_000 },
    { kind: 'sync_folder', target: { folder: FOLDER }, waitMs: 50_000 },
  ]);

  const localBrain = await brains({ brain: 'notes', op: { kind: 'bind_folder', folder: FOLDER } });
  expect(localBrain.answer).toMatchObject({ error: { code: 'cloud-brain-required' } });
  const neither = await brains({ op: { kind: 'sync_folder' } });
  expect(neither.answer).toMatchObject({ error: { code: 'invalid-arguments' } });
  const unnamed = await brains({ op: { kind: 'bind_folder', folder: FOLDER } });
  expect(unnamed.answer).toMatchObject({ error: { code: 'invalid-arguments' } });
  expect(local.asked).toHaveLength(3);
});

test('a connection that does not reach the background process runs nothing', async () => {
  const { folderSync: _absent, ...projects } = host(() => ({
    kind: 'report',
    report: SYNCED,
  })).projects;
  const { brains } = await connect(projects);
  const answer = await brains({ op: { kind: 'sync_folder', folder: FOLDER } });
  expect(answer.answer).toMatchObject({ error: { code: 'gateway-unavailable' } });
});

test('the hosted Cloud MCP does not list the folder ops and refuses a call to them', async () => {
  const { folderSync: _absent, ...cloud } = host(() => ({
    kind: 'report',
    report: SYNCED,
  })).projects;
  const { client, brains } = await connect(cloud, { cloudHosted: true });

  const listed = JSON.stringify(
    (await client.listTools()).tools.find(({ name }) => name === 'brains'),
  );
  for (const op of ['create_from_folder', 'bind_folder', 'sync_folder', 'uploadConsent'])
    expect(listed).not.toContain(op);
  expect(cloudMcpTool('brains').extras.map(({ op }) => op)).toEqual(['list', 'delete']);

  const refused = await brains({ op: { kind: 'sync_folder', folder: FOLDER } });
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused)).not.toContain('"result"');
});
