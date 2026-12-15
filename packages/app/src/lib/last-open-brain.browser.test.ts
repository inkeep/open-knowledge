import { type CloudServer, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import {
  readLastOpenBrains,
  readLastWorkspace,
  rememberLastOpenBrain,
  rememberLastWorkspace,
} from './last-open-brain';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER: CloudServer = issued(parseCloudServer(location.origin));
const ENCODED_SERVER = encodeURIComponent(location.origin);
const scope = { accountId: 'usr_1a2b', workspaceId: 'wsp_9z8y' };
const LAST_OPEN_IN_WORKSPACE = `ok@${ENCODED_SERVER}/a/usr_1a2b/w/wsp_9z8y:last-open-v1`;
const LAST_PLACE_OF_ACCOUNT = `ok@${ENCODED_SERVER}/a/usr_1a2b:last-place-v1`;

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
});

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

test('the last brain opened in a workspace is kept for this tab and this browser under the workspace name', () => {
  rememberLastOpenBrain(scope, 'brn_4c5d');

  expect(Object.keys(sessionStorage)).toEqual([LAST_OPEN_IN_WORKSPACE]);
  expect(Object.keys(localStorage)).toEqual([LAST_OPEN_IN_WORKSPACE]);
  expect(sessionStorage.getItem(LAST_OPEN_IN_WORKSPACE)).toBe('brn_4c5d');
  expect(localStorage.getItem(LAST_OPEN_IN_WORKSPACE)).toBe('brn_4c5d');
  expect(readLastOpenBrains(scope)).toEqual({ tab: 'brn_4c5d', browser: 'brn_4c5d' });
});

test("the account's last place is kept in this browser under the account name", () => {
  rememberLastWorkspace(scope.accountId, scope.workspaceId);

  expect(Object.keys(localStorage)).toEqual([LAST_PLACE_OF_ACCOUNT]);
  expect(localStorage.getItem(LAST_PLACE_OF_ACCOUNT)).toBe('wsp_9z8y');
  expect(Object.keys(sessionStorage)).toEqual([]);
  expect(readLastWorkspace(scope.accountId)).toBe('wsp_9z8y');
});

test("another account's records, including one whose id begins with this account's, are not read", () => {
  rememberLastOpenBrain({ accountId: 'usr_12', workspaceId: 'wsp_9z8y' }, 'brn_other');
  rememberLastWorkspace('usr_12', 'wsp_other');

  expect(readLastOpenBrains({ accountId: 'usr_12', workspaceId: 'wsp_9z8y' })).toEqual({
    tab: 'brn_other',
    browser: 'brn_other',
  });
  expect(readLastWorkspace('usr_12')).toBe('wsp_other');
  expect(readLastOpenBrains({ accountId: 'usr_1', workspaceId: 'wsp_9z8y' })).toEqual({
    tab: null,
    browser: null,
  });
  expect(readLastWorkspace('usr_1')).toBeNull();
});

test("another workspace's last brain, including one whose id begins with this workspace's, is not read", () => {
  rememberLastOpenBrain({ accountId: 'usr_1a2b', workspaceId: 'wsp_12' }, 'brn_other');

  expect(readLastOpenBrains({ accountId: 'usr_1a2b', workspaceId: 'wsp_12' }).browser).toBe(
    'brn_other',
  );
  expect(readLastOpenBrains({ accountId: 'usr_1a2b', workspaceId: 'wsp_1' })).toEqual({
    tab: null,
    browser: null,
  });
});

test('nothing stored reads as no last open brain and no last place', () => {
  expect(readLastOpenBrains(scope)).toEqual({ tab: null, browser: null });
  expect(readLastWorkspace(scope.accountId)).toBeNull();
});
