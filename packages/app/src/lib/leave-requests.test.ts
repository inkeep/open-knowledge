import { afterEach, expect, test, vi } from 'vitest';
import { getBrainScope, switchBrainScope } from './brain-scope';
import { askToLeave, currentLeaveRequests, resetLeaveRequestsForTests } from './leave-requests';

afterEach(() => {
  resetLeaveRequestsForTests();
  switchBrainScope(getBrainScope());
});

function ask(title: string) {
  const stay = vi.fn();
  const leave = vi.fn();
  askToLeave({
    title,
    description: 'Something here is not finished.',
    stay: { label: 'Stay', run: stay },
    leave: { label: 'Leave', destructive: false, run: leave },
  });
  return { stay, leave };
}

test('a brain change answers every pending leave request with Stay', () => {
  const first = ask('Leave this page?');
  const second = ask('Stop uploads in Launch?');

  switchBrainScope({ brainPath: '/acme/another-brain' });

  expect(first.stay).toHaveBeenCalledOnce();
  expect(second.stay).toHaveBeenCalledOnce();
  expect(first.leave).not.toHaveBeenCalled();
  expect(second.leave).not.toHaveBeenCalled();
  expect(currentLeaveRequests()).toEqual([]);
});

test('a request answered before the brain changes is not answered again', () => {
  const asked = ask('Leave this page?');
  currentLeaveRequests()[0]?.leave.run();

  switchBrainScope({ brainPath: '/acme/another-brain' });

  expect(asked.leave).toHaveBeenCalledOnce();
  expect(asked.stay).not.toHaveBeenCalled();
});

test('resetting for tests withdraws pending requests without answering them', () => {
  const asked = ask('Leave this page?');

  resetLeaveRequestsForTests();

  expect(currentLeaveRequests()).toEqual([]);
  expect(asked.stay).not.toHaveBeenCalled();
  expect(asked.leave).not.toHaveBeenCalled();
});

test('a brain change also answers a question that a Stay raised while it was being answered', () => {
  const later = { stay: vi.fn(), leave: vi.fn() };
  const first = vi.fn(() => {
    askToLeave({
      title: 'Stop uploads in Launch?',
      description: 'Switching stops the uploads still running in this brain.',
      stay: { label: 'Keep uploading', run: later.stay },
      leave: { label: 'Switch and stop uploads', destructive: true, run: later.leave },
    });
  });
  askToLeave({
    title: 'Leave this page?',
    description: 'Something here is not finished.',
    stay: { label: 'Stay', run: first },
    leave: { label: 'Leave', destructive: false, run: vi.fn() },
  });

  switchBrainScope({ brainPath: '/acme/another-brain' });

  expect(first).toHaveBeenCalledOnce();
  expect(later.stay).toHaveBeenCalledOnce();
  expect(later.leave).not.toHaveBeenCalled();
  expect(currentLeaveRequests()).toEqual([]);
});

test('an extra answer runs once and withdraws the question', () => {
  const tryAgain = vi.fn();
  const stay = vi.fn();
  askToLeave({
    title: "Couldn't save your unfinished comment",
    description: 'Your unfinished comment could not be saved on this device.',
    stay: { label: 'Stay', run: stay },
    actions: [{ label: 'Try again', run: tryAgain }],
    leave: { label: 'Leave without it', destructive: true, run: vi.fn() },
  });
  const [asked] = currentLeaveRequests();

  asked?.actions[0]?.run();
  asked?.stay.run();
  asked?.actions[0]?.run();

  expect(tryAgain).toHaveBeenCalledOnce();
  expect(stay).not.toHaveBeenCalled();
  expect(currentLeaveRequests()).toEqual([]);
});
