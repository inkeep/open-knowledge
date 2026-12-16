import { useSyncExternalStore } from 'react';
import { localItem, type StoredItem } from './browser-storage/web-storage';
import { subscribeAccountSession } from './page-account';
import { pageAccountForStorage, subscribePageBrain } from './storage-scope';

const SKIP_REVIEW_BASE = 'bug-report-skip-review-v1';
const INKEEP_EMAIL_PATTERN = /^[^\s@]+@inkeep\.com$/i;

const listeners = new Set<() => void>();

export function isInkeepEmail(email: string | null): boolean {
  return email !== null && INKEEP_EMAIL_PATTERN.test(email.trim());
}

function skipReviewItem(): StoredItem | undefined {
  const page = pageAccountForStorage();
  if (!page?.signedIn) return undefined;
  return localItem(SKIP_REVIEW_BASE, { per: 'account', account: page.account });
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function getBugReportSkipReview(): boolean {
  return skipReviewItem()?.read() === 'true';
}

export function setBugReportSkipReview(enabled: boolean): void {
  const item = skipReviewItem();
  if (item === undefined) return;
  const current = item.read() === 'true';
  if (current === enabled) return;
  const saved = enabled ? item.write('true') : item.remove();
  if (!saved) console.warn('[bug-report-skip-review] the browser refused to store the preference');
  notify();
}

function watchSkipReviewItem(listener: () => void): () => void {
  return skipReviewItem()?.watch(listener) ?? (() => {});
}

export function subscribeBugReportSkipReview(listener: () => void): () => void {
  listeners.add(listener);
  let stopWatching = watchSkipReviewItem(listener);
  const rebind = () => {
    stopWatching();
    stopWatching = watchSkipReviewItem(listener);
    listener();
  };
  const stopAccount = subscribeAccountSession(rebind);
  const stopBrain = subscribePageBrain(rebind);
  return () => {
    listeners.delete(listener);
    stopAccount();
    stopBrain();
    stopWatching();
  };
}

export function useBugReportSkipReview(): boolean {
  return useSyncExternalStore(subscribeBugReportSkipReview, getBugReportSkipReview, () => false);
}
