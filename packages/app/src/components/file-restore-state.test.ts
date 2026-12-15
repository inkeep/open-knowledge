import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { describe, expect, test } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import {
  closingRestoreTarget,
  type FileRestoreEvent,
  type FileRestoreOutcome,
  type FileRestoreState,
  type FileRestoreTarget,
  NO_FILE_RESTORE,
  restoreCloseButtonShown,
  restoreDialogOpen,
  restoreInProgressOrShown,
  shownRestoreOutcome,
  transitionFileRestore,
} from './file-restore-state';

const ENTRY: AssetVersion = {
  brainId: FIXTURE_BRAIN_ID,
  assetId: 'ast_01jxk2m3n4p5q6r7s8t9v0w1x2',
  version: 'v1',
  name: 'archive.zip',
  etag: '"sha256-v1"',
  size: 2048,
  contentType: 'application/zip',
  assetClass: 'zip',
  source: 'upload',
  createdAt: '2026-11-17T12:00:00.000Z',
  current: false,
  restoredFrom: null,
};
const TARGET: FileRestoreTarget = {
  assetId: 'ast_0rdx7v8s0p9c5w2m4k6j8h1g3f',
  entry: ENTRY,
  ifMatch: '"sha256-v3"',
};
const RESTORED: FileRestoreOutcome = { kind: 'restored' };
const CHANGED: FileRestoreOutcome = {
  kind: 'refused',
  refusal: 'changed',
  assetId: TARGET.assetId,
  etag: ENTRY.etag,
};
const FAILED: FileRestoreOutcome = {
  kind: 'refused',
  refusal: 'failed',
  assetId: TARGET.assetId,
  etag: ENTRY.etag,
};

const opened = { kind: 'opened', target: TARGET } as const;
const confirmed = { kind: 'confirmed' } as const;
const cancelled = { kind: 'cancelled' } as const;
const selected = { kind: 'version-selected' } as const;
const answered = (outcome: FileRestoreOutcome, relists: boolean) =>
  ({ kind: 'answered', answer: { outcome, relists } }) as const;
const closed = (relistAnswered: boolean) => ({ kind: 'dialog-closed', relistAnswered }) as const;

function run(...events: FileRestoreEvent[]): FileRestoreState {
  return events.reduce(transitionFileRestore, NO_FILE_RESTORE);
}

function view(state: FileRestoreState) {
  return {
    kind: state.kind,
    dialogOpen: restoreDialogOpen(state),
    closeButton: restoreCloseButtonShown(state),
    shown: shownRestoreOutcome(state),
  };
}

describe('confirming a restore', () => {
  test('opening asks first, with the dialog open and its close button shown', () => {
    expect(view(run(opened))).toEqual({
      kind: 'confirming',
      dialogOpen: true,
      closeButton: true,
      shown: null,
    });
  });

  test('confirming starts the restore, hiding the earlier outcome and the close button', () => {
    const earlier = run(opened, confirmed, answered(FAILED, false), closed(true), opened);
    expect(shownRestoreOutcome(earlier)).toEqual(FAILED);
    expect(view(transitionFileRestore(earlier, confirmed))).toEqual({
      kind: 'restoring',
      dialogOpen: true,
      closeButton: false,
      shown: null,
    });
  });

  test('while restoring, cancelling, confirming again and opening again change nothing', () => {
    const restoring = run(opened, confirmed);
    for (const event of [cancelled, confirmed, opened, selected, closed(true)])
      expect(transitionFileRestore(restoring, event)).toBe(restoring);
  });

  test('cancelling closes the dialog with its close button and keeps the outcome already shown', () => {
    const shownBefore = run(opened, confirmed, answered(FAILED, false), closed(true));
    const cancelling = run(
      opened,
      confirmed,
      answered(FAILED, false),
      closed(true),
      opened,
      cancelled,
    );
    expect(view(cancelling)).toEqual({
      kind: 'closing-cancelled',
      dialogOpen: false,
      closeButton: true,
      shown: FAILED,
    });
    expect(transitionFileRestore(cancelling, closed(false))).toEqual(shownBefore);
  });
});

describe('the answer', () => {
  const restoring = run(opened, confirmed);

  test('closes the dialog without its close button and holds the outcome back while it closes', () => {
    const closing = transitionFileRestore(restoring, answered(RESTORED, true));
    expect(view(closing)).toEqual({
      kind: 'closing-answered',
      dialogOpen: false,
      closeButton: false,
      shown: null,
    });
  });

  test('once the dialog is gone, an outcome that reads the list again waits for that list to return focus', () => {
    expect(run(opened, confirmed, answered(CHANGED, true), closed(false))).toEqual({
      kind: 'returning-focus',
      version: 'v1',
      shown: CHANGED,
    });
  });

  test('once the dialog is gone, an outcome whose list has answered, or that reads none, is shown at once', () => {
    expect(run(opened, confirmed, answered(RESTORED, true), closed(true))).toEqual({
      kind: 'idle',
      shown: RESTORED,
    });
    expect(run(opened, confirmed, answered(FAILED, false), closed(false))).toEqual({
      kind: 'idle',
      shown: FAILED,
    });
  });

  test('focus returning after the list answered ends the restore, keeping its outcome', () => {
    const returning = run(opened, confirmed, answered(CHANGED, true), closed(false));
    expect(transitionFileRestore(returning, { kind: 'focus-returned' })).toEqual({
      kind: 'idle',
      shown: CHANGED,
    });
  });

  test('an answer with no restore in flight changes nothing', () => {
    for (const state of [NO_FILE_RESTORE, run(opened), run(opened, cancelled)])
      expect(transitionFileRestore(state, answered(RESTORED, true))).toBe(state);
  });

  test('either closing names the version whose dialog is closing, and nothing else does', () => {
    expect(closingRestoreTarget(run(opened, cancelled))).toEqual(TARGET);
    expect(closingRestoreTarget(run(opened, confirmed, answered(RESTORED, true)))).toEqual(TARGET);
    for (const state of [
      NO_FILE_RESTORE,
      run(opened),
      run(opened, confirmed),
      run(opened, confirmed, answered(CHANGED, true), closed(false)),
    ])
      expect(closingRestoreTarget(state)).toBeNull();
  });

  test('a closed dialog or returned focus with nothing waiting changes nothing', () => {
    for (const state of [NO_FILE_RESTORE, run(opened), restoring]) {
      expect(transitionFileRestore(state, closed(true))).toBe(state);
      expect(transitionFileRestore(state, { kind: 'focus-returned' })).toBe(state);
    }
  });
});

describe('opening again', () => {
  test('while focus waits for the list, opening drops the wait and keeps the outcome', () => {
    const returning = run(opened, confirmed, answered(CHANGED, true), closed(false));
    expect(transitionFileRestore(returning, opened)).toEqual({
      kind: 'confirming',
      target: TARGET,
      shown: CHANGED,
    });
  });

  test('while the dialog is still closing, opening shows the held outcome', () => {
    const closing = run(opened, confirmed, answered(RESTORED, true));
    expect(transitionFileRestore(closing, opened)).toEqual({
      kind: 'confirming',
      target: TARGET,
      shown: RESTORED,
    });
  });

  test('while the dialog is open, opening changes nothing', () => {
    const confirming = run(opened);
    expect(transitionFileRestore(confirming, opened)).toBe(confirming);
  });
});

describe('selecting a version', () => {
  test('clears the outcome shown, wherever the restore is', () => {
    expect(run(opened, confirmed, answered(RESTORED, false), closed(true), selected)).toEqual({
      kind: 'idle',
      shown: null,
    });
    expect(run(opened, confirmed, answered(CHANGED, true), closed(false), selected)).toEqual({
      kind: 'returning-focus',
      version: 'v1',
      shown: null,
    });
  });

  test('keeps an outcome held while the dialog closes, which shows once it is gone', () => {
    const closing = run(opened, confirmed, answered(RESTORED, false));
    expect(transitionFileRestore(closing, selected)).toBe(closing);
    expect(transitionFileRestore(closing, closed(true))).toEqual({
      kind: 'idle',
      shown: RESTORED,
    });
  });

  test('with nothing shown, changes nothing', () => {
    expect(transitionFileRestore(NO_FILE_RESTORE, selected)).toBe(NO_FILE_RESTORE);
  });
});

describe('a restore in progress or shown', () => {
  test('lasts from opening until its outcome is no longer shown', () => {
    const shownAfterRestore = run(opened, confirmed, answered(RESTORED, false), closed(true));
    expect(
      [
        NO_FILE_RESTORE,
        run(opened),
        run(opened, confirmed),
        run(opened, confirmed, answered(RESTORED, false)),
        run(opened, confirmed, answered(CHANGED, true), closed(false), selected),
        shownAfterRestore,
        transitionFileRestore(shownAfterRestore, selected),
      ].map((state) => ({ kind: state.kind, held: restoreInProgressOrShown(state) })),
    ).toEqual([
      { kind: 'idle', held: false },
      { kind: 'confirming', held: true },
      { kind: 'restoring', held: true },
      { kind: 'closing-answered', held: true },
      { kind: 'returning-focus', held: true },
      { kind: 'idle', held: true },
      { kind: 'idle', held: false },
    ]);
  });
});
