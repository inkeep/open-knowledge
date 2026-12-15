import { describe, expect, test } from 'vitest';
import {
  type ConflictResolutionEvent,
  type ConflictResolutionState,
  NEW_CONFLICT_RESOLUTION,
  resolutionEditable,
  transitionConflictResolution,
} from './conflict-resolution-state';

const started = { kind: 'started' } as const;
const mismatched = { kind: 'parse-mismatched' } as const;
const refused = { kind: 'refused' } as const;
const applyStarted = { kind: 'apply-started' } as const;
const applySettled = { kind: 'apply-settled' } as const;
const oneLeft = {
  kind: 'shown',
  resolved: false,
  remaining: 1,
  canUndo: true,
  canRedo: false,
} as const;
const allChosen = {
  kind: 'shown',
  resolved: true,
  remaining: 0,
  canUndo: true,
  canRedo: false,
} as const;

function run(...events: ConflictResolutionEvent[]): ConflictResolutionState {
  return events.reduce(transitionConflictResolution, NEW_CONFLICT_RESOLUTION);
}

function controls(state: ConflictResolutionState) {
  const editable = resolutionEditable(state);
  return {
    session: state.session.kind,
    undo: editable?.canUndo ?? false,
    redo: editable?.canRedo ?? false,
    apply: state.session.kind === 'resolved',
    saving: state.saving,
  };
}

describe('a new conflict session', () => {
  test('starts resolving with nothing to undo, redo, apply or announce, and no save running', () => {
    expect(NEW_CONFLICT_RESOLUTION).toEqual({
      session: { kind: 'resolving', canUndo: false, canRedo: false, announcement: null },
      saving: false,
    });
  });

  test('a file whose merge leaves nothing to choose is ready to apply once read', () => {
    expect(controls(run({ kind: 'read', resolved: true }))).toEqual({
      session: 'resolved',
      undo: false,
      redo: false,
      apply: true,
      saving: false,
    });
    expect(run({ kind: 'read', resolved: false })).toBe(NEW_CONFLICT_RESOLUTION);
  });

  test('starting again forgets every choice, the announcement and any refusal', () => {
    for (const reached of [run(oneLeft), run(allChosen), run(mismatched, refused)])
      expect(transitionConflictResolution(reached, started)).toEqual(NEW_CONFLICT_RESOLUTION);
    expect(transitionConflictResolution(NEW_CONFLICT_RESOLUTION, started)).toBe(
      NEW_CONFLICT_RESOLUTION,
    );
  });
});

describe('choosing sides', () => {
  test('a choice that leaves conflicts announces how many remain', () => {
    expect(run(oneLeft).session).toEqual({
      kind: 'resolving',
      canUndo: true,
      canRedo: false,
      announcement: { kind: 'remaining', count: 1 },
    });
  });

  test('the last choice makes the file ready to apply and announces it', () => {
    expect(run(oneLeft, allChosen).session).toEqual({
      kind: 'resolved',
      canUndo: true,
      canRedo: false,
      announcement: { kind: 'all-resolved' },
    });
  });

  test('undoing the last choice takes the file back to resolving', () => {
    expect(controls(run(allChosen, { ...oneLeft, canUndo: false, canRedo: true }))).toEqual({
      session: 'resolving',
      undo: false,
      redo: true,
      apply: false,
      saving: false,
    });
  });

  test('a choice the view declined announces that the conflict is no longer available', () => {
    expect(run(oneLeft, refused).session).toEqual({
      ...run(oneLeft).session,
      announcement: { kind: 'unavailable' },
    });
  });
});

describe('markers that cannot be read reliably', () => {
  test('withhold every choice and Apply, keeping the announcement', () => {
    const unreadable = run(oneLeft, mismatched);
    expect(unreadable.session).toEqual({
      kind: 'unreadable',
      announcement: { kind: 'remaining', count: 1 },
    });
    expect(controls(unreadable)).toEqual({
      session: 'unreadable',
      undo: false,
      redo: false,
      apply: false,
      saving: false,
    });
    expect(transitionConflictResolution(unreadable, mismatched)).toBe(unreadable);
  });

  test('stay unreadable whatever is read, shown or applied, and a refused choice says so', () => {
    const unreadable = run(mismatched);
    for (const event of [{ kind: 'read', resolved: true } as const, allChosen, applyStarted])
      expect(transitionConflictResolution(unreadable, event)).toBe(unreadable);
    expect(transitionConflictResolution(unreadable, refused).session).toEqual({
      kind: 'unreadable',
      announcement: { kind: 'unavailable' },
    });
  });
});

describe('saving', () => {
  const resolved = run(allChosen);
  const saving = transitionConflictResolution(resolved, applyStarted);

  test('starts only from a resolved file, once', () => {
    expect(controls(saving)).toEqual({
      session: 'resolved',
      undo: false,
      redo: false,
      apply: true,
      saving: true,
    });
    expect(transitionConflictResolution(NEW_CONFLICT_RESOLUTION, applyStarted)).toBe(
      NEW_CONFLICT_RESOLUTION,
    );
    expect(transitionConflictResolution(saving, applyStarted)).toBe(saving);
  });

  test('withholds Undo and Redo until it settles, then offers them again', () => {
    expect(resolutionEditable(saving)).toBeNull();
    expect(transitionConflictResolution(saving, applySettled)).toEqual(resolved);
  });

  test('a session that starts again while a save runs shows its own choices and keeps the save until it settles', () => {
    const restarted = run(allChosen, applyStarted, started, allChosen);
    expect(controls(restarted)).toEqual({
      session: 'resolved',
      undo: false,
      redo: false,
      apply: true,
      saving: true,
    });
    expect(transitionConflictResolution(restarted, applyStarted)).toBe(restarted);
    expect(controls(transitionConflictResolution(restarted, applySettled))).toEqual({
      session: 'resolved',
      undo: true,
      redo: false,
      apply: true,
      saving: false,
    });
  });

  test('a save settling with nothing saving changes nothing', () => {
    expect(transitionConflictResolution(resolved, applySettled)).toBe(resolved);
  });
});
