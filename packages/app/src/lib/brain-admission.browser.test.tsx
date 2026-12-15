import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  brainAdmissionAllowed,
  holdBrainAdmission,
  noteBrainAccessChecked,
  recheckBrainAccess,
  registerBrainAccessRecheck,
  releaseBrainAdmission,
  watchBrainCollaborationRefusals,
} from './brain-admission';
import { switchBrainScope } from './brain-scope';
import { reportBrainAccountChanged } from './brain-session-ended';
import { bindCollaborationIdentity } from './collaboration-identity';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';

const cleanup: (() => void)[] = [];
beforeEach(() => {
  switchBrainScope({ brainPath: '/team/project' });
});
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function fixture(recheck: () => Promise<void>) {
  cleanup.push(registerBrainAccessRecheck(recheck));
  const session = new CollaborationSession('ws://localhost/unused', new CollaborationLifecycle());
  cleanup.push(() => session.dispose());
  cleanup.push(bindCollaborationIdentity(session));
  cleanup.push(watchBrainCollaborationRefusals(session.websocket));
  return session;
}
test('a file grant keeps its transport when brain admission is refused, but stops on account change', async () => {
  const member = fixture(async () => {});
  holdBrainAdmission();
  expect(member.websocket.shouldConnect).toBe(false);
  const file = new CollaborationSession('ws://localhost/unused-file', new CollaborationLifecycle());
  cleanup.push(() => file.dispose());
  cleanup.push(bindCollaborationIdentity(file, undefined, 'file'));
  const provider = file.createProvider({ name: 'shared' });
  cleanup.push(() => provider.destroy());
  await expect.poll(() => provider.isAttached).toBe(true);
  holdBrainAdmission();
  expect(provider.isAttached).toBe(true);
  reportBrainAccountChanged();
  expect(provider.isAttached).toBe(false);
  releaseBrainAdmission();
  expect(file.websocket.shouldConnect).toBe(false);
});
test('holds transport immediately on authorization refusal and reclassifies again after a later refusal', async () => {
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  session.websocket.emit('close', {
    event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authorizationChanged },
  });
  expect(brainAdmissionAllowed()).toBe(false);
  expect(session.websocket.shouldConnect).toBe(false);
  await recheckBrainAccess();
  releaseBrainAdmission();
  expect(brainAdmissionAllowed()).toBe(true);
  session.websocket.emit('close', {
    event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authorizationChanged },
  });
  await recheckBrainAccess();
  expect(recheck).toHaveBeenCalledTimes(2);
  expect(session.websocket.shouldConnect).toBe(false);
});
test('coalesces simultaneous rechecks', async () => {
  const pending = Promise.withResolvers<void>();
  const recheck = vi.fn(() => pending.promise);
  fixture(recheck);
  holdBrainAdmission();
  const first = recheckBrainAccess();
  const second = recheckBrainAccess();
  expect(recheck).toHaveBeenCalledTimes(1);
  expect(first).toBe(second);
  pending.resolve();
  await first;
});
test('reclassifies a reconnected socket', async () => {
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  session.websocket.emit('open', {});
  session.websocket.emit('open', {});
  await recheckBrainAccess();
  expect(recheck).toHaveBeenCalledTimes(1);
});
test('a socket from the previous brain cannot withdraw the current brain', () => {
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  switchBrainScope({ brainPath: '/team/next' });
  session.websocket.emit('close', {
    event: { code: 1008, reason: COLLABORATION_CLOSE_REASON.authorizationChanged },
  });
  expect(brainAdmissionAllowed()).toBe(true);
  expect(recheck).not.toHaveBeenCalled();
});
test('a changed account cannot restore the old collaboration identity', async () => {
  const session = fixture(async () => {});
  reportBrainAccountChanged();
  releaseBrainAdmission();
  expect(session.websocket.shouldConnect).toBe(false);
});

test('socket reopen respects freshness and a policy close bypasses it', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const recheck = vi.fn(async () => {});
  const session = fixture(recheck);
  noteBrainAccessChecked('/team/project', true);
  session.websocket.emit('open', {});
  session.websocket.emit('open', {});
  expect(recheck).not.toHaveBeenCalled();
  now += 10_001;
  session.websocket.emit('open', {});
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledOnce());
  session.websocket.emit('close', { event: { code: 1008 } });
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(2));
});
test('a fresh entry check quiets a passive recheck in the brain it checked, not in another', async () => {
  const recheck = vi.fn(async () => {});
  fixture(recheck);
  noteBrainAccessChecked('/team/next', true);
  switchBrainScope({ brainPath: '/team/next' });
  await recheckBrainAccess('passive');
  expect(recheck).not.toHaveBeenCalled();
  switchBrainScope({ brainPath: '/team/other' });
  await recheckBrainAccess('passive');
  expect(recheck).toHaveBeenCalledOnce();
});
test('an ended account cannot leave brain admission held without a recheck', () => {
  const recheck = vi.fn(async () => {});
  fixture(recheck);
  reportBrainAccountChanged();
  holdBrainAdmission();
  expect(brainAdmissionAllowed()).toBe(true);
  expect(recheck).not.toHaveBeenCalled();
});
test('a recheck for an authorization change never joins a check that began before it, and later changes share the one that follows', async () => {
  const earlier = Promise.withResolvers<void>();
  const recheck = vi.fn<() => Promise<void>>();
  recheck.mockReturnValueOnce(earlier.promise).mockResolvedValue(undefined);
  fixture(recheck);
  const running = recheckBrainAccess();
  const changed = recheckBrainAccess('authorization-changed');
  const changedAgain = recheckBrainAccess('authorization-changed');
  expect(changed).not.toBe(running);
  expect(changedAgain).toBe(changed);
  expect(recheck).toHaveBeenCalledOnce();

  earlier.resolve();
  await changed;
  expect(recheck).toHaveBeenCalledTimes(2);

  await recheckBrainAccess('authorization-changed');
  expect(recheck).toHaveBeenCalledTimes(3);
});
test("after a brain switch, a recheck for an authorization change follows the new brain's running check, not the previous brain's", async () => {
  const previousCheck = Promise.withResolvers<void>();
  const nextCheck = Promise.withResolvers<void>();
  const recheck = vi.fn<() => Promise<void>>();
  recheck
    .mockReturnValueOnce(previousCheck.promise)
    .mockReturnValueOnce(nextCheck.promise)
    .mockResolvedValue(undefined);
  fixture(recheck);
  void recheckBrainAccess();
  const previousChange = recheckBrainAccess('authorization-changed');
  switchBrainScope({ brainPath: '/team/next' });
  void recheckBrainAccess();
  const nextChange = recheckBrainAccess('authorization-changed');
  expect(recheck).toHaveBeenCalledTimes(2);

  previousCheck.resolve();
  await previousChange;
  expect(recheck).toHaveBeenCalledTimes(2);
  nextCheck.resolve();
  await nextChange;
  expect(recheck).toHaveBeenCalledTimes(3);
});
test('a recheck for an authorization change still runs its own check when the check before it failed', async () => {
  const recheck = vi.fn<() => Promise<void>>();
  recheck.mockRejectedValueOnce(new Error('router reload failed')).mockResolvedValue(undefined);
  fixture(recheck);
  const failing = recheckBrainAccess();
  const changed = recheckBrainAccess('authorization-changed');
  await expect(failing).rejects.toThrow('router reload failed');
  await changed;
  expect(recheck).toHaveBeenCalledTimes(2);
  await recheckBrainAccess('authorization-changed');
  expect(recheck).toHaveBeenCalledTimes(3);
});
