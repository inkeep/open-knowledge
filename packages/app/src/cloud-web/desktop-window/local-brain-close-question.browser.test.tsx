import type {
  CloudCloseBlocked,
  CloudCloseDecision,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { LocalListedBrain } from '@inkeep/openknowledge-core/local-api';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

afterEach(() => {
  resetLeaveRequestsForTests();
  cleanup();
  queryClient.clear();
});

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const TEAM_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const TEAM = { host: 'device', brainId: issued(parseDeviceBrainId(TEAM_ID)) } as const;
const LISTED_TEAM: LocalListedBrain = {
  id: TEAM_ID,
  name: 'Team Wiki',
  description: '',
  lastOpenedAt: null,
  createdAt: null,
  folder: '/Users/ada/Documents/team-wiki',
  availability: { kind: 'available' },
};

function teamWikiOnThisComputer(endpoint: LocalEndpointStandIn): void {
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_out',
    cloudOrigin: DESKTOP_CLOUD_SERVER,
  }));
  endpoint.answerLocal('brains.list', () => ({ items: [LISTED_TEAM], nextCursor: null }));
}

async function openTeamWiki() {
  const listeners = new Set<(event: CloudCloseBlocked) => void>();
  const decisions: CloudCloseDecision[] = [];
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: TEAM },
    prepare: teamWikiOnThisComputer,
    cloudClose: {
      onCloseBlocked: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      decideClose: async ({ decision }) => {
        decisions.push(decision);
        return { ok: true };
      },
    },
  });
  await opened.shownAt(`/this-device/${TEAM_ID}/`);
  const mainAsks = (blocked: CloudCloseBlocked) =>
    act(() => {
      for (const listener of listeners) listener(blocked);
    });
  return { decisions, mainAsks };
}

test('a window showing a brain on this computer asks before closing over unfinished work, and Leave anyway tells main to close', async () => {
  const { decisions, mainAsks } = await openTeamWiki();

  mainAsks({ trigger: 'close' });

  const dialog = await screen.findByRole('alertdialog', { name: 'Close this window?' });
  expect(dialog.textContent).toContain(
    "Uploads, comments, new pages or a bug report in this window aren't finished.",
  );
  await userEvent.click(within(dialog).getByRole('button', { name: 'Leave anyway' }));
  await waitFor(() => expect(decisions).toEqual(['leave']));
});

test('a window showing a brain on this computer asks before quitting, and Stay tells main to stay', async () => {
  const { decisions, mainAsks } = await openTeamWiki();

  mainAsks({ trigger: 'quit' });

  const dialog = await screen.findByRole('alertdialog', { name: 'Quit OpenKnowledge?' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Stay' }));
  await waitFor(() => expect(decisions).toEqual(['stay']));
});

test('a held navigation in a window showing a brain on this computer asks the leave question', async () => {
  const { decisions, mainAsks } = await openTeamWiki();

  mainAsks({ trigger: 'navigate', replayedBy: 'main' });

  const question = await screen.findByText('Leave this page?');
  const asked = question.closest<HTMLElement>(
    '[data-testid="sync-status-leave-request"], [data-testid="leave-request-dialog"]',
  );
  if (asked === null) throw new Error('The leave question is not on a card or a dialog.');
  await userEvent.click(within(asked).getByRole('button', { name: 'Stay' }));
  await waitFor(() => expect(decisions).toEqual(['stay']));
});
