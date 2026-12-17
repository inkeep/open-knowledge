import {
  type CloudAccountRef,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  bindCommentAwaitingDocument,
  type CommentDraftInput,
  type CommentDraftScope,
  clearCommentDraft,
  enqueueCommentOperation,
  listCommentDrafts,
  listCommentOutbox,
  listCommentOutboxEntries,
  listCommentsAwaitingDocument,
  loadCommentDraft,
  openCommentDraftSession,
  purgeCommentDraftsForAccount,
  queueCommentAwaitingDocument,
  removeUnreadableCommentOutbox,
  saveCommentDraft,
  setAsideUnreadableCommentDraft,
  subscribeCommentDraftChanges,
  updateCommentOutbox,
} from './comment-draft-repository';
import { rewriteStoredDraft, storedDraftsForAccount } from './stored-comment-draft.test-helper';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.openknowledge.com'));
const LOCAL_BRAIN = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const MARKER_OF_USR_1 = 'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1:comment-drafts-cleanup-v1';
const MARKER_OF_USR_12 =
  'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_12:comment-drafts-cleanup-v1';

function cloudScope(principalId: string, brainKey: string): CommentDraftScope {
  return { backendId: SERVER, brainKey, principalId, branch: 'main' };
}

function localScope(principalId: string, brainKey: string): CommentDraftScope {
  return { backendId: `local/${LOCAL_BRAIN}`, brainKey, principalId, branch: 'main' };
}

function accountOf(scope: CommentDraftScope): CloudAccountRef {
  return { server: SERVER, accountId: scope.principalId };
}

function newAccountScope(): CommentDraftScope {
  return cloudScope(`usr_${crypto.randomUUID()}`, 'workspace');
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

async function bodies(scope: CommentDraftScope): Promise<string[]> {
  return (await listCommentDrafts(await openCommentDraftSession(scope))).map(
    (record) => record.value.body,
  );
}

async function replaceQueuedPayload(
  session: { scope: CommentDraftScope },
  operationId: string,
  payload: unknown,
): Promise<void> {
  await patchQueuedRecord(session, operationId, (record) => {
    record.operation.payload = payload;
  });
}

async function patchQueuedRecord(
  session: { scope: CommentDraftScope },
  operationId: string,
  patch: (record: { operation: { payload: unknown }; lastRefusal?: unknown }) => void,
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
        patch(record);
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

test('signing out purges a draft set aside for another version', async () => {
  const identity = newAccountScope();
  const session = await openCommentDraftSession(identity);
  const input = draft();
  await saveCommentDraft(session, input, null);
  await rewriteStoredDraft(session, input.id, (record) => {
    record.value.mentions = [{ kind: 'future' }];
  });
  await setAsideUnreadableCommentDraft(session, input.id);
  expect(await storedDraftsForAccount(identity)).toHaveLength(2);
  await purgeCommentDraftsForAccount(accountOf(identity));
  expect(await storedDraftsForAccount(identity)).toEqual([]);
});

afterEach(() => {
  localStorage.clear();
});

describe('signing an account out of its comment drafts', () => {
  test('explicit sign-out purges all account workspaces and invalidates existing writers only', async () => {
    const identity = newAccountScope();
    const first = await openCommentDraftSession(identity);
    const second = await openCommentDraftSession({ ...identity, brainKey: 'second' });
    const bob = await openCommentDraftSession({ ...identity, principalId: 'bob' });
    const input = draft();
    await Promise.all([
      saveCommentDraft(first, input, null),
      saveCommentDraft(second, input, null),
      saveCommentDraft(bob, input, null),
    ]);
    await purgeCommentDraftsForAccount(accountOf(identity));
    await expect(saveCommentDraft(first, input, 1)).rejects.toMatchObject({ code: 'invalidated' });
    await expect(loadCommentDraft(second, input.id)).rejects.toMatchObject({ code: 'invalidated' });
    expect(await listCommentDrafts(await openCommentDraftSession(identity))).toEqual([]);
    vi.resetModules();
    const freshRuntime = await import('./comment-draft-repository');
    expect(
      await freshRuntime.listCommentDrafts(await freshRuntime.openCommentDraftSession(identity)),
    ).toEqual([]);
    expect(
      await freshRuntime.listCommentDrafts(
        await freshRuntime.openCommentDraftSession({ ...identity, brainKey: 'second' }),
      ),
    ).toEqual([]);
    expect((await loadCommentDraft(bob, input.id))?.value.body).toBe('Hello');
  });

  test('change notifications follow durable save and clear, and purge invalidates immediately', async () => {
    const identity = newAccountScope();
    const session = await openCommentDraftSession(identity);
    const events: string[] = [];
    const stop = subscribeCommentDraftChanges((event) => {
      if (event.principalId === identity.principalId) events.push(event.kind);
    });
    try {
      const input = draft();
      const saved = await saveCommentDraft(session, input, null);
      expect(events).toEqual(['changed']);
      await clearCommentDraft(session, input.id, saved.record.revision);
      const purge = purgeCommentDraftsForAccount(accountOf(identity));
      expect(events).toEqual(['changed', 'changed', 'purged']);
      await purge;
      expect(events.at(-1)).toBe('purged');
    } finally {
      stop();
    }
  });

  test('sign-out drops unsent work but retains attempted unknown outcomes for the same account', async () => {
    const identity = newAccountScope();
    const session = await openCommentDraftSession(identity);
    const unsent = draft('unsent');
    const attempted = draft('attempted');
    for (const input of [unsent, attempted]) {
      const saved = await saveCommentDraft(session, input, null);
      await enqueueCommentOperation(session, input.id, saved.record.revision, {
        kind: 'reply',
        operationId: input.id,
        clientCreatedAt: Date.now(),
        threadId: 'thread',
        payload: { body: input.value.body },
      });
    }
    await updateCommentOutbox(session, attempted.id, (record) => ({
      ...record,
      attempts: 1,
      status: 'unknown',
    }));
    await purgeCommentDraftsForAccount(accountOf(identity));
    const recovered = await openCommentDraftSession(identity);
    expect(
      (await listCommentOutbox(recovered)).map((record) => record.operation.operationId),
    ).toEqual([attempted.id]);
  });

  test('a queued record this build cannot read neither stops sign-out cleanup nor hides without a way to remove it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const identity = newAccountScope();
    const session = await openCommentDraftSession(identity);
    const unsent = draft('unsent');
    const unreadable = draft('unreadable');
    for (const input of [unsent, unreadable]) {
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

    await purgeCommentDraftsForAccount(accountOf(identity));
    const recovered = await openCommentDraftSession(identity);

    expect(await listCommentOutbox(recovered)).toEqual([]);
    const listed = await listCommentOutboxEntries(recovered);
    expect(listed).toEqual({
      records: [],
      unreadable: [{ key: expect.any(String), docId: 'doc-id' }],
    });
    const [entry] = listed.unreadable;
    if (entry === undefined) throw new Error('Expected the unreadable record to be listed.');
    expect(await removeUnreadableCommentOutbox(recovered, entry.key)).toBe(true);
    expect(await listCommentOutboxEntries(recovered)).toEqual({ records: [], unreadable: [] });
  });
});

describe("the mark of an account's unfinished purge", () => {
  test('is kept under the account until every draft of the account is gone', async () => {
    const usr1 = cloudScope('usr_1', crypto.randomUUID());
    await saveCommentDraft(await openCommentDraftSession(usr1), draft('of usr_1'), null);

    const purge = purgeCommentDraftsForAccount(accountOf(usr1));
    expect(localStorage.getItem(MARKER_OF_USR_1)).toBe('1');
    await purge;

    expect(localStorage.getItem(MARKER_OF_USR_1)).toBeNull();
    expect(await bodies(usr1)).toEqual([]);
  });

  test("left by a page that closed mid-purge, finishes that account's purge at its next session and nobody else's", async () => {
    const workspaceId = crypto.randomUUID();
    const usr1 = cloudScope('usr_1', workspaceId);
    const usr12 = cloudScope('usr_12', workspaceId);
    const localUsr1 = localScope('usr_1', workspaceId);
    for (const scope of [usr1, usr12, localUsr1])
      await saveCommentDraft(await openCommentDraftSession(scope), draft('kept?'), null);

    localStorage.setItem(MARKER_OF_USR_1, '1');

    expect(await bodies(usr12)).toEqual(['kept?']);
    expect(await bodies(localUsr1)).toEqual(['kept?']);
    expect(localStorage.getItem(MARKER_OF_USR_12)).toBeNull();
    expect(await bodies(usr1)).toEqual([]);
    expect(localStorage.getItem(MARKER_OF_USR_1)).toBeNull();
  });
});

test('a comment waiting for its page is neither a queued nor an unreadable outbox record', async () => {
  const { branch: _branch, ...withoutBranch } = newAccountScope();
  const session = await openCommentDraftSession(withoutBranch);
  await queueCommentAwaitingDocument(session, {
    documentPath: 'notes',
    draftId: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    displayDraft: { body: 'Written while the page connected', mentions: [], visibility: 'shared' },
  });

  expect(
    (await listCommentsAwaitingDocument(session)).map((comment) => comment.displayDraft.body),
  ).toEqual(['Written while the page connected']);
  expect(await listCommentOutbox(session)).toEqual([]);
  expect(await listCommentOutboxEntries(session)).toEqual({ records: [], unreadable: [] });
});

test('a comment that could never be sent is refused when it is queued, not when its page connects', async () => {
  const session = await openCommentDraftSession(newAccountScope());
  const waiting = (body: string, mentions: CommentDraftInput['value']['mentions']) =>
    queueCommentAwaitingDocument(session, {
      documentPath: 'notes',
      draftId: crypto.randomUUID(),
      operationId: crypto.randomUUID(),
      clientCreatedAt: Date.now(),
      displayDraft: { body, mentions, visibility: 'shared' },
    });

  await expect(waiting('', [])).rejects.toThrow();
  await expect(waiting('hi', [{ userId: 'u', start: 0, end: 9 }])).rejects.toThrow();
  expect(await listCommentsAwaitingDocument(session)).toEqual([]);
});

test('a waiting comment that mentions an agent is sent with the mention token once its page connects', async () => {
  const session = await openCommentDraftSession(newAccountScope());
  const operationId = crypto.randomUUID();
  await queueCommentAwaitingDocument(session, {
    documentPath: 'notes',
    draftId: crypto.randomUUID(),
    operationId,
    clientCreatedAt: Date.now(),
    displayDraft: {
      body: 'Codex tighten this',
      mentions: [{ kind: 'agent', agentId: 'codex-acp', start: 0, end: 5 }],
      visibility: 'private',
    },
  });

  const bound = await bindCommentAwaitingDocument(session, operationId, {
    documentPath: 'notes',
    docId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
    target: { kind: 'document' },
    anchor: undefined,
    writesMark: false,
  });

  expect(bound.kind === 'bound' ? bound.record.operation : null).toMatchObject({
    kind: 'create',
    payload: {
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et013',
      visibility: 'private',
      body: '<@a:codex-acp> tighten this',
    },
  });
});

test.each([
  {
    field: 'displayDraft',
    target: 'notes/guide.md',
    extension: '.mdx',
    path: 'notes/guide.md.mdx',
  },
  { field: 'payload', target: 'notes/guide.mdx', extension: '.md', path: 'notes/guide.mdx.md' },
])(
  'a queued file mention in $field reopens without losing the dotted stem of $path',
  async ({ field, target, extension, path }) => {
    const identity = newAccountScope();
    const session = await openCommentDraftSession(identity);
    const mention = { kind: 'file', target: path, start: 4, end: 8 } as const;
    const input = { ...draft(), value: { body: 'See plan', mentions: [mention] } };
    const saved = await saveCommentDraft(session, input, null);
    const body = `See [plan](/${path})`;
    await enqueueCommentOperation(session, input.id, saved.record.revision, {
      kind: 'reply',
      operationId: input.id,
      clientCreatedAt: Date.now(),
      threadId: 'thread',
      payload: { body },
    });
    const legacy = { body: input.value.body, mentions: [{ ...mention, target, extension }] };
    if (field === 'payload') {
      await replaceQueuedPayload(session, input.id, legacy);
    } else {
      await patchQueuedRecord(session, input.id, (record) => {
        Object.assign(record, { displayDraft: legacy });
      });
    }

    const reopened = await openCommentDraftSession(identity);
    const { records, unreadable } = await listCommentOutboxEntries(reopened);
    expect(unreadable).toEqual([]);
    expect(records[0]?.displayDraft).toEqual(input.value);
    expect(records[0]?.operation.payload.body).toBe(body);
  },
);

test('a queued comment whose stored refusal names brain storage reads as refused for full storage', async () => {
  const identity = newAccountScope();
  const session = await openCommentDraftSession(identity);
  const input = draft('refused');
  const saved = await saveCommentDraft(session, input, null);
  await enqueueCommentOperation(session, input.id, saved.record.revision, {
    kind: 'reply',
    operationId: input.id,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: input.value.body },
  });
  await patchQueuedRecord(session, input.id, (record) => {
    Object.assign(record, {
      status: 'unknown',
      parked: 'retries',
      schemaVersion: 2,
      lastRefusal: 'brain-storage-full',
    });
  });

  const [record] = await listCommentOutbox(await openCommentDraftSession(identity));
  expect(record).toMatchObject({
    status: 'unknown',
    parked: 'retries',
    lastRefusal: 'project-storage-full',
  });
});

test('a queued new thread saved before documentId keeps its document', async () => {
  const identity = newAccountScope();
  const session = await openCommentDraftSession(identity);
  const input = draft('saved by an earlier app');
  const saved = await saveCommentDraft(session, input, null);
  await enqueueCommentOperation(session, input.id, saved.record.revision, {
    kind: 'reply',
    operationId: input.id,
    clientCreatedAt: Date.now(),
    threadId: 'thread',
    payload: { body: input.value.body },
  });
  await patchQueuedRecord(session, input.id, (record) => {
    Object.assign(record, {
      operation: {
        kind: 'create',
        operationId: input.id,
        payload: {
          docId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
          target: { kind: 'document' },
          visibility: 'shared',
          body: input.value.body,
        },
      },
    });
  });

  const reopened = await openCommentDraftSession(identity);
  const [record] = await listCommentOutbox(reopened);
  expect(record?.operation).toEqual({
    kind: 'create',
    operationId: input.id,
    payload: {
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      target: { kind: 'document' },
      visibility: 'shared',
      body: input.value.body,
    },
  });
  expect((await listCommentOutboxEntries(reopened)).unreadable).toEqual([]);
});
