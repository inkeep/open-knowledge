import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type ConnectivityBackoff,
  createConnectivityRetry,
  newConnectivityBackoff,
} from './connectivity-retry';
import type { CreatePageError, CreatePageResult } from './create-page-request';
import { waitUnlessAborted } from './keyed-file-change-timing';
import { writeOutcomeUnknown } from './public-api-failure';

export const NEW_PAGE_CREATE_ATTEMPT_MS = 30_000;
const KEY_REMEMBERED_BY_SERVER_MS = 10 * 60_000;
const KEY_REUSE_MARGIN_MS = 60_000;
const NAMES_TRIED_BEFORE_REFUSING = 5;
const UNCONFIRMED_SENDS_BEFORE_PAUSING = 5;
const LONGEST_RETRY_AFTER_MS = 5 * 60_000;

type HttpCreateRefusal = Extract<CreatePageError, { kind: 'http' }>;
type NewPageCreateRefusal = Exclude<CreatePageError, { kind: 'network' }>;

type NewPageCreateAnswer =
  | { readonly kind: 'created'; readonly path: DocumentPath; readonly documentId: string }
  | { readonly kind: 'committed'; readonly documentId?: string }
  | { readonly kind: 'name-taken'; readonly error: HttpCreateRefusal }
  | { readonly kind: 'refused'; readonly error: HttpCreateRefusal }
  | {
      readonly kind: 'unanswered';
      readonly cause: 'network' | 'not-sent' | 'unconfirmed' | number;
      readonly waitAtLeastMs: number;
    };

function nameTakenByAnotherPage(error: HttpCreateRefusal): boolean {
  return error.nameTaken === true;
}

function refusalMayPass(error: HttpCreateRefusal): boolean {
  return (
    (error.status === 429 || error.status === 503) &&
    error.brainOpenFailed !== true &&
    error.outOfStorage !== true
  );
}

export function newPageCreateAnswer(result: CreatePageResult): NewPageCreateAnswer {
  if (result.ok)
    return result.documentId === undefined
      ? { kind: 'committed' }
      : { kind: 'created', path: result.path, documentId: result.documentId };
  const { error } = result;
  if (error.kind === 'unconfirmed' && error.committed)
    return { kind: 'committed', documentId: error.documentId };
  if (error.kind === 'network')
    return error.notSent === true
      ? { kind: 'unanswered', cause: 'not-sent', waitAtLeastMs: 0 }
      : { kind: 'unanswered', cause: 'network', waitAtLeastMs: 0 };
  if (error.kind === 'unconfirmed' || writeOutcomeUnknown(error))
    return { kind: 'unanswered', cause: 'unconfirmed', waitAtLeastMs: 0 };
  if (refusalMayPass(error))
    return {
      kind: 'unanswered',
      cause: error.status,
      waitAtLeastMs: Math.min(error.retryAfterMs ?? 0, LONGEST_RETRY_AFTER_MS),
    };
  return nameTakenByAnotherPage(error) ? { kind: 'name-taken', error } : { kind: 'refused', error };
}

export interface NewPageCreateHost {
  readonly signal: AbortSignal;
  readonly send: (
    path: DocumentPath,
    idempotencyKey: string,
    recovering: boolean,
  ) => Promise<CreatePageResult>;
  readonly freeName: (tried: ReadonlySet<DocumentPath>) => DocumentPath;
  readonly rename: (fromPath: DocumentPath, toPath: DocumentPath) => boolean;
  readonly created: (
    sentPath: DocumentPath,
    createdPath: DocumentPath,
    documentId: string,
  ) => boolean;
  readonly refused: (
    path: DocumentPath,
    error: NewPageCreateRefusal,
    retry?: () => Promise<boolean>,
  ) => void;
  readonly waitToResend: (
    backoff: ConnectivityBackoff,
    signal: AbortSignal,
    waitAtLeastMs: number,
  ) => Promise<void>;
}

export type NewPageCreateKey =
  | { readonly kind: 'new' }
  | {
      readonly kind: 'resumed' | 'answered';
      readonly idempotencyKey: string;
      readonly firstSentAt: number;
    };

export function createKeyStillRemembered(keyFirstSentAt: number, now = Date.now()): boolean {
  const age = now - keyFirstSentAt;
  return age >= 0 && age < KEY_REMEMBERED_BY_SERVER_MS - KEY_REUSE_MARGIN_MS;
}

export async function createNewPage(
  path: DocumentPath,
  host: NewPageCreateHost,
  startKey: NewPageCreateKey = { kind: 'new' },
): Promise<boolean> {
  let sending = path;
  let key = startKey.kind === 'new' ? crypto.randomUUID() : startKey.idempotencyKey;
  let mayHaveCreated = startKey.kind !== 'new';
  let unconfirmedSends = 0;
  let sendsOfName = 0;
  const startedAt = Date.now();
  let firstSentAt = startKey.kind === 'new' ? startedAt : startKey.firstSentAt;
  const tried = new Set([path]);
  let backoff = newConnectivityBackoff();
  const stopped = (discarded: NewPageCreateAnswer['kind'] | null): false => {
    if (sendsOfName > 0 || tried.size > 1)
      console.warn('[new-page-create] stopped sending a new page', {
        documentPath: sending,
        sends: sendsOfName,
        elapsedMs: Date.now() - startedAt,
        discarded,
      });
    return false;
  };
  const refuse = (error: NewPageCreateRefusal): false => {
    const refusedName = sending;
    const retryKey: NewPageCreateKey = mayHaveCreated
      ? { kind: 'resumed', idempotencyKey: key, firstSentAt }
      : { kind: 'new' };
    host.refused(refusedName, error, () => createNewPage(refusedName, host, retryKey));
    return false;
  };
  const recover = (committed: boolean): false => {
    host.refused(
      sending,
      committed ? { kind: 'unconfirmed', committed: true } : { kind: 'unconfirmed' },
    );
    return false;
  };
  const moveToFreeName = (): boolean => {
    while (tried.size < NAMES_TRIED_BEFORE_REFUSING) {
      const next = host.freeName(tried);
      tried.add(next);
      if (host.rename(sending, next)) {
        sending = next;
        return true;
      }
    }
    return false;
  };
  while (!host.signal.aborted) {
    if (mayHaveCreated && !createKeyStillRemembered(firstSentAt))
      return recover(startKey.kind === 'answered');
    sendsOfName += 1;
    const answer = newPageCreateAnswer(await host.send(sending, key, mayHaveCreated));
    if (host.signal.aborted) return stopped(answer.kind);
    switch (answer.kind) {
      case 'committed':
        return recover(true);
      case 'created':
        if (host.created(sending, answer.path, answer.documentId)) return true;
        mayHaveCreated = true;
        return refuse({ kind: 'http', status: 409 });
      case 'unanswered': {
        if (answer.cause === 'network' || answer.cause === 'unconfirmed') mayHaveCreated = true;
        if (answer.cause === 'unconfirmed') {
          unconfirmedSends += 1;
          if (unconfirmedSends >= UNCONFIRMED_SENDS_BEFORE_PAUSING)
            return refuse({ kind: 'unconfirmed' });
        }
        console.warn('[new-page-create] sending a new page again', {
          documentPath: sending,
          cause: answer.cause,
          sends: sendsOfName,
          elapsedMs: Date.now() - startedAt,
        });
        await host.waitToResend(backoff, host.signal, answer.waitAtLeastMs);
        break;
      }
      case 'name-taken': {
        if (mayHaveCreated) {
          if (startKey.kind === 'answered') return recover(true);
          host.refused(sending, { kind: 'unconfirmed' }, async () => {
            if (host.signal.aborted) return stopped(null);
            if (!createKeyStillRemembered(firstSentAt) || !moveToFreeName()) return recover(false);
            return createNewPage(sending, host);
          });
          return false;
        }
        const takenName = sending;
        if (!moveToFreeName()) return refuse(answer.error);
        console.warn('[new-page-create] the name was taken, so the new page moved', {
          from: takenName,
          to: sending,
          sends: sendsOfName,
          elapsedMs: Date.now() - startedAt,
        });
        key = crypto.randomUUID();
        firstSentAt = Date.now();
        sendsOfName = 0;
        backoff = newConnectivityBackoff();
        break;
      }
      case 'refused':
        return refuse(answer.error);
      default:
        return answer satisfies never;
    }
  }
  return stopped(null);
}

function waitForConnectivity(backoff: ConnectivityBackoff, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal.aborted) {
    resolve();
    return promise;
  }
  const retry = createConnectivityRetry(finish, backoff);
  function finish(): void {
    retry.dispose();
    signal.removeEventListener('abort', finish);
    resolve();
  }
  signal.addEventListener('abort', finish, { once: true });
  retry.failed();
  return promise;
}

export async function waitToResendCreate(
  backoff: ConnectivityBackoff,
  signal: AbortSignal,
  waitAtLeastMs = 0,
): Promise<void> {
  const startedAt = Date.now();
  await waitForConnectivity(backoff, signal);
  const rest = waitAtLeastMs - (Date.now() - startedAt);
  if (rest > 0) await waitUnlessAborted(rest, signal);
}
