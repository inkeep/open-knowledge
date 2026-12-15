import { describe, expect, it } from 'vitest';
import { createPublicApiClient, type PublicApiClient } from './client.ts';
import { publicApiContract } from './contract.ts';
import { PUBLIC_API_OPERATION_EXAMPLES } from './openapi-examples.ts';

const BRAIN_ID = 'brn_01m7p56r9wf3jtg6dpvx1etd70';
const DOCUMENT_ID = 'doc_01m7p56r9wf3jtg6dpvx1etd73';
const PAGE_ID = '5d0c2f53-9a54-4d5e-8f0e-6b7a2c1d9e88';
const SNAPSHOT_ID = 'build+opaque';

type Answer = Record<string, unknown>;

function answering(body: unknown): PublicApiClient {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.test',
    fetch: async () => Response.json(body),
  });
}

const workspacePage = PUBLIC_API_OPERATION_EXAMPLES.find(
  (example) => example.procedure === publicApiContract.workspaces.list,
)?.output as { items: Answer[]; nextCursor: null };
const workspace = workspacePage.items[0] ?? expect.unreachable('the example lists a workspace');
const workspaceId = String(workspace.id);

const asItem = (row: Answer) => ({ items: [row], nextCursor: null });
const asRecord = (record: Answer) => record;

const records: readonly {
  readonly name: string;
  readonly named: string;
  readonly read: (api: PublicApiClient) => Promise<unknown>;
  readonly answer: (record: Answer) => unknown;
  readonly record: Answer & { readonly id: string };
}[] = [
  {
    name: 'a workspace list row',
    named: 'workspaceId',
    read: (api) => api.workspaces.list({}).then((page) => page.items[0]),
    answer: asItem,
    record: { ...workspace, id: workspaceId },
  },
  {
    name: 'a workspace',
    named: 'workspaceId',
    read: (api) => api.workspaces.get({ workspaceId }),
    answer: asRecord,
    record: { ...workspace, id: workspaceId },
  },
  {
    name: 'a joinable workspace',
    named: 'workspaceId',
    read: (api) => api.me.joinableWorkspaces.list({}).then((page) => page.items[0]),
    answer: asItem,
    record: {
      id: workspaceId,
      name: 'Acme',
      alias: 'acme',
      domain: 'acme.com',
    },
  },
  {
    name: 'a session',
    named: 'sessionId',
    read: (api) => api.me.sessions.get({ sessionId: 'session-1' }),
    answer: asRecord,
    record: {
      kind: 'browser',
      id: 'session-1',
      current: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      lastActiveAt: '2026-12-02T00:00:00.000Z',
      expiresAt: '2026-12-31T00:00:00.000Z',
      userAgent: null,
    },
  },
  {
    name: 'a file shared with you',
    named: 'documentId',
    read: (api) => api.me.sharedDocuments.list({}).then((page) => page.items[0]),
    answer: asItem,
    record: {
      id: DOCUMENT_ID,
      brainId: BRAIN_ID,
      title: 'shared',
      grantVersion: 'shared-grant',
      sharedBy: null,
      sharedAt: '2026-12-01T00:00:00.000Z',
      createdAt: '2026-12-01T00:00:00.000Z',
      workspace: { workspaceId, alias: 'acme', name: 'Acme' },
      url: 'https://example.com/acme/notes/~/shared',
    },
  },
  {
    name: 'a site',
    named: 'siteId',
    read: (api) => api.brains.site.get({ brainId: BRAIN_ID }),
    answer: asRecord,
    record: {
      id: 'site-handbook',
      brainId: BRAIN_ID,
      canonicalHost: 'handbook.openknowledge.page',
      url: 'https://handbook.openknowledge.page',
      status: 'active',
      createdAt: '2026-11-30T00:00:00.000Z',
    },
  },
  {
    name: 'a site page',
    named: 'pageId',
    read: (api) => api.brains.site.pages.get({ brainId: BRAIN_ID, pageId: PAGE_ID }),
    answer: asRecord,
    record: {
      id: PAGE_ID,
      documentId: DOCUMENT_ID,
      documentPath: 'guides/onboarding.md',
      url: `https://handbook.openknowledge.page/${PAGE_ID}`,
      title: 'Onboarding',
      status: 'published',
      liveSnapshotId: SNAPSHOT_ID,
      liveSourceHash: null,
      lastSnapshotId: SNAPSHOT_ID,
      publishedAt: '2026-12-01T00:00:00.000Z',
      publishedBy: null,
      unpublishedAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  },
  {
    name: 'a site snapshot',
    named: 'snapshotId',
    read: (api) => api.brains.site.snapshots.get({ brainId: BRAIN_ID, snapshotId: SNAPSHOT_ID }),
    answer: asRecord,
    record: {
      id: SNAPSHOT_ID,
      siteId: 'site-handbook',
      pageId: PAGE_ID,
      status: 'ready',
      url: `https://handbook.openknowledge.page/${PAGE_ID}`,
      errorCode: null,
      startedAt: '2026-12-01T00:00:00.000Z',
      endedAt: '2026-12-01T00:01:00.000Z',
    },
  },
];

describe('an account record named by `id` alone', () => {
  it.each(records)(
    'reads $name by `id` and leaves out `$named`',
    async ({ read, answer, record, named }) => {
      const answered = await read(answering(answer({ ...record, [named]: record.id })));
      expect(answered).toEqual(record);
      expect(answered).not.toHaveProperty(named);
    },
  );

  it.each(records)(
    'refuses $name that names itself by `$named` without `id`',
    async ({ read, answer, record, named }) => {
      const { id, ...unnamed } = record;
      await expect(read(answering(answer({ ...unnamed, [named]: id })))).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Output validation failed',
      });
    },
  );
});
