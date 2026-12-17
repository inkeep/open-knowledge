import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { beforeEach, describe, expect, test } from 'vitest';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import {
  type CommentDraftScope,
  listCommentDrafts,
  listCommentsAwaitingDocument,
  openCommentDraftSession,
  queueCommentAwaitingDocument,
  saveCommentDraft,
} from './comment-draft-repository';
import { purgeSignedOutCommentDrafts } from './comment-draft-sign-out';

const SERVER = parseCloudServer(location.origin);
if (SERVER === undefined) throw new Error('the fixture server was refused');
const CLOUD_BACKEND = location.origin;
const LOCAL_BRAIN_BACKEND = 'local/3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function scopeOf(backendId: string, principalId: string, brainKey: string): CommentDraftScope {
  return { backendId, brainKey, principalId, branch: 'main' };
}

async function saveDraft(scope: CommentDraftScope, body: string): Promise<void> {
  await saveCommentDraft(
    await openCommentDraftSession(scope),
    {
      id: crypto.randomUUID(),
      kind: 'reply',
      docId: 'doc-id',
      threadId: 'thread',
      value: { body, mentions: [] },
    },
    null,
  );
}

async function bodies(scope: CommentDraftScope): Promise<string[]> {
  return (await listCommentDrafts(await openCommentDraftSession(scope))).map(
    (record) => record.value.body,
  );
}

async function queueBeforeItsPage(scope: CommentDraftScope, body: string): Promise<void> {
  await queueCommentAwaitingDocument(await openCommentDraftSession(scope), {
    documentPath: 'notes',
    draftId: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    clientCreatedAt: Date.now(),
    displayDraft: { body, mentions: [], visibility: 'shared' },
  });
}

async function waitingBodies(scope: CommentDraftScope): Promise<string[]> {
  return (await listCommentsAwaitingDocument(await openCommentDraftSession(scope))).map(
    (comment) => comment.displayDraft.body,
  );
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
});

describe('signing an account out of this device', () => {
  test("removes that account's Cloud comment drafts and keeps a local brain's and another account's", async () => {
    const workspaceId = crypto.randomUUID();
    const signedOut = scopeOf(CLOUD_BACKEND, 'usr_1', workspaceId);
    const sameIdOnALocalBrain = scopeOf(LOCAL_BRAIN_BACKEND, 'usr_1', workspaceId);
    const accountWithTheSameStart = scopeOf(CLOUD_BACKEND, 'usr_12', workspaceId);
    await saveDraft(signedOut, 'of usr_1 on the Cloud');
    await saveDraft(sameIdOnALocalBrain, 'on a local brain');
    await saveDraft(accountWithTheSameStart, 'of usr_12 on the Cloud');
    expect(await bodies(signedOut)).toEqual(['of usr_1 on the Cloud']);

    await purgeSignedOutCommentDrafts('usr_1');

    expect(await bodies(signedOut)).toEqual([]);
    expect(await bodies(sameIdOnALocalBrain)).toEqual(['on a local brain']);
    expect(await bodies(accountWithTheSameStart)).toEqual(['of usr_12 on the Cloud']);
  });

  test("removes that account's comments still waiting for their page and keeps another account's", async () => {
    const workspaceId = crypto.randomUUID();
    const signedOut = scopeOf(CLOUD_BACKEND, 'usr_1', workspaceId);
    const otherAccount = scopeOf(CLOUD_BACKEND, 'usr_12', workspaceId);
    await queueBeforeItsPage(signedOut, 'written by usr_1 while connecting');
    await queueBeforeItsPage(otherAccount, 'written by usr_12 while connecting');
    expect(await waitingBodies(signedOut)).toEqual(['written by usr_1 while connecting']);

    await purgeSignedOutCommentDrafts('usr_1');

    expect(await waitingBodies(signedOut)).toEqual([]);
    expect(await waitingBodies(otherAccount)).toEqual(['written by usr_12 while connecting']);
  });
});
