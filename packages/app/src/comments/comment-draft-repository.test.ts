import { describe, expect, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  type CommentDraftInput,
  type CommentDraftScope,
  clearCommentDraft,
  enqueueCommentOperation,
  listCommentDrafts,
  listCommentOutbox,
  listCommentOutboxEntries,
  loadCommentDraft,
  loadCommentDraftState,
  openCommentDraftSession,
  removeUnreadableCommentOutbox,
  restoreCommentOutbox,
  saveCommentDraft,
  setAsideUnreadableCommentDraft,
  updateCommentOutbox,
} from './comment-draft-repository';
import { rewriteStoredDraft, storedDraftsForAccount } from './stored-comment-draft.test-helper';

function scope(): CommentDraftScope {
  return {
    backendId: crypto.randomUUID(),
    brainKey: 'workspace',
    principalId: 'alice',
    branch: 'main',
  };
}
function draft(body = 'Hello'): CommentDraftInput {
  return {
    id: crypto.randomUUID(),
    kind: 'reply',
    docId: 'doc-id',
    threadId: 'thread',
    value: { body, mentions: [] },
  };
}

function storedQueuedRecord(
  session: { scope: CommentDraftScope },
  operationId: string,
): Promise<Record<string, unknown>> {
  const key = JSON.stringify([
    JSON.stringify([
      session.scope.backendId,
      session.scope.principalId,
      session.scope.brainKey,
      session.scope.branch ?? null,
    ]),
    operationId,
  ]);
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('ok-comment-drafts', 2);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction('outbox', 'readonly').objectStore('outbox').get(key);
      read.onsuccess = () => {
        db.close();
        resolve(read.result);
      };
      read.onerror = () => {
        db.close();
        reject(read.error);
      };
    };
  });
}

async function replaceQueuedPayload(
  session: { scope: CommentDraftScope },
  operationId: string,
  payload: unknown,
): Promise<void> {
  const key = JSON.stringify([
    JSON.stringify([
      session.scope.backendId,
      session.scope.principalId,
      session.scope.brainKey,
      session.scope.branch ?? null,
    ]),
    operationId,
  ]);
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('ok-comment-drafts', 2);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('outbox', 'readwrite');
      const store = tx.objectStore('outbox');
      const read = store.get(key);
      read.onsuccess = () => {
        const record = read.result;
        if (record === undefined) {
          reject(new Error('Missing queued operation'));
          tx.abort();
          return;
        }
        record.operation.payload = payload;
        store.put(record, key);
      };
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

describe('comment draft repository', () => {
  test('a draft saved with separate file extensions keeps its mentions and revision on reopen', async () => {
    const identity = scope();
    const session = await openCommentDraftSession(identity);
    const input = draft('See spec and plan');
    const saved = await saveCommentDraft(session, input, null);
    await rewriteStoredDraft(session, input.id, (record) => {
      record.value.mentions = [
        {
          kind: 'file',
          target: 'notes/spec',
          extension: '.mdx',
          alias: 'spec',
          anchor: 'intro',
          start: 4,
          end: 8,
        },
        { kind: 'file', target: 'plan', extension: '.md', start: 13, end: 17 },
      ];
    });

    const reopened = await openCommentDraftSession(identity);
    const expected = {
      ...saved.record,
      value: {
        body: 'See spec and plan',
        mentions: [
          {
            kind: 'file',
            target: 'notes/spec.mdx',
            alias: 'spec',
            anchor: 'intro',
            start: 4,
            end: 8,
          },
          { kind: 'file', target: 'plan.md', start: 13, end: 17 },
        ],
      },
    };
    expect(await loadCommentDraftState(reopened, input.id)).toEqual({
      record: expected,
      revision: saved.record.revision,
    });
    expect(await listCommentDrafts(reopened)).toEqual([expected]);
    expect((await saveCommentDraft(reopened, input, null)).status).toBe('conflict');
    expect(await loadCommentDraft(reopened, input.id)).toEqual(expected);
  });

  test('an unreadable draft reports a schema error and cannot be overwritten or discarded', async () => {
    const session = await openCommentDraftSession(scope());
    const input = draft('See spec');
    await saveCommentDraft(session, input, null);
    await rewriteStoredDraft(session, input.id, (record) => {
      record.value.mentions = [
        { kind: 'file', target: 'notes/spec', extension: '.bogus', start: 4, end: 8 },
      ];
    });

    const failure = { code: 'schema' };
    await expect(loadCommentDraft(session, input.id)).rejects.toMatchObject(failure);
    await expect(loadCommentDraftState(session, input.id)).rejects.toMatchObject(failure);
    const healthy = await saveCommentDraft(session, draft('Still readable'), null);
    expect(await listCommentDrafts(session)).toEqual([healthy.record]);
    await expect(saveCommentDraft(session, input, null)).rejects.toMatchObject(failure);
    await expect(clearCommentDraft(session, input.id, 1)).rejects.toMatchObject(failure);
    await expect(
      enqueueCommentOperation(session, input.id, 1, {
        kind: 'reply',
        operationId: crypto.randomUUID(),
        clientCreatedAt: Date.now(),
        threadId: 'thread',
        payload: { body: input.value.body },
      }),
    ).rejects.toMatchObject(failure);
  });
  test('setting a draft aside keeps the unreadable bytes with the account and protects a later draft', async () => {
    const session = await openCommentDraftSession(scope());
    const input = { ...draft('Private text'), id: JSON.stringify(['text', 'private selection']) };
    await saveCommentDraft(session, input, null);
    await rewriteStoredDraft(session, input.id, (record) => {
      record.value.mentions = [{ kind: 'future', secret: 'private path' }];
    });
    const [original] = await storedDraftsForAccount(session.scope);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(loadCommentDraft(session, input.id)).rejects.toMatchObject({ code: 'schema' });
      expect(await listCommentDrafts(session)).toEqual([]);
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        '[comments] saved draft this build cannot read',
        {
          draftDigest: expect.stringMatching(/^[0-9a-f]{8}$/),
          fields: expect.arrayContaining([expect.stringContaining('record.value.mentions')]),
        },
      );
      switchBrainScope({ brainPath: null });
      expect(await listCommentDrafts(session)).toEqual([]);
      expect(warning).toHaveBeenCalledTimes(2);
    } finally {
      warning.mockRestore();
    }
    expect(await setAsideUnreadableCommentDraft(session, input.id)).toBe(2);
    expect(await listCommentDrafts(session)).toEqual([]);
    const fresh = await loadCommentDraftState(session, input.id);
    expect(fresh).toEqual({ record: null, revision: 2 });
    const saved = await saveCommentDraft(
      session,
      { ...input, value: { body: 'New draft', mentions: [] } },
      fresh.revision,
    );
    expect(saved.status).toBe('saved');
    await expect(setAsideUnreadableCommentDraft(session, input.id)).resolves.toBeNull();
    expect(await loadCommentDraft(session, input.id)).toEqual(saved.record);
    expect(await storedDraftsForAccount(session.scope)).toContainEqual(
      expect.objectContaining({ setAside: original }),
    );
  });

  test('transaction completion survives a fresh session and retains mention metadata', async () => {
    const identity = scope();
    const first = await openCommentDraftSession(identity);
    const input = {
      ...draft(),
      value: {
        body: 'Hi @Bob',
        mentions: [{ userId: 'usr_7km2xp9qa4ls', start: 3, end: 7 }],
      },
    };
    const saved = await saveCommentDraft(first, input, null);
    const reopened = await openCommentDraftSession(identity);
    expect(await loadCommentDraft(reopened, input.id)).toEqual(saved.record);
    expect(saved.record.value.mentions).toEqual(input.value.mentions);
    expect(await listCommentDrafts(reopened)).toEqual([saved.record]);
  });

  test('file ranges survive reopening and serialize into a retryable outbox operation', async () => {
    const identity = scope();
    const session = await openCommentDraftSession(identity);
    const input: CommentDraftInput = {
      ...draft('Read Plan'),
      value: {
        body: 'Read Plan',
        mentions: [
          {
            kind: 'file',
            target: 'notes/plan.mdx',
            alias: 'Plan',
            anchor: 'next',
            start: 5,
            end: 9,
          },
        ],
      },
    };
    const saved = await saveCommentDraft(session, input, null);
    const reopened = await openCommentDraftSession(identity);
    expect((await loadCommentDraft(reopened, input.id))?.value).toEqual(input.value);
    const operationId = crypto.randomUUID();
    await enqueueCommentOperation(reopened, input.id, saved.record.revision, {
      kind: 'reply',
      operationId,
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body: 'Read [Plan](/notes/plan.mdx#next)' },
    });
    await updateCommentOutbox(reopened, operationId, (record) => ({
      ...record,
      attempts: 1,
      status: 'unknown',
    }));
    const again = await openCommentDraftSession(identity);
    expect((await listCommentOutbox(again))[0]).toMatchObject({
      attempts: 1,
      status: 'unknown',
      operation: { operationId, payload: { body: 'Read [Plan](/notes/plan.mdx#next)' } },
    });
  });

  test('concurrent tabs retain both conflicting writes', async () => {
    const identity = scope();
    const first = await openCommentDraftSession(identity);
    const second = await openCommentDraftSession(identity);
    const input = draft();
    const original = await saveCommentDraft(first, input, null);
    const results = await Promise.all([
      saveCommentDraft(
        first,
        { ...input, value: { body: 'tab one', mentions: [] } },
        original.record.revision,
      ),
      saveCommentDraft(
        second,
        { ...input, value: { body: 'tab two', mentions: [] } },
        original.record.revision,
      ),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['conflict', 'saved']);
    expect((await listCommentDrafts(first)).map((record) => record.value.body).sort()).toEqual([
      'tab one',
      'tab two',
    ]);
  });

  test('clearing a submitted revision cannot remove newer typing or resurrect cleared data', async () => {
    const session = await openCommentDraftSession(scope());
    const input = draft();
    const original = await saveCommentDraft(session, input, null);
    const newer = await saveCommentDraft(
      session,
      { ...input, value: { body: 'new typing', mentions: [] } },
      original.record.revision,
    );
    expect(await clearCommentDraft(session, input.id, original.record.revision)).toBe(false);
    expect((await loadCommentDraft(session, input.id))?.value.body).toBe('new typing');
    expect(await clearCommentDraft(session, input.id, newer.record.revision)).toBe(true);
    await expect(saveCommentDraft(session, input, newer.record.revision)).rejects.toMatchObject({
      code: 'invalidated',
    });
    expect(await loadCommentDraft(session, input.id)).toBeNull();
  });

  test('backend, principal, brain and branch isolate the same draft identifier', async () => {
    const identity = scope();
    const input = draft();
    await saveCommentDraft(await openCommentDraftSession(identity), input, null);
    for (const other of [
      { ...identity, backendId: 'other' },
      { ...identity, principalId: 'bob' },
      { ...identity, brainKey: 'other' },
      { ...identity, branch: 'other' },
    ]) {
      expect(await loadCommentDraft(await openCommentDraftSession(other), input.id)).toBeNull();
    }
  });

  test('invalid serialized content fails without replacing the saved record', async () => {
    const session = await openCommentDraftSession(scope());
    const input = draft();
    await saveCommentDraft(session, input, null);
    await expect(
      saveCommentDraft(
        session,
        { ...input, targetContext: { unsupported: undefined } } as unknown as CommentDraftInput,
        1,
      ),
    ).rejects.toMatchObject({ code: 'schema' });
    expect((await loadCommentDraft(session, input.id))?.value.body).toBe('Hello');
  });
  test('a fresh composer can intentionally save after reading the deletion tombstone', async () => {
    const identity = scope();
    const session = await openCommentDraftSession(identity);
    const input = draft();
    const saved = await saveCommentDraft(session, input, null);
    await clearCommentDraft(session, input.id, saved.record.revision);
    const fresh = await openCommentDraftSession(identity);
    const state = await loadCommentDraftState(fresh, input.id);
    expect(state.record).toBeNull();
    const next = await saveCommentDraft(fresh, input, state.revision);
    expect(next.status).toBe('saved');
    expect(next.record.revision).toBe(3);
  });

  test('enqueue atomically replaces only the submitted draft revision', async () => {
    const session = await openCommentDraftSession(scope());
    const input = draft();
    const saved = await saveCommentDraft(session, input, null);
    const operation = {
      kind: 'reply' as const,
      operationId: crypto.randomUUID(),
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body: input.value.body },
    };
    await expect(enqueueCommentOperation(session, input.id, 99, operation)).rejects.toMatchObject({
      code: 'invalidated',
    });
    expect(await listCommentOutbox(session)).toEqual([]);
    expect((await loadCommentDraft(session, input.id))?.value.body).toBe('Hello');
    const { record: queued } = await enqueueCommentOperation(
      session,
      input.id,
      saved.record.revision,
      operation,
    );
    expect(queued.status).toBe('queued');
    expect(await loadCommentDraft(session, input.id)).toBeNull();
    expect((await listCommentOutbox(session))[0]?.operation.operationId).toBe(
      operation.operationId,
    );
  });

  test('enqueue compares a selected mention with its canonical token body', async () => {
    const session = await openCommentDraftSession(scope());
    const userId = 'usr_7km2xp9qa4ls';
    const input = {
      ...draft(),
      value: { body: 'Hi @Alex', mentions: [{ userId, start: 3, end: 8 }] },
    };
    const saved = await saveCommentDraft(session, input, null);
    const operation = {
      kind: 'reply' as const,
      operationId: crypto.randomUUID(),
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body: `Hi <@${userId}>` },
    };
    const { record: queued } = await enqueueCommentOperation(
      session,
      input.id,
      saved.record.revision,
      operation,
    );
    expect(queued.operation.payload.body).toBe(`Hi <@${userId}>`);
    expect(queued.displayDraft).toEqual(input.value);
    expect(await loadCommentDraft(session, input.id)).toBeNull();
  });

  test('reads a queued offset payload as the same user token operation', async () => {
    const session = await openCommentDraftSession(scope());
    const userId = 'usr_7km2xp9qa4ls';
    const input = {
      ...draft(),
      value: { body: 'Hi @Alex', mentions: [{ userId, start: 3, end: 8 }] },
    };
    const saved = await saveCommentDraft(session, input, null);
    const operationId = crypto.randomUUID();
    await enqueueCommentOperation(session, input.id, saved.record.revision, {
      kind: 'reply',
      operationId,
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body: `Hi <@${userId}>` },
    });
    await replaceQueuedPayload(session, operationId, {
      body: 'Hi @Alex',
      mentions: input.value.mentions,
    });
    expect((await listCommentOutbox(session))[0]?.operation).toMatchObject({
      operationId,
      payload: { body: `Hi <@${userId}>` },
    });
  });

  test('malformed older mention ranges keep the queued comment from posting', async () => {
    const session = await openCommentDraftSession(scope());
    const input = draft('Hi @Alex');
    const saved = await saveCommentDraft(session, input, null);
    const operationId = crypto.randomUUID();
    await enqueueCommentOperation(session, input.id, saved.record.revision, {
      kind: 'reply',
      operationId,
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body: input.value.body },
    });
    await replaceQueuedPayload(session, operationId, {
      body: input.value.body,
      mentions: [{ userId: 'usr_7km2xp9qa4ls', start: 0, end: 100 }],
    });
    const [record] = await listCommentOutbox(session);
    expect(record).toMatchObject({
      status: 'failed',
      operation: { operationId, payload: { body: input.value.body } },
    });
  });

  test('one read lists the readable and the unreadable queued records together', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const identity = scope();
    const session = await openCommentDraftSession(identity);
    const readable = draft('readable');
    const unreadable = draft('unreadable');
    for (const input of [readable, unreadable]) {
      const saved = await saveCommentDraft(session, input, null);
      await enqueueCommentOperation(session, input.id, saved.record.revision, {
        kind: 'reply',
        operationId: input.id,
        clientCreatedAt: Date.now(),
        threadId: 'thread',
        payload: { body: input.value.body },
      });
    }
    await replaceQueuedPayload(session, unreadable.id, { body: 42 });

    const listed = await listCommentOutboxEntries(session);

    expect(listed.records.map((record) => record.operation.operationId)).toEqual([readable.id]);
    expect(listed.unreadable).toEqual([{ key: expect.any(String), docId: 'doc-id' }]);
  });

  test('a record carrying a retry marker is stored as version 2, which a build that reads only version 1 refuses, and this build still reads it', async () => {
    const identity = scope();
    const session = await openCommentDraftSession(identity);
    const input = draft('marked');
    const saved = await saveCommentDraft(session, input, null);
    await enqueueCommentOperation(session, input.id, saved.record.revision, {
      kind: 'reply',
      operationId: input.id,
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body: input.value.body },
    });
    expect((await storedQueuedRecord(session, input.id)).schemaVersion).toBe(1);

    for (const marker of [
      { unconfirmed: 'read-back' as const },
      { parked: 'retries' as const },
      { claim: { holder: 'window', until: Date.now() + 1000 } },
    ]) {
      await updateCommentOutbox(session, input.id, (record) => ({ ...record, ...marker }));
      expect((await storedQueuedRecord(session, input.id)).schemaVersion).toBe(2);
      expect(await listCommentOutbox(session)).toMatchObject([marker]);
      await updateCommentOutbox(session, input.id, (record) => {
        const { unconfirmed: _unconfirmed, parked: _parked, claim: _claim, ...plain } = record;
        return plain;
      });
      expect((await storedQueuedRecord(session, input.id)).schemaVersion).toBe(1);
    }
  });

  test('removing an unreadable record never removes one this build can read', async () => {
    const identity = scope();
    const session = await openCommentDraftSession(identity);
    const input = draft('readable');
    const saved = await saveCommentDraft(session, input, null);
    await enqueueCommentOperation(session, input.id, saved.record.revision, {
      kind: 'reply',
      operationId: input.id,
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body: input.value.body },
    });
    const key = JSON.stringify([
      JSON.stringify([identity.backendId, identity.principalId, identity.brainKey, 'main']),
      input.id,
    ]);

    expect(await removeUnreadableCommentOutbox(session, key)).toBe(false);
    expect(await listCommentOutbox(session)).toHaveLength(1);
  });

  describe('one live edit per message', () => {
    async function queueEdit(
      session: Awaited<ReturnType<typeof openCommentDraftSession>>,
      body: string,
      { threadId = 'thread', messageId = 'message', clientCreatedAt = Date.now() } = {},
    ) {
      const input: CommentDraftInput = {
        id: `edit:${crypto.randomUUID()}`,
        kind: 'edit',
        docId: 'doc-id',
        threadId,
        messageId,
        value: { body, mentions: [] },
      };
      const saved = await saveCommentDraft(session, input, null);
      return {
        input,
        queued: enqueueCommentOperation(session, input.id, saved.record.revision, {
          kind: 'edit',
          operationId: crypto.randomUUID(),
          clientCreatedAt,
          threadId,
          messageId,
          payload: { body },
        }),
      };
    }

    async function liveBodies(session: Awaited<ReturnType<typeof openCommentDraftSession>>) {
      return (await listCommentOutbox(session)).map((record) => record.operation.payload.body);
    }

    test.each([
      ['queued', {}],
      ['failed', { status: 'failed' as const, attempts: 1 }],
      ['waiting', { status: 'unknown' as const, attempts: 1, unconfirmed: 'read-back' as const }],
      ['posted', { status: 'confirmed' as const, attempts: 1, threadId: 'thread' }],
    ])('a new edit replaces a %s edit of the same message in one write', async (_state, patch) => {
      const session = await openCommentDraftSession(scope());
      const { record: first } = await (await queueEdit(session, 'first')).queued;
      await updateCommentOutbox(session, first.operation.operationId, (record) => ({
        ...record,
        ...patch,
      }));

      const second = await (await queueEdit(session, 'second')).queued;

      expect(await liveBodies(session)).toEqual(['second']);
      expect(second.replaced).toEqual([first.operation.operationId]);
    });

    test('a new edit leaves edits of other messages and threads, and replies, where they are', async () => {
      const session = await openCommentDraftSession(scope());
      await (await queueEdit(session, 'other message', { messageId: 'other' })).queued;
      await (await queueEdit(session, 'other thread', { threadId: 'other' })).queued;
      const input = draft('a reply');
      const saved = await saveCommentDraft(session, input, null);
      await enqueueCommentOperation(session, input.id, saved.record.revision, {
        kind: 'reply',
        operationId: crypto.randomUUID(),
        clientCreatedAt: Date.now(),
        threadId: 'thread',
        payload: { body: 'a reply' },
      });

      const queued = await (await queueEdit(session, 'this message')).queued;

      expect((await liveBodies(session)).sort()).toEqual(
        ['a reply', 'other message', 'other thread', 'this message'].sort(),
      );
      expect(queued.replaced).toEqual([]);
    });

    test('a new edit is refused while the earlier edit of the message is being sent, and nothing changes', async () => {
      const session = await openCommentDraftSession(scope());
      const { record: first } = await (await queueEdit(session, 'first')).queued;
      await updateCommentOutbox(session, first.operation.operationId, (record) => ({
        ...record,
        status: 'attempting',
        attempts: 1,
      }));

      const second = await queueEdit(session, 'second');

      await expect(second.queued).rejects.toMatchObject({ code: 'edit-in-flight' });
      expect(await liveBodies(session)).toEqual(['first']);
      expect((await loadCommentDraft(session, second.input.id))?.value.body).toBe('second');
    });

    test('an edit taken back by Undo is refused once a newer edit of the message is queued', async () => {
      const session = await openCommentDraftSession(scope());
      const { record: first } = await (
        await queueEdit(session, 'first', { clientCreatedAt: 1_000 })
      ).queued;
      await updateCommentOutbox(session, first.operation.operationId, () => null);
      await (await queueEdit(session, 'second', { clientCreatedAt: 2_000 })).queued;

      await expect(restoreCommentOutbox(session, first)).rejects.toMatchObject({
        code: 'edit-replaced',
      });
      expect(await liveBodies(session)).toEqual(['second']);
    });
  });
});
