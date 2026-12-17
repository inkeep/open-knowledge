import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { currentLeaveRequests, resetLeaveRequestsForTests } from '@/lib/leave-requests';
import {
  confirmCommentDraftNavigation,
  flushCommentDrafts,
  guardCommentDraftNavigation,
  guardCommentDraftNavigationResult,
  installCommentDraftUnloadHandler,
  registerCommentDraftFlush,
} from './comment-draft-lifecycle';

afterEach(resetLeaveRequestsForTests);

test('navigation waits for the latest write to finish', async () => {
  const { promise: pending, resolve: finish } = Promise.withResolvers<void>();
  onTestFinished(registerCommentDraftFlush(() => pending));
  onTestFinished(() => finish());
  const navigate = vi.fn();
  const result = confirmCommentDraftNavigation(navigate);
  expect(navigate).not.toHaveBeenCalled();
  finish();
  expect(await result).toBe(true);
  expect(navigate).toHaveBeenCalledOnce();
});
test('a failed write stays in place and a later attempt retries', async () => {
  const flush = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error('quota'))
    .mockResolvedValue(undefined);
  onTestFinished(registerCommentDraftFlush(flush));
  const navigate = vi.fn();
  const leaving = confirmCommentDraftNavigation(navigate);
  await vi.waitFor(() => expect(currentLeaveRequests()).toHaveLength(1));
  expect(navigate).not.toHaveBeenCalled();
  currentLeaveRequests()[0]?.stay.run();
  expect(await leaving).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  expect(await confirmCommentDraftNavigation(navigate)).toBe(true);
  expect(navigate).toHaveBeenCalledOnce();
  expect(flush).toHaveBeenCalledTimes(2);
});
test('leaving without recovery requires explicit confirmation', async () => {
  onTestFinished(
    registerCommentDraftFlush(async () => {
      throw new Error('quota');
    }),
  );
  const navigate = vi.fn();
  const leaving = confirmCommentDraftNavigation(navigate);
  await vi.waitFor(() => expect(currentLeaveRequests()).toHaveLength(1));
  expect(navigate).not.toHaveBeenCalled();
  currentLeaveRequests()[0]?.leave.run();
  expect(await leaving).toBe(true);
  expect(navigate).toHaveBeenCalledOnce();
});
test('flush waits for all composers despite an early failure', async () => {
  let finish!: () => void;
  onTestFinished(
    registerCommentDraftFlush(async () => {
      throw new Error('quota');
    }),
  );
  onTestFinished(
    registerCommentDraftFlush(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      finish = resolve;
      return promise;
    }),
  );
  let settled = false;
  const result = flushCommentDrafts().catch(() => {
    settled = true;
  });
  await new Promise(requestAnimationFrame);
  expect(settled).toBe(false);
  finish();
  await result;
  expect(settled).toBe(true);
});
test('navigation remains synchronous without pending writes', () => {
  const navigate = vi.fn();
  guardCommentDraftNavigation(navigate)('doc');
  expect(navigate).toHaveBeenCalledWith('doc');
});
test('browser close warns only for pending writes and attempts a flush', () => {
  onTestFinished(installCommentDraftUnloadHandler());
  const clean = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(clean);
  expect(clean.defaultPrevented).toBe(false);
  const flush = vi.fn(async () => {});
  onTestFinished(registerCommentDraftFlush(flush));
  const pending = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(pending);
  expect(pending.defaultPrevented).toBe(true);
  expect(flush).toHaveBeenCalledOnce();
});

test('a deferred split preserves the resulting pane ID after the write completes', async () => {
  const { promise: pending, resolve: finish } = Promise.withResolvers<void>();
  onTestFinished(registerCommentDraftFlush(() => pending));
  onTestFinished(() => finish());
  const split = vi.fn(() => 'pane-new');
  const result = guardCommentDraftNavigationResult(split)();
  expect(split).not.toHaveBeenCalled();
  finish();
  expect(await result).toBe('pane-new');
});
