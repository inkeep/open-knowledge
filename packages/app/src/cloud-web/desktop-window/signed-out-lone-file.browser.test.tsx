import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { hasAccountSessionEnded } from '@/lib/brain-session-ended';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { resetPageAccountForTests } from '@/lib/page-account';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import {
  BRAIN_SERVER,
  documentConnections,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

beforeEach(serveBrainToThePage);

afterEach(() => {
  cleanup();
  queryClient.clear();
  resetPageAccountForTests();
});

const LONE_FILE = {
  origin: BRAIN_SERVER,
  documentName: 'note',
  fileName: 'note.md',
  path: '/Users/ada/note.md',
};

test("with nobody signed in, a lone file's window connects to the file's document", async () => {
  await openDesktopWindow({
    windowKind: 'lone-file',
    loneFileSession: LONE_FILE,
    prepare: signedOutThisComputer,
  });

  await expect.poll(hasAccountSessionEnded).toBe(true);
  await expect.poll(documentConnections).not.toEqual([]);
});

test("a lone file's window opened with nobody signed in does not load again when an account signs in elsewhere", async () => {
  const computer = { signedIn: false };
  const { endpoint } = await openDesktopWindow({
    windowKind: 'lone-file',
    loneFileSession: LONE_FILE,
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint);
      endpoint.answerLocal('account.get', () =>
        computer.signedIn
          ? {
              kind: 'signed_in',
              cloudOrigin: DESKTOP_CLOUD_SERVER,
              accountId: 'usr_ada',
              email: null,
              saved: true,
            }
          : { kind: 'signed_out', cloudOrigin: DESKTOP_CLOUD_SERVER },
      );
    },
  });
  await expect.poll(hasAccountSessionEnded).toBe(true);
  await expect.poll(documentConnections).not.toEqual([]);
  const navigations = catchPageNavigations();

  computer.signedIn = true;
  endpoint.sendEvent('account');
  await expect
    .poll(() => queryClient.getQueryState(SIGNED_IN_SESSION_KEY))
    .toMatchObject({
      status: 'success',
      fetchStatus: 'idle',
      data: { status: 'signed-in', account: { accountId: 'usr_ada' } },
    });
  await act(async () => {});

  expect(navigations).toEqual([]);
});

test.each(['standard', 'cloud'] as const)(
  'the lone-file shortcut and palette with the %s launcher ask a main window to open Settings',
  async (mcpLauncher) => {
    const dispatch = vi.fn(async () => undefined);
    const opened = await openDesktopWindow({
      windowKind: 'lone-file',
      loneFileSession: LONE_FILE,
      answers: { recentBrains: () => [] },
      members: { menu: { dispatch } },
      beforeStart: () =>
        Object.defineProperty(window.okDesktop?.config, 'mcpLauncher', { value: mcpLauncher }),
      prepare: signedOutThisComputer,
    });
    await opened.shownAt('/lone_file');
    await expect.poll(documentConnections).not.toEqual([]);
    await userEvent.keyboard('{ControlOrMeta>},{/ControlOrMeta}');
    expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'open-settings' });
    dispatch.mockClear();
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    await userEvent.click(await screen.findByTestId('command-palette-settings'));
    expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'open-settings' });
    expect(opened.router.state.location.pathname).toBe('/lone_file');
  },
);
