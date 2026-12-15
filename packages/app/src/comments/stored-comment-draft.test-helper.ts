import {
  accountKey,
  type CommentDraftInput,
  type CommentDraftScope,
  type CommentDraftSession,
  saveCommentDraft,
  scopeKey,
} from './comment-draft-repository';

export async function storeUnreadableDraft(
  session: CommentDraftSession,
  input: Pick<CommentDraftInput, 'id' | 'kind' | 'docId'>,
) {
  await saveCommentDraft(session, { ...input, value: { body: 'Older draft', mentions: [] } }, null);
  await rewriteStoredDraft(session, input.id, (record) => {
    record.value.mentions = [{ kind: 'future' }];
  });
}

export async function rewriteStoredDraft(
  session: { scope: CommentDraftScope },
  id: string,
  rewrite: (record: { value: { mentions: unknown[] } }) => void,
): Promise<void> {
  const key = JSON.stringify([scopeKey(session.scope), id]);
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('ok-comment-drafts', 2);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('records', 'readwrite');
      const store = tx.objectStore('records');
      const read = store.get(key);
      read.onsuccess = () => {
        const stored = read.result;
        if (stored === undefined) {
          reject(new Error('Missing saved draft'));
          tx.abort();
          return;
        }
        rewrite(stored.record);
        store.put(stored, key);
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

export async function storedDraftsForAccount(scope: CommentDraftScope): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('ok-comment-drafts', 2);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const read = db
        .transaction('records')
        .objectStore('records')
        .index('account')
        .getAll(accountKey(scope.backendId, scope.principalId));
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
      db.close();
    };
  });
}
