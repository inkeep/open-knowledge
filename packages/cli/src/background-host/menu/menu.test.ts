import { expect, test, vi } from 'vitest';
import type { CloudSnapshot } from '../../mcp/brain/federated-brains.ts';
import type { CloudReachCheck } from '../auth/host-auth.ts';
import { createCloudMenu } from './menu.ts';
import {
  CLOUD_MENU_REFRESH_MS,
  CLOUD_MENU_RETRY_MS,
  type CloudAccountStatus,
} from './menu-state.ts';

const OPEN = { menuOpen: true };
const PUSHED = { menuOpen: false };

const BRAIN = {
  backendId: 'b-1',
  project: { id: 'cloud:acme/handbook', scope: 'acme', name: 'handbook' },
};

function harness(initial: { listed: CloudSnapshot; account: CloudAccountStatus }) {
  let listed = initial.listed;
  let nextListed = initial.listed;
  let accountStatus = initial.account;
  let accountListener = () => {};
  let clock = 1_000_000;
  const changed = vi.fn();
  const log = vi.fn();
  const status = vi.fn(async (): Promise<CloudAccountStatus> => accountStatus);
  let cloudReachable = true;
  const reachable = vi.fn(
    async (): Promise<CloudReachCheck> =>
      cloudReachable
        ? { reachable: true }
        : { reachable: false, host: 'cloud.example', failure: 'ECONNREFUSED' },
  );
  const list = vi.fn(async () => {
    listed = nextListed;
    return [];
  });
  const menu = createCloudMenu({
    brains: { list, snapshot: () => listed },
    account: {
      origin: () => 'https://cloud.example',
      status,
      reachable,
      onChange: (listener) => {
        accountListener = listener;
      },
    },
    changed,
    log,
    now: () => clock,
  });
  return {
    menu,
    list,
    changed,
    log,
    status,
    reachable,
    setAccount: (status: CloudAccountStatus) => {
      accountStatus = status;
    },
    setCloudReachable: (value: boolean) => {
      cloudReachable = value;
    },
    setNextList: (snapshot: CloudSnapshot) => {
      nextListed = snapshot;
    },
    fireAccountChange: () => accountListener(),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const signedOutList: CloudSnapshot = {
  reach: 'signed-out',
  listedAt: null,
  origin: null,
  brains: [],
};
const onlineList: CloudSnapshot = {
  reach: 'online',
  listedAt: 1_000_000,
  origin: 'https://cloud.example',
  brains: [BRAIN],
};

test('a signed-out list is relisted as soon as a menu render sees the account signed in, with no account event, within the 30 s account recheck', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-out' });
  expect(h.menu.snapshot(OPEN)?.reach).toBe('signed-out');
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  expect(h.list).toHaveBeenCalledTimes(1);

  h.setAccount('signed-in');
  h.setNextList(onlineList);
  h.advance(CLOUD_MENU_RETRY_MS + 1_000);
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.list).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.reach).toBe('online'));
  expect(h.menu.snapshot(OPEN)?.brains).toEqual([BRAIN]);
});

test('an account event alone brings the menu in line with the account', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-out' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  h.changed.mockClear();

  h.setAccount('signed-in');
  h.setNextList(onlineList);
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.reach).toBe('online'));
});

test('a signed-in account never shows the stale signed-out list while the relist runs', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-in' });
  h.list.mockImplementation(() => new Promise(() => undefined));
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  expect(h.menu.snapshot(OPEN)).toMatchObject({ reach: 'unknown', accountSignedOut: false });
});

test('signing out shows "not signed in" and no brains at once, even with a fresh online list', async () => {
  const h = harness({ listed: onlineList, account: 'signed-in' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  expect(h.menu.snapshot(OPEN)?.reach).toBe('online');

  h.setAccount('signed-out');
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.reach).toBe('signed-out'));
  expect(h.menu.snapshot(OPEN)?.brains).toEqual([]);
});

test('signed out while the list cannot reach Cloud reads offline, since signing in needs the network, and still shows no brains', async () => {
  const h = harness({ listed: onlineList, account: 'signed-in' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());

  h.setAccount('signed-out');
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.reach).toBe('signed-out'));

  h.setNextList({ ...onlineList, reach: 'offline' });
  h.advance(CLOUD_MENU_RETRY_MS + 1_000);
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.list).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.reach).toBe('offline'));
  expect(h.menu.snapshot(PUSHED)).toMatchObject({ brains: [], accountSignedOut: true });
});

test('signed out, a menu open checks Cloud reach at most every 30 s and reads offline while Cloud cannot be reached; a view without an open never checks', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-out' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  expect(h.menu.snapshot(PUSHED)?.reach).toBe('signed-out');
  expect(h.reachable).not.toHaveBeenCalled();

  h.setCloudReachable(false);
  h.changed.mockClear();
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.reach).toBe('offline'));
  expect(h.reachable).toHaveBeenCalledTimes(1);
  expect(h.changed).toHaveBeenCalledTimes(1);
  expect(h.menu.snapshot(PUSHED)?.brains).toEqual([]);
  expect(h.log).toHaveBeenCalledWith(
    'cloud reach while signed out: offline (cloud.example: ECONNREFUSED)',
  );

  h.setCloudReachable(true);
  for (let view = 0; view < 3; view++) h.menu.snapshot(PUSHED);
  h.menu.snapshot(OPEN);
  h.advance(CLOUD_MENU_RETRY_MS + 1_000);
  h.menu.snapshot(PUSHED);
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.reachable).toHaveBeenCalledTimes(1);
  expect(h.menu.snapshot(PUSHED)?.reach).toBe('offline');

  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.reach).toBe('signed-out'));
  expect(h.reachable).toHaveBeenCalledTimes(2);
  expect(h.changed).toHaveBeenCalledTimes(2);
});

test('signed out, a reach check that fails for a reason other than the network is logged and keeps the reading it had', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-out' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  h.setCloudReachable(false);
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.reach).toBe('offline'));
  h.changed.mockClear();

  h.reachable.mockRejectedValueOnce(new TypeError('Invalid URL'));
  h.advance(CLOUD_MENU_RETRY_MS + 1_000);
  h.menu.snapshot(OPEN);
  await vi.waitFor(() =>
    expect(h.log).toHaveBeenCalledWith('cloud reach check failed: Invalid URL'),
  );
  expect(h.reachable).toHaveBeenCalledTimes(2);
  expect(h.menu.snapshot(PUSHED)?.reach).toBe('offline');
  expect(h.changed).not.toHaveBeenCalled();
});

test('a reach check started before the account signed in and out again does not decide the menu, and the new sign-out checks on its own', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-out' });
  const first = Promise.withResolvers<CloudReachCheck>();
  h.reachable.mockImplementationOnce(() => first.promise);
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.reachable).toHaveBeenCalledTimes(1));

  h.setAccount('signed-in');
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.accountSignedOut).toBe(false));
  h.setAccount('signed-out');
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.accountSignedOut).toBe(true));
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.reachable).toHaveBeenCalledTimes(2));

  first.resolve({ reachable: false, host: 'cloud.example', failure: 'ECONNREFUSED' });
  await vi.waitFor(() =>
    expect(h.log).toHaveBeenCalledWith(
      expect.stringContaining(
        '"trigger":"reach-checked","state":"signed-out","refusal":"stale-check"',
      ),
    ),
  );
  expect(h.menu.snapshot(PUSHED)?.reach).toBe('signed-out');
});

test('a reach check that failed before the account signed in and out again is logged with its cause, and the new sign-out still takes its own answer', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-out' });
  const first = Promise.withResolvers<CloudReachCheck>();
  const second = Promise.withResolvers<CloudReachCheck>();
  h.reachable.mockImplementationOnce(() => first.promise);
  h.reachable.mockImplementationOnce(() => second.promise);
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.reachable).toHaveBeenCalledTimes(1));

  h.setAccount('signed-in');
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.accountSignedOut).toBe(false));
  h.setAccount('signed-out');
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.accountSignedOut).toBe(true));
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.reachable).toHaveBeenCalledTimes(2));

  first.reject(new TypeError('Invalid URL'));
  await vi.waitFor(() =>
    expect(h.log).toHaveBeenCalledWith(
      expect.stringContaining(
        '"trigger":"reach-check-failed","state":"signed-out","refusal":"stale-check","cause":"Invalid URL"',
      ),
    ),
  );
  second.resolve({ reachable: false, host: 'cloud.example', failure: 'ECONNREFUSED' });
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.reach).toBe('offline'));
});

test('an account change forgets a signed-out offline reading, and a signed-in account never checks reach on a menu open', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-out' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  h.setCloudReachable(false);
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.reach).toBe('offline'));

  h.setAccount('signed-in');
  h.setNextList(onlineList);
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.reach).toBe('online'));
  h.advance(CLOUD_MENU_RETRY_MS + 1_000);
  h.menu.snapshot(OPEN);
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.reachable).toHaveBeenCalledTimes(1);

  h.setAccount('signed-out');
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.reach).toBe('signed-out'));
});

test('a menu that opens 30 s after a settled online list relists it, so going offline shows by the next open', async () => {
  const h = harness({ listed: onlineList, account: 'signed-in' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  h.advance(CLOUD_MENU_RETRY_MS - 1_000);
  h.menu.snapshot(OPEN);
  expect(h.list).not.toHaveBeenCalled();
  h.advance(2_000);
  h.menu.snapshot(OPEN);
  expect(h.list).toHaveBeenCalledTimes(1);
});

test('a menu opened again inside the refresh interval, with the account still signed in, starts no list and pushes nothing', async () => {
  const h = harness({ listed: onlineList, account: 'signed-in' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalledTimes(1));
  h.advance(1_000);
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(2));
  await new Promise((resolve) => setImmediate(resolve));
  expect(h.list).not.toHaveBeenCalled();
  expect(h.changed).toHaveBeenCalledTimes(1);
});

test('a view requested without a menu open serves the cached list and reads nothing, however stale', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-in' });
  h.advance(CLOUD_MENU_REFRESH_MS * 3);
  expect(h.menu.snapshot(PUSHED)?.reach).toBe('signed-out');
  expect(h.menu.snapshot(PUSHED)?.brains).toEqual([]);
  await Promise.resolve();
  expect(h.status).not.toHaveBeenCalled();
  expect(h.list).not.toHaveBeenCalled();

  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(h.list).toHaveBeenCalled());
});

test('an account event still reads the account and relists on sign-in with no menu open', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-out' });
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.reach).toBe('signed-out'));
  expect(h.list).not.toHaveBeenCalled();

  h.setAccount('signed-in');
  h.setNextList(onlineList);
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.list).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.reach).toBe('online'));
});

const otherBrain = {
  backendId: 'b-2',
  brain: { id: 'cloud:other/notes', scope: 'other', name: 'notes' },
};

test('signing back in relists even when the cached list still reads online from before sign-out', async () => {
  const h = harness({ listed: onlineList, account: 'signed-in' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());
  h.setAccount('signed-out');
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.reach).toBe('signed-out'));
  expect(h.list).not.toHaveBeenCalled();

  h.setAccount('signed-in');
  h.setNextList({ ...onlineList, brains: [otherBrain] });
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.list).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.brains).toEqual([otherBrain]));
});

test('menu renders read a signed-out account at most once per 30 s and one read at a time, while account events read at once', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-out' });
  let release = () => {};
  h.status.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve('signed-out');
      }),
  );
  for (let i = 0; i < 5; i++) h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(1));
  release();
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalled());

  for (let i = 0; i < 5; i++) h.menu.snapshot(OPEN);
  expect(h.status).toHaveBeenCalledTimes(1);

  h.fireAccountChange();
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(2));

  h.advance(CLOUD_MENU_RETRY_MS + 1_000);
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(3));
});

test('an account event during a read is read again after it, so the later change is not lost', async () => {
  const h = harness({ listed: signedOutList, account: 'signed-out' });
  let release = () => {};
  h.status.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () => resolve('signed-out');
      }),
  );
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(1));
  h.setAccount('signed-in');
  h.setNextList(onlineList);
  h.fireAccountChange();
  h.fireAccountChange();
  release();
  await vi.waitFor(() => expect(h.list).toHaveBeenCalledTimes(2));
  expect(h.status).toHaveBeenCalledTimes(2);
  expect(h.menu.snapshot(OPEN)?.reach).toBe('online');
});

test('an unreadable account status falls back to unknown, like the app, and logs once', async () => {
  const h = harness({ listed: onlineList, account: 'signed-out' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.reach).toBe('signed-out'));
  h.changed.mockClear();

  h.status.mockRejectedValue(new Error('pointer resource is not a URL'));
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.reach).toBe('online'));
  expect(h.changed).toHaveBeenCalledTimes(1);
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(3));
  expect(unreadableLines(h.log)).toHaveLength(1);
});

test('a signed-in account with a signed-out list relists every 30 s; a signed-out account waits five minutes', async () => {
  const stale = harness({ listed: signedOutList, account: 'signed-in' });
  stale.list.mockImplementation(async () => []);
  stale.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(stale.changed).toHaveBeenCalled());
  const staleCalls = stale.list.mock.calls.length;
  stale.advance(CLOUD_MENU_RETRY_MS + 1_000);
  stale.menu.snapshot(OPEN);
  expect(stale.list.mock.calls.length).toBe(staleCalls + 1);

  const out = harness({ listed: signedOutList, account: 'signed-out' });
  out.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(out.changed).toHaveBeenCalled());
  expect(out.list).toHaveBeenCalledTimes(1);
  out.advance(CLOUD_MENU_RETRY_MS + 1_000);
  out.menu.snapshot(OPEN);
  expect(out.list).toHaveBeenCalledTimes(1);
  out.advance(CLOUD_MENU_REFRESH_MS);
  out.menu.snapshot(OPEN);
  expect(out.list).toHaveBeenCalledTimes(2);
});

const unreadableLines = (log: { mock: { calls: unknown[][] } }) =>
  log.mock.calls.filter(([line]) => String(line).startsWith('cloud account status unreadable'));

test('an account read that fails from host start logs once, and logs again after a good read re-arms it', async () => {
  const h = harness({ listed: onlineList, account: 'signed-in' });
  h.status.mockRejectedValue(new Error('keyring locked'));
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(unreadableLines(h.log)).toHaveLength(1));
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(2));
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(3));
  expect(unreadableLines(h.log)).toHaveLength(1);

  h.status.mockResolvedValueOnce('signed-in');
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(4));
  h.fireAccountChange();
  await vi.waitFor(() => expect(unreadableLines(h.log)).toHaveLength(2));
});

test('signing back in through an unknown status still relists the cached list', async () => {
  const h = harness({ listed: onlineList, account: 'signed-out' });
  h.menu.snapshot(OPEN);
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.reach).toBe('signed-out'));
  h.status.mockRejectedValueOnce(new Error('keyring locked'));
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.status).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.reach).toBe('online'));
  expect(h.list).not.toHaveBeenCalled();

  h.setAccount('signed-in');
  h.setNextList({ ...onlineList, brains: [otherBrain] });
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.list).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(h.menu.snapshot(OPEN)?.brains).toEqual([otherBrain]));
});

test('an account event that reads signed in again, as when the account moves to another Cloud, relists with no menu open', async () => {
  const h = harness({ listed: onlineList, account: 'signed-in' });
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.list).toHaveBeenCalledTimes(1));
  h.setNextList({ ...onlineList, origin: 'https://other.example', brains: [otherBrain] });
  h.fireAccountChange();
  await vi.waitFor(() => expect(h.list).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(h.menu.snapshot(PUSHED)?.brains).toEqual([otherBrain]));
});
