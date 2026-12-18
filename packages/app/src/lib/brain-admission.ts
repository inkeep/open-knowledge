import {
  type AccessCheckOutcome,
  type AccessRetry,
  automaticRecheckDelayMs,
  type BrainAdmissionEvent,
  INITIAL_BRAIN_ADMISSION,
  NO_AUTOMATIC_RETRY,
  passiveRecheckIsQuiet,
  pausedForAccess,
  transitionBrainAdmission,
} from './brain-admission-state';
import { getBrowserBrainPrincipal } from './brain-capabilities';
import {
  getBrainScope,
  getBrainScopeGeneration,
  getShownBrain,
  registerBrainScopeReset,
} from './brain-scope';
import { brainSessionCollaborationAllowed } from './brain-session-ended';
import {
  probeBrainSession,
  type SocketEvents,
  watchCollaborationRefusals,
} from './collaboration-refusal-probe';
import { createFreshness, maxAge, stampFetch } from './return-refresh';

export type BrainUnavailableReason = 'refused' | 'could-not-connect';

const freshness = createFreshness(maxAge(10_000));
// precedent #project-scope-as-one-unit app-wide: the project the latest entry check confirmed survives the scope switch into that project, which only admits collaboration again.
let admission = INITIAL_BRAIN_ADMISSION;
// precedent #project-scope-as-one-unit app-wide: the mounted route owns its recheck callback and removes it on unmount.
let recheck: (() => Promise<void>) | null = null;
let checking: Promise<void> | null = null;
let following: Promise<void> | null = null;
let automaticRecheck: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function pausedHere(): boolean {
  return pausedForAccess(admission, getBrainScope().brainPath);
}

function armAutomaticRecheck(): void {
  if (automaticRecheck !== null) clearTimeout(automaticRecheck);
  automaticRecheck = null;
  const delay = automaticRecheckDelayMs(admission.failedRetry, admission.failedChecks);
  if (delay === null) return;
  automaticRecheck = setTimeout(() => {
    automaticRecheck = null;
    void recheckBrainAccess().finally(() => {
      if (
        automaticRecheck === null &&
        pausedHere() &&
        recheck !== null &&
        brainSessionCollaborationAllowed()
      )
        armAutomaticRecheck();
    });
  }, delay);
}

function scheduleAutomaticRecheck(previousFailures: number): void {
  if (!pausedHere()) {
    if (automaticRecheck !== null) clearTimeout(automaticRecheck);
    automaticRecheck = null;
    return;
  }
  if (automaticRecheck !== null && admission.failedChecks === previousFailures) return;
  armAutomaticRecheck();
}

function admit(event: BrainAdmissionEvent, notify: 'always' | 'on-change'): void {
  const next = transitionBrainAdmission(admission, event);
  if (notify === 'on-change' && next === admission) return;
  const previousFailures = admission.failedChecks;
  admission = next;
  scheduleAutomaticRecheck(previousFailures);
  for (const listener of listeners) listener();
}

export function subscribeBrainAdmission(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function brainAdmissionAllowed(): boolean {
  return admission.collaboration === 'admitted';
}

export function brainSyncPausedForAccess(): boolean {
  return pausedHere();
}

export function releaseBrainAdmission(): void {
  admit({ kind: 'release' }, 'on-change');
}

export function registerBrainAccessRecheck(next: () => Promise<void>): () => void {
  recheck = next;
  return () => {
    if (recheck === next) recheck = null;
  };
}

export function noteBrainAccessChecked(
  brainPath: string,
  outcome: AccessCheckOutcome,
  retry: AccessRetry = NO_AUTOMATIC_RETRY,
): void {
  admit({ kind: 'entry-checked', brainPath, outcome, retry }, 'on-change');
  if (outcome === 'confirmed') freshness.confirm(stampFetch());
  else freshness.invalidate();
}

function recheckAfter(earlier: Promise<void>): Promise<void> {
  if (following !== null) return following;
  const generation = getBrainScopeGeneration();
  const next: Promise<void> = earlier
    .catch(() => undefined)
    .then(() => {
      if (following === next) following = null;
      if (generation !== getBrainScopeGeneration()) return;
      return recheckBrainAccess();
    });
  following = next;
  return next;
}

export function recheckBrainAccess(
  trigger: 'immediate' | 'passive' | 'authorization-changed' = 'immediate',
): Promise<void> {
  if (trigger === 'authorization-changed' && checking !== null) return recheckAfter(checking);
  if (checking !== null) return checking;
  if (
    trigger === 'passive' &&
    passiveRecheckIsQuiet(admission, getBrainScope().brainPath, !freshness.isDue())
  )
    return Promise.resolve();
  if (recheck === null || !brainSessionCollaborationAllowed()) return Promise.resolve();
  const pending = recheck().finally(() => {
    if (checking === pending) checking = null;
  });
  checking = pending;
  return pending;
}

export function pauseBrainAdmission(): void {
  admit({ kind: 'hold' }, 'always');
}

function desktopShowsNoCloudBrain(): boolean {
  return window.okDesktop !== undefined && getShownBrain()?.kind !== 'cloud';
}

export function holdBrainAdmission(): void {
  if (desktopShowsNoCloudBrain() || !brainSessionCollaborationAllowed()) return;
  pauseBrainAdmission();
  void recheckBrainAccess();
}

export function watchBrainCollaborationRefusals(websocket: SocketEvents): () => void {
  const generation = getBrainScopeGeneration();
  const principal = getBrowserBrainPrincipal()?.id;
  const current = () =>
    generation === getBrainScopeGeneration() &&
    brainSessionCollaborationAllowed() &&
    principal === getBrowserBrainPrincipal()?.id;
  let opened = false;
  const onOpen = () => {
    if (opened && current()) void recheckBrainAccess('passive');
    opened = true;
  };
  const onClose = (event?: { event?: { code?: number } }) => {
    if (event?.event?.code === 1008 && current()) holdBrainAdmission();
  };
  websocket.on('close', onClose);
  websocket.on('open', onOpen);
  const stop = watchCollaborationRefusals(websocket, probeBrainSession, Date.now, () => {
    if (current()) holdBrainAdmission();
  });
  return () => {
    websocket.off('open', onOpen);
    websocket.off('close', onClose);
    stop();
  };
}

registerBrainScopeReset(() => {
  checking = null;
  following = null;
  admit({ kind: 'scope-reset' }, 'always');
});
