import { registerBrainScopeReset } from './brain-scope';

export type PageCreateRetry = () => Promise<boolean>;

export type RefusedPageKeptIn = 'device' | 'window';

export type CreateAttempt = 'refused' | 'retrying' | 'refused-again' | 'retrying-again';

export function isPageCreateRetrying(attempt: CreateAttempt | undefined): boolean {
  return attempt === 'retrying' || attempt === 'retrying-again';
}

export interface RefusedPageCreate {
  readonly docName: string;
  readonly detail: string | null;
  readonly attempt: CreateAttempt;
  readonly keptIn: RefusedPageKeptIn;
}

interface Refused {
  readonly detail: string | null;
  readonly retry: PageCreateRetry;
  readonly attempt: CreateAttempt;
  readonly keptIn: RefusedPageKeptIn;
}

const refused = new Map<string, Refused>();
const listeners = new Set<() => void>();
const NONE: readonly RefusedPageCreate[] = [];
let snapshot = NONE;

function notify(): void {
  snapshot =
    refused.size === 0
      ? NONE
      : [...refused].map(([docName, { detail, attempt, keptIn }]) => ({
          docName,
          detail,
          attempt,
          keptIn,
        }));
  for (const listener of listeners) listener();
}

export function notePageCreateRefused(
  docName: string,
  retry: PageCreateRetry,
  detail: string | null = null,
  keptIn: RefusedPageKeptIn = 'device',
): void {
  const attempt = isPageCreateRetrying(refused.get(docName)?.attempt) ? 'refused-again' : 'refused';
  refused.set(docName, { detail, retry, attempt, keptIn });
  notify();
}

export function notePageCreateSettled(docName: string): void {
  if (!refused.delete(docName)) return;
  notify();
}

export function pageCreateRefusals(): readonly RefusedPageCreate[] {
  return snapshot;
}

export async function retryPageCreate(docName: string): Promise<boolean> {
  const entry = refused.get(docName);
  if (entry === undefined) return false;
  if (isPageCreateRetrying(entry.attempt)) return false;
  const retrying: Refused = {
    ...entry,
    attempt: entry.attempt === 'refused-again' ? 'retrying-again' : 'retrying',
  };
  refused.set(docName, retrying);
  notify();
  const created = await retrying.retry();
  if (refused.get(docName) === retrying) {
    refused.set(docName, entry);
    notify();
  }
  return created;
}

export function subscribePageCreateRefusals(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

registerBrainScopeReset(() => {
  if (refused.size === 0) return;
  refused.clear();
  notify();
});
