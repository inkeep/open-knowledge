import { expect, test, vi } from 'vitest';
import { createShutdownLatches } from './shutdown-latches.ts';

function rig() {
  const captureRestoreSnapshot = vi.fn();
  const discardRestoreSnapshot = vi.fn();
  const focusTrackingResumed = vi.fn();
  const info = vi.fn();
  const latches = createShutdownLatches({
    captureRestoreSnapshot,
    discardRestoreSnapshot,
    focusTrackingResumed,
    logger: { info },
  });
  return { latches, captureRestoreSnapshot, discardRestoreSnapshot, focusTrackingResumed, info };
}

test('a quit resumed after the terminal drain latches the shutdown it started, once', () => {
  const r = rig();

  r.latches.latch('before-quit');
  r.latches.latch('before-quit');

  expect(r.latches.latched()).toBe(true);
  expect(r.captureRestoreSnapshot.mock.calls).toEqual([['before-quit']]);
  expect(r.info.mock.calls).toEqual([
    [{ reason: 'before-quit' }, 'project focus tracking frozen for shutdown'],
  ]);
});

test('the before-quit an update relaunch fires later keeps the relaunch snapshot', () => {
  const r = rig();

  r.latches.latch('prepare-for-relaunch');
  r.latches.latch('before-quit');

  expect(r.latches.latched()).toBe(true);
  expect(r.captureRestoreSnapshot.mock.calls).toEqual([['prepare-for-relaunch']]);
});

test('a cancelled quit resumes focus tracking, drops its snapshot, and the next quit captures afresh', () => {
  const r = rig();
  r.latches.latch('before-quit');

  r.latches.release('person-stayed');

  expect(r.latches.latched()).toBe(false);
  expect(r.discardRestoreSnapshot).toHaveBeenCalledTimes(1);
  expect(r.focusTrackingResumed).toHaveBeenCalledTimes(1);

  r.latches.latch('before-quit-for-update');

  expect(r.latches.latched()).toBe(true);
  expect(r.captureRestoreSnapshot.mock.calls).toEqual([
    ['before-quit'],
    ['before-quit-for-update'],
  ]);
});

test('a close guard report with no shutdown latched leaves the session untouched', () => {
  const r = rig();

  r.latches.release('person-stayed');

  expect(r.latches.latched()).toBe(false);
  expect(r.discardRestoreSnapshot).not.toHaveBeenCalled();
  expect(r.focusTrackingResumed).not.toHaveBeenCalled();
  expect(r.info).not.toHaveBeenCalled();
});
