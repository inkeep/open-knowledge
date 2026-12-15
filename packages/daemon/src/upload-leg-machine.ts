import type { RelPath } from './asset-model.ts';
import type { UploadLegView } from './asset-plan.ts';

export type UploadProbeCause = Exclude<
  Extract<UploadLegView, { kind: 'closed' }>['cause'],
  'throttled'
>;

export type UploadProbe =
  | { readonly cause: 'storage-full'; readonly untilMs: number; readonly rung: number }
  | {
      readonly cause: 'unserved';
      readonly untilMs: number;
      readonly rung: number;
      readonly afterStorageFull: boolean;
    };

export type UploadLegState =
  | { readonly kind: 'open' }
  | { readonly kind: 'throttled'; readonly untilMs: number; readonly roomFoundBy: RelPath | null }
  | { readonly kind: 'probing'; readonly probe: UploadProbe }
  | { readonly kind: 'throttled-probing'; readonly untilMs: number; readonly probe: UploadProbe };

export type UploadLegStateKind = UploadLegState['kind'];

export type UploadLegEvent =
  | { readonly kind: 'create-throttled'; readonly untilMs: number }
  | { readonly kind: 'probe-refused'; readonly cause: UploadProbeCause; readonly untilMs: number }
  | { readonly kind: 'upload-landed'; readonly relPath: RelPath }
  | { readonly kind: 'drained' };

export type UploadLegEventKind = UploadLegEvent['kind'];

export type UploadLegRefusal = 'not-throttled';

export type UploadLegStep =
  | { readonly kind: 'move'; readonly to: UploadLegStateKind }
  | { readonly kind: 'stay' }
  | { readonly kind: 'refuse'; readonly refusal: UploadLegRefusal };

const stay: UploadLegStep = { kind: 'stay' };
const move = (to: UploadLegStateKind): UploadLegStep => ({ kind: 'move', to });
const notThrottled: UploadLegStep = { kind: 'refuse', refusal: 'not-throttled' };

export const UPLOAD_LEG_TRANSITIONS: Readonly<
  Record<UploadLegEventKind, Readonly<Record<UploadLegStateKind, UploadLegStep>>>
> = {
  'create-throttled': {
    open: move('throttled'),
    throttled: move('throttled'),
    probing: move('throttled-probing'),
    'throttled-probing': move('throttled-probing'),
  },
  'probe-refused': {
    open: move('probing'),
    throttled: move('throttled-probing'),
    probing: move('probing'),
    'throttled-probing': move('throttled-probing'),
  },
  'upload-landed': {
    open: stay,
    throttled: stay,
    probing: move('open'),
    'throttled-probing': move('throttled'),
  },
  drained: {
    open: notThrottled,
    throttled: move('open'),
    probing: notThrottled,
    'throttled-probing': move('probing'),
  },
};

export const UPLOAD_LEG_OPEN: UploadLegState = Object.freeze({ kind: 'open' });

function probeOf(state: UploadLegState): UploadProbe | null {
  return state.kind === 'probing' || state.kind === 'throttled-probing' ? state.probe : null;
}

function throttleOf(state: UploadLegState): number | null {
  return state.kind === 'throttled' || state.kind === 'throttled-probing' ? state.untilMs : null;
}

function nextProbe(state: UploadLegState, cause: UploadProbeCause, untilMs: number): UploadProbe {
  const rung = uploadLegRung(state);
  switch (cause) {
    case 'storage-full':
      return { cause, untilMs, rung };
    case 'unserved':
      return { cause, untilMs, rung, afterStorageFull: uploadLegOwesResumedNotice(state) };
  }
}

function enter(state: UploadLegState, event: UploadLegEvent): UploadLegState {
  const probe = probeOf(state);
  const throttle = throttleOf(state);
  switch (event.kind) {
    case 'create-throttled': {
      const untilMs = Math.max(throttle ?? event.untilMs, event.untilMs);
      if (probe !== null) return { kind: 'throttled-probing', untilMs, probe };
      return {
        kind: 'throttled',
        untilMs,
        roomFoundBy: state.kind === 'throttled' ? state.roomFoundBy : null,
      };
    }
    case 'probe-refused': {
      const next = nextProbe(state, event.cause, event.untilMs);
      return throttle === null
        ? { kind: 'probing', probe: next }
        : { kind: 'throttled-probing', untilMs: throttle, probe: next };
    }
    case 'upload-landed':
      return throttle === null
        ? UPLOAD_LEG_OPEN
        : {
            kind: 'throttled',
            untilMs: throttle,
            roomFoundBy: probe !== null && probeOwesResumedNotice(probe) ? event.relPath : null,
          };
    case 'drained':
      return probe === null ? UPLOAD_LEG_OPEN : { kind: 'probing', probe };
  }
}

export function stepUploadLeg(
  state: UploadLegState,
  event: UploadLegEvent,
): { readonly step: UploadLegStep; readonly next: UploadLegState } {
  const step = UPLOAD_LEG_TRANSITIONS[event.kind][state.kind];
  return { step, next: step.kind === 'move' ? enter(state, event) : state };
}

export function uploadLegAt(state: UploadLegState, now: number): UploadLegView {
  const probe = probeOf(state);
  const throttle = throttleOf(state);
  if (throttle !== null && (probe === null || now < throttle))
    return {
      kind: 'closed',
      untilMs: Math.max(throttle, probe?.untilMs ?? throttle),
      cause: 'throttled',
    };
  if (probe !== null)
    return {
      kind: 'closed',
      untilMs: Math.max(probe.untilMs, throttle ?? probe.untilMs),
      cause: probe.cause,
    };
  return { kind: 'open' };
}

export function uploadLegRung(state: UploadLegState): number {
  return (probeOf(state)?.rung ?? -1) + 1;
}

export function uploadLegThrottled(state: UploadLegState): boolean {
  return throttleOf(state) !== null;
}

export function uploadLegThrottleOver(state: UploadLegState, now: number): boolean {
  const throttle = throttleOf(state);
  return throttle !== null && now >= throttle;
}

function probeOwesResumedNotice(probe: UploadProbe): boolean {
  return probe.cause === 'storage-full' || probe.afterStorageFull;
}

export function uploadLegOwesResumedNotice(state: UploadLegState): boolean {
  const probe = probeOf(state);
  return probe === null ? uploadLegRoomFoundBy(state) !== null : probeOwesResumedNotice(probe);
}

export function uploadLegRoomFoundBy(state: UploadLegState): RelPath | null {
  return state.kind === 'throttled' ? state.roomFoundBy : null;
}
