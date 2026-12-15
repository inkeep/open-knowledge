import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

const brainId = parseCloudBrainId('0195ca00-0000-7000-8000-000000000001');
if (brainId === undefined) throw new Error('the fixture brain id was refused');
const TEAM_PLANS = { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId } as const;

const TOAST = "OpenKnowledge can't open a brain on this computer right now.";

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('the sign-in screen says in place that sign-in is not available while OpenKnowledge could not start, and Try again starts it', async () => {
  const startBackgroundProcess = vi.fn(async () => null);
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    answers: { signIn: async () => ({ kind: 'background-process-needs-you' }) },
    startBackgroundProcess,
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

  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByText(TOAST)).toBeVisible();
  expect(screen.getByText('Sign in to continue')).toBeVisible();

  act(() => window.endpoint.setBackgroundHostStatus('could-not-start'));
  expect(await screen.findByText("Sign-in isn't available right now")).toBeVisible();
  expect(screen.getByRole('heading', { name: "You're signed out" })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  await waitFor(() => expect(screen.queryByText(TOAST)).toBeNull());

  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(startBackgroundProcess).toHaveBeenCalledTimes(1);
  expect(window.bridge.requests.signIn).toHaveLength(1);

  act(() => window.endpoint.setBackgroundHostStatus('running'));
  expect(await screen.findByText('Sign in to continue')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeVisible();
});

test.each(['newer-host', 'unverified', 'shutdown-unconfirmed'] as const)(
  'while the status is %s, which Try again cannot change, the sign-in screen keeps Sign in and the lasting notice',
  async (status) => {
    const window = await openDesktopWindow({
      windowKind: 'main',
      startTarget: { kind: 'brain', brain: TEAM_PLANS },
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

    act(() => window.endpoint.setBackgroundHostStatus(status));
    expect(await screen.findByText(TOAST)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Report a problem' })).toBeVisible();
    expect(screen.getByText('Sign in to continue')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(screen.queryByText("Sign-in isn't available right now")).toBeNull();
  },
);
