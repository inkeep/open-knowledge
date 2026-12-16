import { CONTROL_PLANE_CLIENT_TIMEOUT_MS } from '@inkeep/openknowledge-core/cloud-constants';
import {
  classifyPublicApiError,
  isPublicApiAnswerObject,
  PUBLIC_API_ERROR_STATUS_MAP,
  publicApiChangeMayHaveApplied,
  publicApiErrorKindForStatus,
} from '@inkeep/openknowledge-core/public-api';
import { t } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import { callBrainFiles } from '@/lib/brain-api-fetch';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { readDocumentContent } from '@/lib/document-content-client';
import { getDocumentVersion } from '@/lib/document-versions-client';
import { type HistoryRefusal, restoreFailureOf } from '@/lib/history-refusal';
import { appliedBeforeFailing } from '@/lib/parse-api-error';
import { unreadableAnswerGuidance } from '@/lib/public-api-guidance';
import { toast } from '@/lib/toast';

export type RestoreOutcome =
  | { readonly kind: 'restored' }
  | { readonly kind: 'refused'; readonly detail: string; readonly refusal: HistoryRefusal | null }
  | { readonly kind: 'not-sent' }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'busy' };

export function assertNeverRestoreOutcome(outcome: never): never {
  throw new Error(`Unhandled restore outcome: ${JSON.stringify(outcome)}`);
}

type RestoreFailure = Extract<RestoreOutcome, { kind: 'refused' | 'not-sent' }>;

type AnsweredOutcome = Exclude<RestoreOutcome, { kind: 'busy' }>;

type RestoreRequestResult = { readonly response: Response } | { readonly error: unknown };

function answerMayHaveApplied(status: number, body: unknown): boolean {
  const laterCause =
    isPublicApiAnswerObject(body) && typeof body.laterCause === 'string'
      ? body.laterCause
      : undefined;
  return (
    status !== PUBLIC_API_ERROR_STATUS_MAP.NOT_IMPLEMENTED &&
    publicApiChangeMayHaveApplied({
      source: 'api',
      kind: publicApiErrorKindForStatus(status),
      status,
      laterCause,
    })
  );
}

export async function restoreOutcomeOf(result: RestoreRequestResult): Promise<AnsweredOutcome> {
  if ('error' in result)
    return publicApiChangeMayHaveApplied(classifyPublicApiError(result.error))
      ? { kind: 'unconfirmed' }
      : { kind: 'not-sent' };
  const { response } = result;
  if (response.ok) return { kind: 'restored' };
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  if (answerMayHaveApplied(response.status, body)) return { kind: 'unconfirmed' };
  if (appliedBeforeFailing(body)) return { kind: 'restored' };
  const { detail, refusal } = await restoreFailureOf(response);
  return { kind: 'refused', detail, refusal };
}

export type UnsettledRestorePhase = 'sending' | 'checking' | 'check-failed' | 'not-applied';

export type UnsettledRestoreCause = 'unanswered' | 'cancelled';

type SettlingPhase = Exclude<UnsettledRestorePhase, 'sending'>;

interface SendingRestore {
  readonly attempt: number;
  readonly version: string;
  readonly phase: 'sending';
}

interface SettlingRestore {
  readonly attempt: number;
  readonly version: string;
  readonly phase: SettlingPhase;
  readonly cause: UnsettledRestoreCause;
}

export type UnsettledRestore = SendingRestore | SettlingRestore;

export const CHECK_READ_DEADLINE_MS = 15_000;
export const LATE_COMMIT_WINDOW_MS = CONTROL_PLANE_CLIENT_TIMEOUT_MS;

class RestoreCancelled extends DOMException {
  constructor() {
    super('The restore was cancelled.', 'AbortError');
  }
}

export function cancelRestore(controller: AbortController): void {
  controller.abort(new RestoreCancelled());
}

interface LateCommitWindow {
  readonly closes: Promise<void>;
  readonly isClosed: () => boolean;
  readonly close: () => void;
}

interface UnsettledEntry {
  readonly restore: UnsettledRestore;
  readonly window: LateCommitWindow | null;
}

const unsettled = new Map<string, UnsettledEntry>();
const listeners = new Set<() => void>();
const runningChecks = new Set<AbortController>();
// precedent #project-scope-as-one-unit app-wide: attempt numbers only grow so a late check from an earlier attempt, in any brain, never matches a newer one; resetting it on a brain switch would let them collide.
let lastAttempt = 0;

function notify(): void {
  for (const listener of listeners) listener();
}

function store(docName: string, next: UnsettledEntry | null): void {
  const previous = unsettled.get(docName)?.window ?? null;
  if (previous !== null && previous !== next?.window) previous.close();
  if (next === null) unsettled.delete(docName);
  else unsettled.set(docName, next);
  notify();
}

function isCurrent(docName: string, attempt: number): boolean {
  return unsettled.get(docName)?.restore.attempt === attempt;
}

function settle(docName: string, attempt: number, next: SettlingRestore | null): boolean {
  const entry = unsettled.get(docName);
  if (entry?.restore.attempt !== attempt) return false;
  store(docName, next === null ? null : { restore: next, window: entry.window });
  return true;
}

function forgetUnsettledRestores(): void {
  for (const check of runningChecks) check.abort();
  runningChecks.clear();
  for (const docName of Array.from(unsettled.keys())) store(docName, null);
}

registerBrainScopeReset(forgetUnsettledRestores);

export function resetHistoryRestoresForTests(): void {
  forgetUnsettledRestores();
}

export function unsettledRestore(docName: string): UnsettledRestore | null {
  return unsettled.get(docName)?.restore ?? null;
}

function blocksRestore(restore: UnsettledRestore | null): restore is UnsettledRestore {
  return restore !== null && restore.phase !== 'not-applied';
}

function openLateCommitWindow(): LateCommitWindow {
  const closing = Promise.withResolvers<void>();
  let closed = false;
  const timer = setTimeout(close, LATE_COMMIT_WINDOW_MS);
  function close() {
    clearTimeout(timer);
    closed = true;
    closing.resolve();
  }
  return { closes: closing.promise, isClosed: () => closed, close };
}

async function pageMatchesVersion(
  docName: string,
  version: string,
  signal: AbortSignal,
): Promise<boolean> {
  const [target, content] = await Promise.all([
    getDocumentVersion(docName, version, { signal }),
    readDocumentContent(docName, 'history', { signal }),
  ]);
  if (content === null) throw new Error(unreadableAnswerGuidance());
  return content === target.content;
}

async function readWithinDeadline(
  docName: string,
  attempt: number,
  version: string,
): Promise<boolean | null> {
  const check = new AbortController();
  runningChecks.add(check);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const reason = new DOMException('The page check took too long.', 'TimeoutError');
      check.abort(reason);
      reject(reason);
    }, CHECK_READ_DEADLINE_MS);
  });
  try {
    return await Promise.race([pageMatchesVersion(docName, version, check.signal), deadline]);
  } catch (err) {
    if (isCurrent(docName, attempt))
      console.error('[timeline] could not check an unconfirmed restore', { docName, version, err });
    return null;
  } finally {
    clearTimeout(timer);
    runningChecks.delete(check);
  }
}

async function checkRestore(docName: string, restore: SettlingRestore): Promise<void> {
  const { attempt, version } = restore;
  if (!settle(docName, attempt, { ...restore, phase: 'checking' })) return;
  let matches = await readWithinDeadline(docName, attempt, version);
  const window = unsettled.get(docName)?.window ?? null;
  if (matches === false && window !== null && !window.isClosed()) {
    await window.closes;
    if (!isCurrent(docName, attempt)) return;
    matches = await readWithinDeadline(docName, attempt, version);
  }
  if (matches === null) {
    settle(docName, attempt, { ...restore, phase: 'check-failed' });
    return;
  }
  if (!matches) {
    settle(docName, attempt, { ...restore, phase: 'not-applied' });
    return;
  }
  if (settle(docName, attempt, null))
    toast.show({ title: t`Restored the earlier version.`, tone: 'success' });
}

export function checkUnsettledRestore(docName: string): Promise<void> {
  const restore = unsettledRestore(docName);
  return restore?.phase === 'check-failed' ? checkRestore(docName, restore) : Promise.resolve();
}

export function dismissUnsettledRestore(docName: string): void {
  const restore = unsettledRestore(docName);
  if (restore !== null && restore.phase !== 'sending') settle(docName, restore.attempt, null);
}

export async function restoreVersion(
  docName: string,
  version: string,
  signal: AbortSignal,
): Promise<RestoreOutcome> {
  if (blocksRestore(unsettledRestore(docName))) return { kind: 'busy' };
  lastAttempt += 1;
  const attempt = lastAttempt;
  store(docName, { restore: { attempt, version, phase: 'sending' }, window: null });
  let result: RestoreRequestResult;
  try {
    result = {
      response: await callBrainFiles('restoreVersion', { body: { docName, version }, signal }),
    };
  } catch (error) {
    result = { error };
  }
  const outcome = await restoreOutcomeOf(result);
  if (outcome.kind === 'unconfirmed') {
    const cause: UnsettledRestoreCause =
      signal.reason instanceof RestoreCancelled ? 'cancelled' : 'unanswered';
    const facts = {
      docName,
      version,
      ...('error' in result ? { err: result.error } : { status: result.response.status }),
    };
    if (cause === 'cancelled')
      console.info('[timeline] restore cancelled after it was sent; checking the page', facts);
    else console.error('[timeline] restore outcome unconfirmed', facts);
    if (!isCurrent(docName, attempt)) return outcome;
    const checking: SettlingRestore = { attempt, version, phase: 'checking', cause };
    store(docName, { restore: checking, window: openLateCommitWindow() });
    void checkRestore(docName, checking);
    return outcome;
  }
  if (outcome.kind === 'refused')
    console.error('[timeline] rollback failed', { docName, version, detail: outcome.detail });
  settle(docName, attempt, null);
  return outcome;
}

export function showRestoreFailure(failure: RestoreFailure): void {
  if (failure.kind === 'not-sent') {
    toast.show({
      title: t`Restore failed — document unchanged`,
      tone: 'error',
      lifetime: { kind: 'timed', ms: 4000 },
    });
    return;
  }
  toast.show({
    title: t`Restore failed`,
    tone: 'error',
    description: failure.detail,
    lifetime: { kind: 'timed', ms: 6000 },
  });
}

function restoreBlockedReason(restore: UnsettledRestore): string {
  return restore.phase === 'check-failed'
    ? t`Restore is paused. Use Try again or Dismiss in the Timeline notice for the earlier restore.`
    : t`Restore is paused until the earlier restore of this page is checked.`;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useUnsettledRestore(docName: string): UnsettledRestore | null {
  const read = () => unsettledRestore(docName);
  return useSyncExternalStore(subscribe, read, read);
}

export function useRestoreBlockedReason(docName: string): string | null {
  const restore = useUnsettledRestore(docName);
  return blocksRestore(restore) ? restoreBlockedReason(restore) : null;
}
