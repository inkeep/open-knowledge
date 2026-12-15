import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as session from './brain-session-ended';
import { startPageSessionAfresh } from './page-session.test-helper';

beforeEach(startPageSessionAfresh);

test('sign-out blocks collaboration before saving and cannot be undone by late restoration', async () => {
  const observed: boolean[] = [];
  const unsubscribe = session.subscribeBrainSession(() => {
    observed.push(session.brainSessionCollaborationAllowed());
  });
  onTestFinished(unsubscribe);
  let finishSave!: () => void;
  const resume = vi.fn();
  const removeRecovery = session.registerBrainSessionRecovery({
    save: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      finishSave = resolve;
      return promise;
    },
    resume,
  });
  onTestFinished(removeRecovery);
  const navigate = vi.fn();
  expect(session.brainSessionCollaborationAllowed()).toBe(true);
  session.beginBrainSessionSignOut();
  expect(observed).toEqual([false]);
  const navigation = session.navigateAfterBrainSave(navigate);
  session.reportBrainSessionRestored();
  expect(session.brainSessionCollaborationAllowed()).toBe(false);
  expect(resume).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  finishSave();
  await expect(navigation).resolves.toBe(true);
  expect(navigate).toHaveBeenCalledOnce();
});

test('failed local preservation vetoes navigation and leaves the signed-out owner blocked', async () => {
  const save = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('disk full'));
  const removeRecovery = session.registerBrainSessionRecovery({
    save,
    resume: vi.fn(),
  });
  onTestFinished(removeRecovery);
  session.beginBrainSessionSignOut();
  const navigate = vi.fn();
  const left = await session.navigateAfterBrainSave(navigate);
  expect(save).toHaveBeenCalledOnce();
  expect(left).toBe(false);
  expect(navigate).not.toHaveBeenCalled();
  expect(session.brainSessionCollaborationAllowed()).toBe(false);
});
