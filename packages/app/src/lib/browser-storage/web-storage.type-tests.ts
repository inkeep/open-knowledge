import { type BrowserStorageScope, localItem, type StoredItem, sessionItem } from './web-storage';

const appWide = { per: 'app', because: 'one look for every brain and account' } as const;

export const appWideLocal: StoredItem = localItem('ok-theme-v1', appWide);
export const appWideSession: StoredItem = sessionItem('ok-new-doc-intent', appWide);

// @ts-expect-error a scope whose id is missing makes no item
export const missingAccount: StoredItem = localItem('drafts-v1', {
  per: 'account',
  account: undefined,
});

export const callerOfEveryScope: (
  base: string,
  scope: BrowserStorageScope,
) => StoredItem | undefined = localItem;
