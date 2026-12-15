import { msg } from '@lingui/core/macro';
import { createElement, Fragment, useSyncExternalStore } from 'react';
import type { Doc } from 'yjs';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { renderLocalizedMessage } from '@/lib/render-localized-message';

export const RECOVERY_FAILURE_TITLE = msg`Couldn't save a recovery copy`;

export function recoveryFailureMessage(retryFailed: boolean) {
  const guidance = renderLocalizedMessage(
    msg`Your unsent edits are still in this window, but no copy of them could be kept on this device. Keep this window open.`,
  );
  return retryFailed
    ? createElement(
        Fragment,
        null,
        guidance,
        createElement('p', null, renderLocalizedMessage(msg`Still couldn't keep a copy.`)),
      )
    : guidance;
}

export type UnkeptEdits = string | Doc;

export interface RecoveryFailure {
  readonly keepAgain: (() => void) | undefined;
  readonly retrying: boolean;
  readonly retryFailed: boolean;
}

type KeepAgain = () => Promise<void>;

const unkept = new Map<UnkeptEdits, KeepAgain | undefined>();
const beingKept = new Set<Promise<void>>();
let retrying = false;
let retryFailed = false;
let attempts = 0;
let failure: RecoveryFailure | null = null;
const listeners = new Set<() => void>();

function retryable(): KeepAgain[] {
  return [...unkept.values()].filter((keepAgain) => keepAgain !== undefined);
}

function keepUnkeptEditsAgain(): void {
  if (retrying) return;
  attempts += 1;
  const thisAttempt = attempts;
  const keeps = retryable();
  retrying = true;
  publish();
  void Promise.all(keeps.map((keepAgain) => keepAgain())).then(() => {
    if (attempts !== thisAttempt) return;
    retrying = false;
    retryFailed = retryable().length > 0;
    publish();
  });
}

function publish(): void {
  const canKeepAgain = retryable().length > 0;
  if (!canKeepAgain) retryFailed = false;
  const next: RecoveryFailure | null =
    unkept.size === 0
      ? null
      : failure !== null &&
          (failure.keepAgain !== undefined) === canKeepAgain &&
          failure.retrying === retrying &&
          failure.retryFailed === retryFailed
        ? failure
        : { keepAgain: canKeepAgain ? keepUnkeptEditsAgain : undefined, retrying, retryFailed };
  if (failure === next) return;
  failure = next;
  for (const listener of listeners) listener();
}

function snapshot(): RecoveryFailure | null {
  return failure;
}

export function subscribeRecoveryFailure(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function reportRecoveryFailure(
  edits: UnkeptEdits,
  whileShown: AbortSignal,
  keepAgain?: KeepAgain,
): void {
  if (whileShown.aborted) return;
  unkept.set(edits, keepAgain);
  publish();
}

export function clearRecoveryFailure(edits: UnkeptEdits, whileShown: AbortSignal): void {
  if (whileShown.aborted) return;
  unkept.delete(edits);
  publish();
}

export function noteEditsBeingKept(keeping: Promise<void>, whileShown: AbortSignal): void {
  if (whileShown.aborted) return;
  beingKept.add(keeping);
  const settle = () => {
    beingKept.delete(keeping);
  };
  void keeping.then(settle, settle);
}

export async function editsBeingKeptSettled(): Promise<void> {
  await Promise.all(beingKept);
}

export function editsAreBeingKept(): boolean {
  return beingKept.size > 0;
}

export function currentRecoveryFailure(): RecoveryFailure | null {
  return failure;
}

export function useRecoveryFailure(): RecoveryFailure | null {
  return useSyncExternalStore(subscribeRecoveryFailure, snapshot, snapshot);
}

registerBrainScopeReset(() => {
  unkept.clear();
  beingKept.clear();
  retrying = false;
  retryFailed = false;
  attempts += 1;
  publish();
});
