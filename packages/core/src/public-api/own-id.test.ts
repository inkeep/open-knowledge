import { describe, expect, it } from 'vitest';
import { createPublicApiClient, type PublicApiClient } from './client.ts';

const ADA = { userId: 'usr_01m7p56r9wf3jtg6dpvx1etd75', name: 'Ada', image: null, email: '' };

const BRAIN_ID = 'brn_01m7p56r9wf3jtg6dpvx1etd70';
const BATCH_ID = 'bat_01m7p56r9wf3jtg6dpvx1etd71';
const BINDING_ID = 'bnd_01m7p56r9wf3jtg6dpvx1etd72';
const DOCUMENT_ID = 'doc_01m7p56r9wf3jtg6dpvx1etd73';
const UPLOAD_ID = 'upl_01m7p56r9wf3jtg6dpvx1etd74';
const REQUEST_ID = '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b';
const THREAD_ID = 'thr_01m7p56r9wf3jtg6dpvx1etd76';
const MESSAGE_ID = 'cmt_01m7p56r9wf3jtg6dpvx1etd77';

function answering(body: unknown): PublicApiClient {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.test',
    fetch: async () => Response.json(body),
  });
}

function withoutId<T extends { readonly id: string }>(record: T): Omit<T, 'id'> {
  const { id: _id, ...rest } = record;
  return rest;
}

const upload = {
  id: UPLOAD_ID,
  brainId: BRAIN_ID,
  status: 'uploading',
  reason: null,
  path: 'chart.png',
  name: 'chart.png',
  size: 3,
  mode: 'single',
  partSize: 3,
  partCount: 1,
  partsReceived: [],
  maxConcurrentParts: 2,
  expiresAt: '2026-12-06T00:00:00.000Z',
  requestId: REQUEST_ID,
  createdBy: { userId: 'usr_1', name: 'Ada', image: null, email: 'ada@example.com' },
  createdAt: '2026-12-05T00:00:00.000Z',
  result: null,
};

const batch = {
  id: BATCH_ID,
  bindingId: BINDING_ID,
  incarnationId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  sequence: 1,
  manifestHash: `sha256:${'0'.repeat(64)}`,
  kind: 'staging' as const,
  status: 'staging',
  reviewId: 'review-1',
  operationCount: 2,
  pagesReceived: 0,
  operationsReceived: 0,
};

const answeredByIdAlone = [
  {
    name: 'an upload',
    named: 'uploadId',
    read: (api: PublicApiClient) =>
      api.brains.uploads.get({ brainId: BRAIN_ID, uploadId: UPLOAD_ID }),
    answer: (record: Record<string, unknown>) => record,
    record: upload,
  },
  {
    name: 'an upload list row',
    named: 'uploadId',
    read: (api: PublicApiClient) =>
      api.brains.uploads.list({ brainId: BRAIN_ID }).then((page) => page.items[0]),
    answer: (row: Record<string, unknown>) => ({ items: [row], nextCursor: null }),
    record: upload,
  },
] as const;

describe('a record named by its own `id`', () => {
  it('reads a comment thread and each of its messages from a server that predates `id`', async () => {
    const thread = {
      id: THREAD_ID,
      brainId: BRAIN_ID,
      documentId: DOCUMENT_ID,
      path: 'guides/workspace.md',
      passage: null,
      target: { kind: 'document' },
      visibility: 'shared',
      createdBy: ADA,
      actor: null,
      status: 'open',
      createdAt: '1970-01-01T00:00:00.001Z',
      updatedAt: '1970-01-01T00:00:00.001Z',
      messages: [
        {
          id: MESSAGE_ID,
          brainId: BRAIN_ID,
          documentId: DOCUMENT_ID,
          threadId: THREAD_ID,
          createdBy: ADA,
          actor: null,
          body: 'Should this paragraph name the workspace?',
          resolvedDocuments: [],
          resolvedMentions: [],
          createdAt: '1970-01-01T00:00:00.001Z',
          updatedAt: '1970-01-01T00:00:00.001Z',
        },
      ],
    };
    const older = {
      ...withoutId(thread),
      threadId: THREAD_ID,
      messages: thread.messages.map((message) => ({
        ...withoutId(message),
        messageId: message.id,
      })),
    };
    const page = (item: unknown) => ({ items: [item], nextCursor: null });

    expect(await answering(page(older)).brains.comments.list({ brainId: BRAIN_ID })).toEqual(
      page(thread),
    );
    expect(await answering(page(thread)).brains.comments.list({ brainId: BRAIN_ID })).toEqual(
      page(thread),
    );
  });
});

describe('a record that answers `id` alone', () => {
  it.each(answeredByIdAlone)(
    'reads $name that carries only `id`, still reads an older reply that also sends `$named`, and refuses one that carries only `$named`',
    async ({ read, answer, record, named }) => {
      expect(await read(answering(answer(record)))).toEqual(record);
      expect(await read(answering(answer({ ...record, [named]: record.id })))).toMatchObject(
        record,
      );
      await expect(
        read(answering(answer({ ...withoutId(record), [named]: record.id }))),
      ).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Output validation failed',
      });
    },
  );

  it('reads a folder sync batch by `id`, and fills it from the `batchId` a local server of an older build sends, keeping no `batchId`', async () => {
    const read = (api: PublicApiClient) =>
      api.brains.folderSync.batches.get({
        brainId: BRAIN_ID,
        bindingId: BINDING_ID,
        batchId: BATCH_ID,
      });
    expect(await read(answering(batch))).toEqual(batch);
    expect(await read(answering({ ...withoutId(batch), batchId: BATCH_ID }))).toEqual(batch);
  });
});
