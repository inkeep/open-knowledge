import { render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { followPendingBrain } from '@/components/launcher/pending-brain-follower';
import { recheckBrainAccess } from '@/lib/brain-admission';
import {
  discardPendingBrain,
  markPendingBrainReady,
  recordAcceptedBrain,
} from '@/lib/pending-brain-record';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import {
  type PendingBrainServerRead,
  pendingBrainAccess,
  type SettingUpPendingBrain,
} from './brain-access';
import { PendingBrainReadiness } from './PendingBrainReadiness';
import { installShellClients } from './shell-data';
import { SETTING_UP_POLL_AFTER_FAILURE_MS, SETTING_UP_POLL_MS } from './workspace-home-state';

let leaveCloudWebPage: () => void = () => {};

beforeEach(() => {
  leaveCloudWebPage = enterCloudWebPage();
});

afterEach(() => {
  leaveCloudWebPage();
});

vi.mock('@/lib/brain-admission', () => ({
  recheckBrainAccess: vi.fn(() => Promise.resolve()),
}));
vi.mock('@/components/launcher/pending-brain-follower', () => ({
  followPendingBrain: vi.fn(),
}));

const account = { userId: 'creator', name: 'Creator', email: 'creator@example.test', image: null };
const identity = {
  brainId: '11111111-2222-4333-8444-555555555555',
  workspaceId: '33333333-2222-4333-8444-555555555555',
  workspaceAlias: 'team',
  alias: 'roadmap',
  name: 'Roadmap',
  description: '',
  createdAt: Date.now(),
  audience: 'team',
};
const unmounts: (() => void)[] = [];
let followed: PromiseWithResolvers<'succeeded' | 'failed' | 'unsettled'>;

function readiness(record: SettingUpPendingBrain, serverRead: PendingBrainServerRead = 'skipped') {
  const view = render(
    <PendingBrainReadiness access={pendingBrainAccess(record, account, serverRead)} />,
  );
  unmounts.push(() => view.unmount());
  return view;
}

const rechecks = () => vi.mocked(recheckBrainAccess).mock.calls.length;

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  followed = Promise.withResolvers();
  vi.mocked(followPendingBrain).mockReset();
  vi.mocked(followPendingBrain).mockReturnValue(followed.promise);
  vi.mocked(recheckBrainAccess).mockClear();
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  vi.useRealTimers();
  localStorage.clear();
});

test('keeps rechecking access while the view is pending, also after the Brain’s record is removed', async () => {
  recordAcceptedBrain(account.userId, identity);
  readiness({ ...identity, phase: 'accepted', wroteAt: null });

  await vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS);
  expect(rechecks()).toBe(1);

  discardPendingBrain(account.userId, identity.brainId);
  await vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS);
  expect(rechecks()).toBe(2);
  await vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS);
  expect(rechecks()).toBe(3);
});

test('keeps rechecking when a recheck leaves the presented access unchanged', async () => {
  recordAcceptedBrain(account.userId, identity);
  markPendingBrainReady(account.userId, identity.brainId);
  readiness({ ...identity, phase: 'ready', wroteAt: null }, 'answered');

  for (const expected of [1, 2, 3]) {
    await vi.advanceTimersByTimeAsync(SETTING_UP_POLL_MS);
    expect(rechecks()).toBe(expected);
  }
});

test('waits the longer interval after a server read that failed', async () => {
  recordAcceptedBrain(account.userId, identity);
  markPendingBrainReady(account.userId, identity.brainId);
  readiness({ ...identity, phase: 'ready', wroteAt: null }, 'failed');

  await vi.advanceTimersByTimeAsync(SETTING_UP_POLL_AFTER_FAILURE_MS - 1);
  expect(rechecks()).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(rechecks()).toBe(1);
});

test('a follower that ends without settling the setup leads to a recheck at once', async () => {
  recordAcceptedBrain(account.userId, identity);
  readiness({ ...identity, phase: 'accepted', wroteAt: null });
  expect(followPendingBrain).toHaveBeenCalledTimes(1);

  followed.resolve('unsettled');
  await vi.advanceTimersByTimeAsync(0);

  expect(rechecks()).toBe(1);
});

test('follows the creation only for a record still accepted', async () => {
  recordAcceptedBrain(account.userId, identity);
  markPendingBrainReady(account.userId, identity.brainId);
  readiness({ ...identity, phase: 'ready', wroteAt: null });

  await vi.advanceTimersByTimeAsync(0);

  expect(followPendingBrain).not.toHaveBeenCalled();
});
