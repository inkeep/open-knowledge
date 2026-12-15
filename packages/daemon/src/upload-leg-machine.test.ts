import { describe, expect, test } from 'vitest';
import type { RelPath } from './asset-model.ts';
import {
  stepUploadLeg,
  UPLOAD_LEG_OPEN,
  UPLOAD_LEG_TRANSITIONS,
  type UploadLegEvent,
  type UploadLegEventKind,
  type UploadLegRefusal,
  type UploadLegState,
  type UploadLegStateKind,
  type UploadProbe,
  uploadLegAt,
  uploadLegOwesResumedNotice,
  uploadLegRoomFoundBy,
  uploadLegRung,
  uploadLegThrottled,
  uploadLegThrottleOver,
} from './upload-leg-machine.ts';

const probe: UploadProbe = { cause: 'storage-full', untilMs: 2_000, rung: 0 };

const landed = 'landed.png' as RelPath;

const STATES: Record<UploadLegStateKind, UploadLegState> = {
  open: UPLOAD_LEG_OPEN,
  throttled: { kind: 'throttled', untilMs: 60_000, roomFoundBy: null },
  probing: { kind: 'probing', probe },
  'throttled-probing': { kind: 'throttled-probing', untilMs: 60_000, probe },
};

const EVENTS: Record<UploadLegEventKind, UploadLegEvent> = {
  'create-throttled': { kind: 'create-throttled', untilMs: 30_000 },
  'probe-refused': { kind: 'probe-refused', cause: 'unserved', untilMs: 10_000 },
  'upload-landed': { kind: 'upload-landed', relPath: landed },
  drained: { kind: 'drained' },
};

const nextProbe: UploadProbe = {
  cause: 'unserved',
  untilMs: 10_000,
  rung: 1,
  afterStorageFull: true,
};

type Expected = UploadLegState | 'stay' | UploadLegRefusal;

const EXPECTED: Record<UploadLegEventKind, Record<UploadLegStateKind, Expected>> = {
  'create-throttled': {
    open: { kind: 'throttled', untilMs: 30_000, roomFoundBy: null },
    throttled: { kind: 'throttled', untilMs: 60_000, roomFoundBy: null },
    probing: { kind: 'throttled-probing', untilMs: 30_000, probe },
    'throttled-probing': { kind: 'throttled-probing', untilMs: 60_000, probe },
  },
  'probe-refused': {
    open: {
      kind: 'probing',
      probe: { cause: 'unserved', untilMs: 10_000, rung: 0, afterStorageFull: false },
    },
    throttled: {
      kind: 'throttled-probing',
      untilMs: 60_000,
      probe: { cause: 'unserved', untilMs: 10_000, rung: 0, afterStorageFull: false },
    },
    probing: { kind: 'probing', probe: nextProbe },
    'throttled-probing': { kind: 'throttled-probing', untilMs: 60_000, probe: nextProbe },
  },
  'upload-landed': {
    open: 'stay',
    throttled: 'stay',
    probing: UPLOAD_LEG_OPEN,
    'throttled-probing': { kind: 'throttled', untilMs: 60_000, roomFoundBy: landed },
  },
  drained: {
    open: 'not-throttled',
    throttled: UPLOAD_LEG_OPEN,
    probing: 'not-throttled',
    'throttled-probing': { kind: 'probing', probe },
  },
};

describe('the upload leg transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [event as UploadLegEventKind, state as UploadLegStateKind, expected] as const,
    ),
  );

  test('covers every event in every state', () => {
    const tableKinds = new Set(
      Object.values(UPLOAD_LEG_TRANSITIONS).flatMap((row) => Object.keys(row)),
    );
    expect(new Set(Object.values(STATES).map((state) => state.kind))).toEqual(tableKinds);
    expect(cells).toHaveLength(
      Object.keys(UPLOAD_LEG_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, kind, expected) => {
    const state = STATES[kind];
    const { step, next } = stepUploadLeg(state, EVENTS[event]);
    expect(step).toBe(UPLOAD_LEG_TRANSITIONS[event][kind]);
    if (expected === 'stay') {
      expect(step).toEqual({ kind: 'stay' });
      expect(next).toBe(state);
      return;
    }
    if (typeof expected === 'string') {
      expect(step).toEqual({ kind: 'refuse', refusal: expected });
      expect(next).toBe(state);
      return;
    }
    expect(step).toEqual({ kind: 'move', to: expected.kind });
    expect(next).toEqual(expected);
  });
});

describe('what the planner and the files see', () => {
  test('a throttle holds creates and labels the pause rate limited until its window ends, then the probe takes over until its own window ends', () => {
    const both: UploadLegState = {
      kind: 'throttled-probing',
      untilMs: 60_000,
      probe: { ...probe, untilMs: 70_000 },
    };
    expect(uploadLegAt(both, 59_999)).toEqual({
      kind: 'closed',
      untilMs: 70_000,
      cause: 'throttled',
    });
    expect(uploadLegAt(both, 60_000)).toEqual({
      kind: 'closed',
      untilMs: 70_000,
      cause: 'storage-full',
    });
  });

  test('a probe window shorter than the throttle still holds creates until the throttle ends', () => {
    const both: UploadLegState = { kind: 'throttled-probing', untilMs: 60_000, probe };
    expect(uploadLegAt(both, 5_000)).toEqual({
      kind: 'closed',
      untilMs: 60_000,
      cause: 'throttled',
    });
  });

  test('each state reads as its pause, rung, throttle and storage-full facts', () => {
    expect(uploadLegAt(UPLOAD_LEG_OPEN, 0)).toEqual({ kind: 'open' });
    expect(uploadLegAt(STATES.probing, 0)).toEqual({
      kind: 'closed',
      untilMs: 2_000,
      cause: 'storage-full',
    });
    expect(uploadLegAt({ kind: 'probing', probe: nextProbe }, 0)).toMatchObject({
      cause: 'unserved',
    });
    expect(Object.values(STATES).map(uploadLegRung)).toEqual([0, 0, 1, 1]);
    expect(Object.values(STATES).map(uploadLegThrottled)).toEqual([false, true, false, true]);
    expect(Object.values(STATES).map(uploadLegOwesResumedNotice)).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(uploadLegThrottleOver(STATES.throttled, 59_999)).toBe(false);
    expect(uploadLegThrottleOver(STATES.throttled, 60_000)).toBe(true);
    expect(uploadLegThrottleOver(STATES.probing, 60_000)).toBe(false);
  });

  test('a later Retry-After lengthens a running throttle, with or without a probe', () => {
    const later: UploadLegEvent = { kind: 'create-throttled', untilMs: 90_000 };
    expect(stepUploadLeg(STATES.throttled, later).next).toEqual({
      kind: 'throttled',
      untilMs: 90_000,
      roomFoundBy: null,
    });
    expect(stepUploadLeg(STATES['throttled-probing'], later).next).toEqual({
      kind: 'throttled-probing',
      untilMs: 90_000,
      probe,
    });
  });

  test('an upload that lands during a throttle after storage filled is remembered until the throttle drains, and a later throttle keeps it', () => {
    expect(uploadLegRoomFoundBy(STATES.throttled)).toBeNull();
    const freed = stepUploadLeg(STATES['throttled-probing'], EVENTS['upload-landed']).next;
    expect(uploadLegRoomFoundBy(freed)).toBe(landed);
    const extended = stepUploadLeg(freed, { kind: 'create-throttled', untilMs: 90_000 }).next;
    expect(extended).toEqual({ kind: 'throttled', untilMs: 90_000, roomFoundBy: landed });
    expect(uploadLegRoomFoundBy(stepUploadLeg(extended, EVENTS.drained).next)).toBeNull();
    const unserved: UploadLegState = {
      kind: 'throttled-probing',
      untilMs: 60_000,
      probe: { cause: 'unserved', untilMs: 2_000, rung: 0, afterStorageFull: false },
    };
    expect(uploadLegRoomFoundBy(stepUploadLeg(unserved, EVENTS['upload-landed']).next)).toBeNull();
  });

  test('a refusal after room was found while throttled keeps the resumed notice owed to the next landing', () => {
    const freed = stepUploadLeg(STATES['throttled-probing'], EVENTS['upload-landed']).next;
    expect(uploadLegOwesResumedNotice(freed)).toBe(true);
    const refused = stepUploadLeg(freed, EVENTS['probe-refused']).next;
    expect(refused).toMatchObject({
      kind: 'throttled-probing',
      probe: { cause: 'unserved', afterStorageFull: true },
    });
    const relanded = stepUploadLeg(refused, {
      kind: 'upload-landed',
      relPath: 'later.png' as RelPath,
    }).next;
    expect(uploadLegRoomFoundBy(relanded)).toBe('later.png');
  });
});
