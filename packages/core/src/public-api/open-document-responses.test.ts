import { expect, it } from 'vitest';
import { documentCapabilities } from './capabilities.ts';
import { createPublicApiClient, type PublicApiClient } from './client.ts';

const BRAIN_ID = 'brn_01m7p56r9wf3jtg6dpvx1etd70';
const DOCUMENT_ID = 'doc_01m7p56r9wf3jtg6dpvx1etd73';

function answering(body: unknown): PublicApiClient {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.test',
    fetch: async () => Response.json(body),
  });
}

it('a fully validating client keeps file access values this version does not know, including a direct grant role', async () => {
  const api = answering({
    documentId: DOCUMENT_ID,
    generalAccess: 'anyone_with_link',
    brain: { audience: 'company', inheritedCount: 1 },
    items: [
      {
        kind: 'guest',
        user: { userId: 'user_kai', name: 'Kai', image: null, email: 'kai@example.com' },
        role: 'commenter',
        direct: { role: 'commenter', grantVersion: 'direct' },
        inheritedFrom: 'group',
      },
    ],
    generalAccessVersion: 'general',
    nextCursor: null,
  });

  const page = await api.brains.documents.access.list({
    brainId: BRAIN_ID,
    documentId: DOCUMENT_ID,
  });

  expect({
    generalAccess: page.generalAccess,
    audience: page.brain.audience,
    item: page.items[0],
  }).toEqual({
    generalAccess: 'anyone_with_link',
    audience: 'company',
    item: {
      kind: 'guest',
      user: { userId: 'user_kai', name: 'Kai', image: null, email: 'kai@example.com' },
      role: 'commenter',
      direct: { role: 'commenter', grantVersion: 'direct' },
      inheritedFrom: 'group',
    },
  });
});

it('a fully validating client keeps move reasons this version does not know', async () => {
  const document = {
    kind: 'document',
    id: DOCUMENT_ID,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0brn1',
    path: 'archive/flow.md',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    title: 'flow',
    documentType: 'markdown',
    size: 0,
    version: 'e1.1',
    executable: false,
  };
  const api = answering({
    document,
    links: {
      rewritten: [],
      skipped: [{ document: { ...document, path: 'notes/plan.md' }, reason: 'locked_by_review' }],
      incomplete: { reason: 'quota_exceeded' },
    },
  });

  const moved = await api.brains.documents.move({
    params: { brainId: BRAIN_ID, documentId: DOCUMENT_ID },
    body: { path: 'archive/flow.md' },
  });

  expect([moved.links.skipped[0]?.reason, moved.links.incomplete?.reason]).toEqual([
    'locked_by_review',
    'quota_exceeded',
  ]);
});

it('a fully validating client keeps a document share role this version does not know', async () => {
  const api = answering({
    items: [
      {
        document: {
          kind: 'document',
          id: DOCUMENT_ID,
          brainId: BRAIN_ID,
          path: 'notes/flow.md',
          title: 'Flow',
          documentType: 'markdown',
          size: 80,
          version: '1.2',
          executable: false,
          createdAt: '2026-11-01T00:00:00.000Z',
          updatedAt: '2026-11-02T00:00:00.000Z',
          capabilities: documentCapabilities({
            kind: 'brain_role',
            role: 'editor',
            workspaceReadOnly: false,
          }).capabilities,
        },
        person: {
          kind: 'guest',
          user: { userId: 'user_kai', name: 'Kai', image: null, email: 'kai@example.com' },
        },
        role: 'commenter',
        grantVersion: 'direct',
        sharedBy: null,
        sharedAt: '2026-12-01T00:00:00.000Z',
        createdAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    nextCursor: null,
  });

  const page = await api.brains.documentShares.list({ brainId: BRAIN_ID });

  expect([page.items[0]?.person.kind, page.items[0]?.role]).toEqual(['guest', 'commenter']);
});
