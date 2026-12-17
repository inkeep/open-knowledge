import { RequestError } from '@agentclientprotocol/sdk';
import { AgentWriteMdRequestSchema } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { SESSION_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { AgentSessionCapacityError } from '../agent-sessions.ts';
import { operationProblem } from '../brain-operation-error.ts';
import { BrainOperationRefusal } from '../brain-request-refusal.ts';
import { documentClosingRefusal } from '../brain-work-budget.ts';
import {
  AGENT_SESSION_CAPACITY_DETAIL,
  AGENT_SESSION_CAPACITY_TITLE,
} from '../http/agent-session-capacity.ts';
import { resolveActor } from '../identity/resolve-actor.ts';
import { writerPresenceKey } from '../identity/writer-presence-key.ts';
import type { AgentWriteAttribution } from '../storage/providers.ts';
import { storeRefusal } from '../store-operation-refusal.ts';
import {
  acpWriteFailure,
  acpWriteResultFromOutcome,
  acpWriter,
  writeDocumentThroughEdit,
} from './document-write.ts';

function thrown(run: () => unknown): { code?: number; message?: string; data?: unknown } {
  try {
    run();
  } catch (error) {
    return error as { code?: number; message?: string; data?: unknown };
  }
  throw new Error('expected the write answer to throw');
}

describe('acpWriteResultFromOutcome', () => {
  test.each([
    { outcome: 'applied', saved: true, nextStep: 'none' },
    { outcome: 'applied', saved: true, nextStep: 're-read' },
    { outcome: 'merged-first', saved: true, nextStep: 're-read' },
  ] as const)('a write that landed as $outcome answers success carrying the outcome', (fields) => {
    expect(acpWriteResultFromOutcome(fields, 'notes/shared.md')).toEqual({
      _meta: { openknowledge: fields },
    });
  });

  test('a write with no outcome answers plain success', () => {
    expect(acpWriteResultFromOutcome(undefined, 'notes/shared.md')).toEqual({});
  });

  test('a write whose save kept both versions answers -32010 both-kept and says not to retry', () => {
    const error = thrown(() =>
      acpWriteResultFromOutcome(
        { outcome: 'both-kept', saved: true, nextStep: 're-read' },
        'notes/shared.md',
      ),
    );

    expect(error.code).toBe(-32010);
    expect(error.message).toContain('do not retry it');
    expect(error.data).toEqual({
      type: 'urn:openknowledge:error:both-kept',
      file: 'notes/shared.md',
      outcome: 'both-kept',
      saved: true,
      nextStep: 're-read',
    });
  });

  test('a write whose save is held answers -32010 save-held and says not to repeat it', () => {
    const error = thrown(() =>
      acpWriteResultFromOutcome(
        { outcome: 'projection-held', saved: false, nextStep: 're-read' },
        'notes/shared.md',
      ),
    );

    expect(error.code).toBe(-32010);
    expect(error.message).toContain('Do not repeat this write');
    expect(error.data).toEqual({
      type: 'urn:openknowledge:error:save-held',
      file: 'notes/shared.md',
      outcome: 'projection-held',
      saved: false,
      nextStep: 're-read',
    });
  });

  test('a refused write answers -32010 with the problem it was refused with', () => {
    const error = thrown(() =>
      acpWriteResultFromOutcome(
        { outcome: 'refused', saved: false, nextStep: 'none' },
        'notes/shared.md',
        {
          type: 'urn:openknowledge:error:document-in-conflict',
          message: 'Document is in conflict.',
        },
      ),
    );

    expect(error.code).toBe(-32010);
    expect(error.message).toBe('Document is in conflict.');
    expect(error.data).toEqual({
      type: 'urn:openknowledge:error:document-in-conflict',
      file: 'notes/shared.md',
      outcome: 'refused',
      saved: false,
      nextStep: 'none',
    });
  });

  test('a concurrent replace answers -32009 with its retry data and the outcome', () => {
    const error = thrown(() =>
      acpWriteResultFromOutcome(
        { outcome: 'refused', saved: false, nextStep: 'retry' },
        'notes/shared.md',
        {
          type: 'urn:openknowledge:error:concurrent-overwrite-refused',
          message: 'Concurrent overwrite refused.',
        },
      ),
    );

    expect(error.code).toBe(-32009);
    expect(error.message).toBe(
      'Another writer changed this document recently. Wait a few seconds and retry.',
    );
    expect(error.data).toEqual({
      type: 'urn:openknowledge:error:concurrent-overwrite-refused',
      file: 'notes/shared.md',
      retryable: true,
      retryAfterSeconds: 3,
      outcome: 'refused',
      saved: false,
      nextStep: 'retry',
    });
  });
});

describe('writeDocumentThroughEdit', () => {
  const write = {
    documentPath: 'notes/shared',
    file: 'notes/shared.md',
    markdown: '# Shared\n',
    agentId: 'thread-1',
    agentName: 'Writer',
    clientName: 'writer',
    threadId: 'thread-1',
  };

  function refusedWith(refusal: unknown) {
    return writeDocumentThroughEdit(() => Promise.reject(refusal), write);
  }

  test("a chat's write carries the chat's writer, so history credits it with the chat's other writes", async () => {
    const owner = 'local-5f0c9a8e-3b1d-4c55-9a6e-2d7b8c1f4e01';
    const headers = {
      [SESSION_ID_HEADER]: 'thread-1',
      [CONNECTION_TYPE_HEADER]: 'desktop_acp_mcp',
    };
    const chatMcpWrite = resolveActor({ principalId: owner, client: undefined, headers });
    if (chatMcpWrite.kind !== 'actor') throw new Error(chatMcpWrite.detail);
    let attribution: AgentWriteAttribution | undefined;
    await writeDocumentThroughEdit(
      async (request) => {
        attribution = request.attribution;
        throw operationProblem(404, 'document-not-found', 'Document not found.');
      },
      write,
      acpWriter(owner, { threadId: 'thread-1', agentId: 'writer' }),
    ).catch(() => undefined);

    expect(attribution?.writer).toEqual(
      acpWriter(owner, { threadId: 'thread-1', agentId: 'writer' }),
    );
    if (attribution?.writer === undefined) throw new Error('expected the write to name its writer');
    expect(writerPresenceKey(attribution.writer)).toBe(writerPresenceKey(chatMcpWrite.actor));
  });

  test('a request the kernel refuses as invalid answers -32010 invalid-request with the reason, as the Node route does', async () => {
    const parsed = AgentWriteMdRequestSchema.safeParse({
      documentPath: 'notes/shared',
      markdown: 7,
    });
    if (parsed.success) throw new Error('expected the request to be refused');

    await expect(refusedWith(parsed.error)).rejects.toMatchObject({
      code: -32010,
      message: expect.stringMatching(/^Request body is invalid\. markdown: /),
      data: { type: 'urn:openknowledge:error:invalid-request', file: 'notes/shared.md' },
    });
  });

  test('a kernel refusal answers -32010 with its problem and the outcome its type maps to', async () => {
    await expect(
      refusedWith(operationProblem(404, 'document-not-found', 'Document not found.')),
    ).rejects.toMatchObject({
      code: -32010,
      message: 'Document not found.',
      data: {
        type: 'urn:openknowledge:error:document-not-found',
        file: 'notes/shared.md',
        outcome: 'refused',
        saved: false,
        nextStep: 'retry',
      },
    });
  });

  test('a document being renamed or deleted answers -32010 brain-busy, refused, to retry', async () => {
    await expect(refusedWith(documentClosingRefusal())).rejects.toMatchObject({
      code: -32010,
      message: expect.stringContaining('This document is being renamed or deleted.'),
      data: {
        type: 'urn:openknowledge:error:brain-busy',
        file: 'notes/shared.md',
        outcome: 'refused',
        saved: false,
        nextStep: 'retry',
      },
    });
  });

  test.each([
    {
      refusal: storeRefusal(404, 'urn:openknowledge:error:document-not-found', 'Not found.'),
      message: 'Not found.',
      fields: { outcome: 'refused', saved: false, nextStep: 'retry' },
    },
  ] as const)(
    'a store refusal "$message" answers -32010 with its type, its title and detail, and the outcome its type maps to',
    async ({ refusal, message, fields }) => {
      await expect(refusedWith(refusal)).rejects.toMatchObject({
        code: -32010,
        message,
        data: { type: refusal.failureClass().type, file: 'notes/shared.md', ...fields },
      });
    },
  );

  test.each([
    {
      refusal: storeRefusal(400, 'urn:openknowledge:error:invalid-request', 'Invalid name.', {
        detail: 'TOO_LARGE',
      }),
      message: 'Invalid name. TOO_LARGE',
    },
    {
      refusal: storeRefusal(409, 'urn:openknowledge:error:document-already-exists', 'It exists.'),
      message: 'It exists.',
    },
    {
      refusal: storeRefusal(403, 'urn:openknowledge:error:forbidden', 'Out of scope.'),
      message: 'Out of scope.',
    },
    {
      refusal: storeRefusal(507, 'urn:openknowledge:error:storage-full', 'No room.', {
        detail: 'ENOSPC',
      }),
      message: 'No room. ENOSPC',
    },
    {
      refusal: storeRefusal(503, 'urn:openknowledge:error:storage-readonly', 'Read only.', {
        detail: 'EROFS',
      }),
      message: 'Read only. EROFS',
    },
    {
      refusal: storeRefusal(503, 'urn:openknowledge:error:storage-error', 'Disk fault.', {
        detail: 'EIO',
      }),
      message: 'Disk fault. EIO',
    },
  ] as const)(
    'a store refusal "$message" whose type maps to no write outcome answers -32010 with its type, its title and detail, and no outcome fields',
    async ({ refusal, message }) => {
      const answer = refusedWith(refusal);

      await expect(answer).rejects.toMatchObject({
        code: -32010,
        message,
        data: { type: refusal.failureClass().type, file: 'notes/shared.md' },
      });
      await expect(answer).rejects.not.toMatchObject({ data: { outcome: expect.anything() } });
    },
  );

  test('a store refusal after the change committed answers -32010 committed, with no refused outcome', async () => {
    const answer = refusedWith(
      new BrainOperationRefusal(
        503,
        'urn:openknowledge:error:storage-error',
        'Saved, but finishing failed.',
        { details: { detail: 'storage-error', committed: true } },
      ),
    );

    await expect(answer).rejects.toMatchObject({
      code: -32010,
      data: { type: 'urn:openknowledge:error:storage-error', committed: true },
    });
    await expect(answer).rejects.not.toMatchObject({ data: { outcome: expect.anything() } });
  });
});

describe('acpWriteFailure', () => {
  test('a write refused at the agent session limit names the retry interval in its message', () => {
    const error = acpWriteFailure(new AgentSessionCapacityError(4), 'notes/plain.md');

    expect(error).toBeInstanceOf(RequestError);
    const refusal = error as RequestError;
    expect(refusal.message).toBe(
      `${AGENT_SESSION_CAPACITY_TITLE} ${AGENT_SESSION_CAPACITY_DETAIL}`,
    );
    expect(refusal.message).toContain('It is safe to retry after 10 seconds.');
    expect(refusal.data).toMatchObject({
      type: 'urn:openknowledge:error:too-many-agent-sessions',
      file: 'notes/plain.md',
    });
  });
});
