import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

const brainId = parseCloudBrainId('0195ca00-0000-7000-8000-000000000001');
if (brainId === undefined) throw new Error('the fixture brain id was refused');
const TEAM_PLANS = { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId } as const;

const NOTICE = "OpenKnowledge can't open a brain on this computer right now.";

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('a Cloud brain opened while OpenKnowledge could not start lands on the page that says so in place, with no lasting notice, and leaves it once OpenKnowledge runs', async () => {
  const window = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM_PLANS },
    answers: { signIn: async () => ({ kind: 'background-process-needs-you' }) },
    prepare: (endpoint) => {
      endpoint.answerLocal('account.get', () => ({
        kind: 'signed_out',
        cloudOrigin: DESKTOP_CLOUD_SERVER,
      }));
      endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
      endpoint.setBackgroundHostStatus('could-not-start');
    },
  });

  const heading = await screen.findByRole('heading', {
    name: "Can't open a brain on this computer right now",
  });
  const shown = within(screen.getByRole('main'));
  expect(shown.getByRole('alert')).toContainElement(heading);
  expect(shown.getByRole('button', { name: 'Try again' })).toBeVisible();
  expect(shown.getByRole('button', { name: 'Report a problem' })).toBeVisible();
  expect(screen.queryByText("Your account couldn't be loaded.")).toBeNull();
  await waitFor(() => expect(screen.queryByText(NOTICE)).toBeNull());

  act(() => window.endpoint.setBackgroundHostStatus('running'));
  expect(await screen.findByRole('heading', { name: "You're signed out" })).toBeVisible();
  expect(
    screen.queryByRole('heading', { name: "Can't open a brain on this computer right now" }),
  ).toBeNull();

  await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(await screen.findByText(NOTICE)).toBeVisible();
  await waitFor(() => expect(window.bridge.requests.signIn).toHaveLength(1));
});
