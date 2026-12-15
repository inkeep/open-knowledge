import { cloudAccountRef } from '@/lib/storage-scope';
import { purgeCommentDraftsForAccount } from './comment-draft-repository';
import { forgetCachedCommentThreadLists } from './comment-thread-list-cache';

const PURGE_DEADLINE_MS = 1500;

export async function purgeSignedOutCommentDrafts(principalId: string): Promise<void> {
  const account = cloudAccountRef(principalId);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.all([
    Promise.race([
      purgeCommentDraftsForAccount(account).catch((error: unknown) => {
        console.warn('[account-menu] comment draft cleanup failed', error);
      }),
      new Promise<void>((resolve) => {
        timeout = setTimeout(() => {
          console.warn('[account-menu] comment draft cleanup timed out');
          resolve();
        }, PURGE_DEADLINE_MS);
      }),
    ]).finally(() => clearTimeout(timeout)),
    forgetCachedCommentThreadLists(account).catch((error: unknown) => {
      console.warn('[account-menu] cached comment list cleanup failed', error);
    }),
  ]);
}
