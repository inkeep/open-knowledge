import {
  FOLDER_SYNC_PROTOCOL,
  type FolderSyncIdentity,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import {
  FOLDER_SYNC_BINDING_TRANSITIONS,
  FOLDER_SYNC_UNREGISTERED,
  type FolderSyncBindingEvent,
  type FolderSyncBindingEventKind,
  type FolderSyncBindingRefusal,
  type FolderSyncBindingState,
  type FolderSyncBindingStateKind,
  nextRefusalRecheckMs,
  type Registration,
  stepFolderSyncBinding,
} from './folder-sync-binding-machine.ts';

const identity: FolderSyncIdentity = {
  protocol: FOLDER_SYNC_PROTOCOL,
  bindingId: 'bnd_current',
  incarnationId: 'inc_one',
};
const registration = new Promise<Registration>(() => undefined);
const roll = 0.5;

const STATES: Record<FolderSyncBindingStateKind, FolderSyncBindingState> = {
  unregistered: FOLDER_SYNC_UNREGISTERED,
  registering: { kind: 'registering', startedAt: 1_000, registration },
  identified: { kind: 'identified', identity },
  unidentified: { kind: 'unidentified', recheckAt: 61_000, recheckMs: 60_000 },
  reprobing: { kind: 'reprobing', startedAt: 61_000, recheckMs: 60_000 },
};

const EVENTS: Record<FolderSyncBindingEventKind, FolderSyncBindingEvent> = {
  'registration-started': { kind: 'registration-started', at: 5_000, registration },
  'pause-over': { kind: 'pause-over', at: 61_000 },
  registered: { kind: 'registered', identity },
  'registration-refused': { kind: 'registration-refused', roll },
  'registration-unanswered': { kind: 'registration-unanswered', roll },
  'binding-not-current': { kind: 'binding-not-current' },
};

type Expected = FolderSyncBindingState | FolderSyncBindingRefusal;

const identified: Expected = { kind: 'identified', identity };
const firstPause: Expected = { kind: 'unidentified', recheckAt: 61_000, recheckMs: 60_000 };
const doubledPause: Expected = {
  kind: 'unidentified',
  recheckAt: 61_000 + 120_000,
  recheckMs: 120_000,
};

const EXPECTED: Record<FolderSyncBindingEventKind, Record<FolderSyncBindingStateKind, Expected>> = {
  'registration-started': {
    unregistered: { kind: 'registering', startedAt: 5_000, registration },
    registering: 'already-registering',
    identified: 'already-registered',
    unidentified: 'already-registered',
    reprobing: 'already-registering',
  },
  'pause-over': {
    unregistered: 'not-unidentified',
    registering: 'not-unidentified',
    identified: 'not-unidentified',
    unidentified: { kind: 'reprobing', startedAt: 61_000, recheckMs: 60_000 },
    reprobing: 'not-unidentified',
  },
  registered: {
    unregistered: 'not-registering',
    registering: identified,
    identified: 'not-registering',
    unidentified: 'not-registering',
    reprobing: identified,
  },
  'registration-refused': {
    unregistered: 'not-registering',
    registering: firstPause,
    identified: 'not-registering',
    unidentified: 'not-registering',
    reprobing: doubledPause,
  },
  'registration-unanswered': {
    unregistered: 'not-registering',
    registering: FOLDER_SYNC_UNREGISTERED,
    identified: 'not-registering',
    unidentified: 'not-registering',
    reprobing: doubledPause,
  },
  'binding-not-current': {
    unregistered: 'not-identified',
    registering: 'not-identified',
    identified: FOLDER_SYNC_UNREGISTERED,
    unidentified: 'not-identified',
    reprobing: 'not-identified',
  },
};

describe('the folder sync binding transition table', () => {
  const cells = Object.entries(EXPECTED).flatMap(([event, row]) =>
    Object.entries(row).map(
      ([state, expected]) =>
        [
          event as FolderSyncBindingEventKind,
          state as FolderSyncBindingStateKind,
          expected,
        ] as const,
    ),
  );

  test('covers every event in every state', () => {
    expect(cells).toHaveLength(
      Object.keys(FOLDER_SYNC_BINDING_TRANSITIONS).length * Object.keys(STATES).length,
    );
  });

  test.each(cells)('%s while %s', (event, kind, expected) => {
    const state = STATES[kind];
    const { step, next } = stepFolderSyncBinding(state, EVENTS[event]);
    expect(step).toBe(FOLDER_SYNC_BINDING_TRANSITIONS[event][kind]);
    if (typeof expected === 'string') {
      expect(step).toEqual({ kind: 'refuse', refusal: expected });
      expect(next).toBe(state);
      return;
    }
    expect(step).toEqual({ kind: 'move', to: expected.kind });
    expect(next).toEqual(expected);
  });
});

test('the pause before an unidentified binding is checked again doubles from one minute up to one hour', () => {
  const pauses: number[] = [];
  let previous: number | undefined;
  for (let check = 0; check < 8; check++) {
    previous = nextRefusalRecheckMs(previous);
    pauses.push(previous / 60_000);
  }
  expect(pauses).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
});
