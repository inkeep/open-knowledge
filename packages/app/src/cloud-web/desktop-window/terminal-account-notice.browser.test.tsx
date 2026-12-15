import { parseCloudBrainId, storageName } from '@inkeep/openknowledge-core/names';
import type { SignInAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window.test-helper';

const LINE = 'Terminal commands on this computer now use this account';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const TEAM_PLANS = {
  host: 'cloud',
  server: DESKTOP_CLOUD_SERVER,
  brainId: issued(parseCloudBrainId('0195ca00-0000-7000-8000-000000000001')),
} as const;

function noteForNextPage(): string | null {
  const note = storageName('ok-sign-in-terminal-account', { per: 'app' });
  return note === undefined ? null : window.sessionStorage.getItem(note);
}

afterEach(() => {
  cleanup();
  queryClient.clear();
  const note = storageName('ok-sign-in-terminal-account', { per: 'app' });
  if (note !== undefined) window.sessionStorage.removeItem(note);
});

async function signInFromSignedOutBrain(answer: SignInAnswer): Promise<void> {
  const answered = Promise.withResolvers<SignInAnswer>();
  await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    answers: { signIn: () => answered.promise },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.setBackgroundHostStatus('running');
    },
  });
  await screen.findByRole('heading', { name: "You're signed out" });
  const navigations = catchPageNavigations();
  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  answered.resolve(answer);
  await expect
    .poll(() => navigations.map((navigation) => navigation.navigationType))
    .toEqual(['reload']);
  cleanup();
  queryClient.clear();
}

async function land(): Promise<void> {
  const landed = await openDesktopWindow({
    windowKind: 'main',
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => false),
  });
  await landed.shownAt('/this-device/');
}

function afterTheMountsTimers(): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, 0));
}

test("a sign-in that replaced the terminal's sign-in of another account says so once, on the page the window lands on, until it is dismissed", async () => {
  await signInFromSignedOutBrain({ kind: 'signed-in', replacedOtherTerminalAccount: true });
  expect(noteForNextPage()).not.toBeNull();

  await land();
  const line = await screen.findByText(LINE);
  expect(line).toBeVisible();
  const notice = line.closest<HTMLElement>(
    '[data-slot="toast-viewport"] [data-slot="notice-card"]',
  );
  if (notice === null) throw new Error('the line is not shown in a toast');
  await userEvent.click(within(notice).getByRole('button', { name: 'Close toast' }));
  await expect.poll(() => screen.queryByText(LINE)).toBeNull();
  expect(noteForNextPage()).toBeNull();
  cleanup();
  queryClient.clear();

  await land();
  await afterTheMountsTimers();
  expect(screen.queryByText(LINE)).toBeNull();
});

test('closing the line from the keyboard, reached with nothing on the page focused, puts focus on the page content', async () => {
  await signInFromSignedOutBrain({ kind: 'signed-in', replacedOtherTerminalAccount: true });

  await land();
  const line = await screen.findByText(LINE);
  const notice = line.closest<HTMLElement>(
    '[data-slot="toast-viewport"] [data-slot="notice-card"]',
  );
  if (notice === null) throw new Error('the line is not shown in a toast');
  const close = within(notice).getByRole('button', { name: 'Close toast' });
  expect(close.closest('[data-slot="shell-content"]')).toBeNull();
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  expect(document.activeElement).toBe(document.body);
  close.focus();
  expect(document.activeElement).toBe(close);

  await userEvent.keyboard('{Enter}');

  await expect.poll(() => notice.isConnected).toBe(false);
  expect(document.activeElement?.closest('[data-slot="shell-content"]')).not.toBeNull();
});

test('a sign-in that replaced no terminal sign-in of another account shows nothing on the page the window lands on', async () => {
  await signInFromSignedOutBrain({ kind: 'signed-in', replacedOtherTerminalAccount: false });
  expect(noteForNextPage()).toBeNull();

  await land();
  await afterTheMountsTimers();
  expect(screen.queryByText(LINE)).toBeNull();
});
