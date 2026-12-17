import { type CloudServer, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import {
  dismissWorkspaceStorageNotice,
  resetWorkspaceStorageNoticeForTests,
  useUndismissedWorkspaceStorageNotice,
  type WorkspaceStorageOver,
  type WorkspaceStorageReading,
  workspaceStorageReading,
} from './workspace-storage-notice';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER: CloudServer = issued(parseCloudServer(location.origin));
const ENCODED_SERVER = encodeURIComponent(location.origin);
const DISMISSED_IN_WSP_9Z8Y = `ok@${ENCODED_SERVER}/a/usr_1a2b/w/wsp_9z8y:workspace-storage-notice-dismissed-v1`;
const DISMISSED_BY_USR_1 = `ok@${ENCODED_SERVER}/a/usr_1/w/wsp_9z8y:workspace-storage-notice-dismissed-v1`;

const GB = 1_000_000_000;

function over(accountId: string, workspaceId: string): WorkspaceStorageOver {
  const reading = workspaceStorageReading(accountId, {
    workspaceId,
    documentStorage: { usedBytes: 3 * GB, limitBytes: 2 * GB, status: 'over' },
    assetStorage: { usedBytes: GB, limitBytes: 10 * GB, status: 'within' },
  });
  if (reading.status !== 'over') throw new Error('the fixture reading is not over its limits');
  return reading;
}

function within(accountId: string, workspaceId: string): WorkspaceStorageReading {
  return workspaceStorageReading(accountId, {
    workspaceId,
    documentStorage: { usedBytes: GB, limitBytes: 2 * GB, status: 'within' },
    assetStorage: { usedBytes: GB, limitBytes: 10 * GB, status: 'within' },
  });
}

function shownNotice(reading: WorkspaceStorageReading) {
  return renderHook(
    (shown: WorkspaceStorageReading) => useUndismissedWorkspaceStorageNotice(shown),
    {
      initialProps: reading,
    },
  );
}

const frames: HTMLIFrameElement[] = [];

function anotherWindow(): Window {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  frames.push(frame);
  const view = frame.contentWindow;
  if (view === null) throw new Error('the second window did not open');
  return view;
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
});

afterEach(() => {
  cleanup();
  for (const frame of frames.splice(0)) frame.remove();
  localStorage.clear();
  resetWorkspaceStorageNoticeForTests();
});

describe('a dismissed workspace storage notice', () => {
  test("is kept under the workspace's name, and stays dismissed after the page forgets it", () => {
    const reading = over('usr_1a2b', 'wsp_9z8y');
    act(() => dismissWorkspaceStorageNotice(reading));

    expect(Object.keys(localStorage)).toEqual([DISMISSED_IN_WSP_9Z8Y]);
    resetWorkspaceStorageNoticeForTests();
    expect(shownNotice(reading).result.current).toBeNull();
  });

  test("stays shown to an account whose id another dismissing account's id begins with", () => {
    act(() => dismissWorkspaceStorageNotice(over('usr_12', 'wsp_9z8y')));
    resetWorkspaceStorageNoticeForTests();

    expect(shownNotice(over('usr_12', 'wsp_9z8y')).result.current).toBeNull();
    expect(shownNotice(over('usr_1', 'wsp_9z8y')).result.current).toEqual(
      over('usr_1', 'wsp_9z8y'),
    );
  });

  test("stays shown in a workspace whose id another dismissed workspace's id begins with", () => {
    act(() => dismissWorkspaceStorageNotice(over('usr_1a2b', 'wsp_12')));
    resetWorkspaceStorageNoticeForTests();

    expect(shownNotice(over('usr_1a2b', 'wsp_12')).result.current).toBeNull();
    expect(shownNotice(over('usr_1a2b', 'wsp_1')).result.current).toEqual(
      over('usr_1a2b', 'wsp_1'),
    );
  });

  test('is forgotten once the workspace is back within its limits', () => {
    act(() => dismissWorkspaceStorageNotice(over('usr_1a2b', 'wsp_9z8y')));
    const notice = shownNotice(within('usr_1a2b', 'wsp_9z8y'));

    expect(notice.result.current).toBeNull();
    expect(localStorage.getItem(DISMISSED_IN_WSP_9Z8Y)).toBeNull();
    notice.rerender(over('usr_1a2b', 'wsp_9z8y'));
    expect(notice.result.current).toEqual(over('usr_1a2b', 'wsp_9z8y'));
  });

  test('follows a dismissal another window makes or forgets for the shown account and workspace', async () => {
    const reading = over('usr_1', 'wsp_9z8y');
    const notice = shownNotice(reading);
    expect(notice.result.current).toEqual(reading);
    act(() => dismissWorkspaceStorageNotice(reading));
    const signature = localStorage.getItem(DISMISSED_BY_USR_1);
    if (signature === null) throw new Error('the dismissal was not stored');
    localStorage.removeItem(DISMISSED_BY_USR_1);
    act(() => resetWorkspaceStorageNoticeForTests());
    expect(notice.result.current).toEqual(reading);
    const other = anotherWindow();

    other.localStorage.setItem(DISMISSED_BY_USR_1, signature);
    await waitFor(() => expect(notice.result.current).toBeNull());
    other.localStorage.removeItem(DISMISSED_BY_USR_1);
    await waitFor(() => expect(notice.result.current).toEqual(reading));
  });
});
