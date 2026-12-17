import type {
  CloudFolderRecoveryState,
  CloudFolderStuckDoc,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen } from '@testing-library/react';
import { afterEach, assert, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  activityRow,
  BRAIN_URL,
  folderState,
  installDesktop,
  renderFolderSync,
  stuckDoc,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';

const WAITING_FILE = 'notes/itinerary.md';
const RETRYING_FILE = 'notes/checklist.md';
const FOLDER_SYNC_BUTTON = /^Folder sync\b/i;
const WAITING_STATUS = /\b(?:wait(?:ing)?|capacity|open[- ](?:documents?|pages?))\b/i;
const CAPACITY_REASON =
  /\b(?:capacity|open[- ](?:documents?|pages?)|(?:documents?|pages?) (?:can|are) open)\b/i;
const REPAIR_STATUS = /\b(?:fix(?:ing)?|repair(?:ing)?) (?:\d+ )?files?\b/i;
const ATTEMPT_CEILING = /\b(?:attempt|retry)\s+\d+\s*(?:of|\/)\s*\d+\b/i;

function scheduledRetry(): CloudFolderRecoveryState {
  return {
    lifecycle: 'scheduled',
    stage: 'ordinary',
    stop: null,
    identityUncertain: false,
    maxAttempts: 6,
    deadlineAt: Date.now() + 900_000,
  };
}

function boundedRetry(): CloudFolderStuckDoc {
  return stuckDoc({
    incidentId: 'network-retry',
    documentPath: RETRYING_FILE,
    relPath: RETRYING_FILE,
    reason: 'unreachable',
    owner: 'system',
    shape: null,
    detail: 'socket hang up',
    attempts: 2,
    nextRetryAt: Date.now() + 60_000,
    recovery: scheduledRetry(),
  });
}

function waitingFolder(...otherFiles: CloudFolderStuckDoc[]) {
  return folderState({
    phase: 'repairing',
    stuck: [
      stuckDoc({
        incidentId: 'cloud-admission',
        documentPath: WAITING_FILE,
        relPath: WAITING_FILE,
        reason: 'unreachable',
        owner: 'system',
        shape: null,
        detail:
          'The cloud brain is already holding its maximum number of open documents (resident-limit).',
        attempts: 4,
        nextRetryAt: Date.now() + 60_000,
        recovery: scheduledRetry(),
      }),
      ...otherFiles,
    ],
  });
}

function withUnseenNotice(state: ReturnType<typeof waitingFolder>) {
  return {
    ...state,
    unseen: 1,
    activity: [
      activityRow({
        id: 'both-attachments-kept',
        path: 'media/map.png',
        kind: 'info',
        reason: 'asset-kept-both',
        detail: 'media/map-from-cloud.png',
        unseen: true,
      }),
    ],
  };
}

async function fileRowText(path: string) {
  const list = page.getByRole('list', { name: 'Files that are not syncing' });
  const row = list.getByRole('listitem').filter({ hasText: path });
  await expect.element(row).toBeVisible();
  const element = row.element();
  assert(element instanceof HTMLElement);
  return element.innerText;
}

afterEach(uninstallDesktop);

describe('Folder sync during a cloud admission wait', () => {
  test('describes the wait in the linked folder status', async () => {
    installDesktop(waitingFolder());
    renderFolderSync({ badge: false });

    const status = await screen.findByTestId('folder-sync-status');
    expect(status).toBeVisible();
    expect.soft(status.innerText).toMatch(WAITING_STATUS);
    expect.soft(status.innerText).not.toMatch(REPAIR_STATUS);
  });

  test.each(['alone', 'beside a bounded retry'] as const)(
    'explains the affected file without a terminal attempt count %s',
    async (scenario) => {
      installDesktop(scenario === 'alone' ? waitingFolder() : waitingFolder(boundedRetry()));
      renderFolderSync({ badge: false });

      const text = await fileRowText(WAITING_FILE);
      expect.soft(text).toMatch(CAPACITY_REASON);
      expect.soft(text).not.toMatch(ATTEMPT_CEILING);
    },
  );

  test('keeps the bounded retry count visible beside a capacity wait', async () => {
    installDesktop(waitingFolder(boundedRetry()));
    renderFolderSync({ badge: false });

    await fileRowText(WAITING_FILE);
    const retry = await fileRowText(RETRYING_FILE);
    expect(retry).toMatch(/\b2\s*(?:of|\/)\s*6\b/i);
    expect(retry).not.toMatch(CAPACITY_REASON);
  });

  test('keeps the editor header quiet until a separate notice is present', async () => {
    const state = waitingFolder();
    const bridge = installDesktop(state);
    renderFolderSync({ at: 'editor' });

    await screen.findByTestId('cloud-folder-loss-announcement');
    expect(screen.queryByRole('button', { name: FOLDER_SYNC_BUTTON })).toBeNull();

    await act(async () => {
      bridge.emit({ projectUrl: BRAIN_URL, state: withUnseenNotice(state) });
    });
    const badge = await screen.findByRole('button', { name: FOLDER_SYNC_BUTTON });
    expect(badge).toBeVisible();
    expect(badge).toHaveAccessibleDescription(/new notice/i);
  });

  test('describes the wait in the editor popover opened for a separate notice', async () => {
    installDesktop(withUnseenNotice(waitingFolder()));
    renderFolderSync({ at: 'editor' });

    await page.getByRole('button', { name: FOLDER_SYNC_BUTTON }).click();
    const status = await screen.findByTestId('cloud-folder-phase');
    expect(status).toBeVisible();
    expect.soft(status.innerText).toMatch(WAITING_STATUS);
    expect.soft(status.innerText).not.toMatch(REPAIR_STATUS);
  });

  test('keeps a waiting file out of the repair count in a mixed folder popover', async () => {
    installDesktop(withUnseenNotice(waitingFolder(boundedRetry())));
    renderFolderSync({ at: 'editor' });

    await page.getByRole('button', { name: FOLDER_SYNC_BUTTON }).click();
    const status = await screen.findByTestId('cloud-folder-phase');
    expect(status).toBeVisible();
    const summary = status.innerText.trim();
    await page.getByRole('link', { name: 'Folder settings', exact: true }).click();
    await fileRowText(WAITING_FILE);
    await fileRowText(RETRYING_FILE);
    expect(summary).not.toBe('');
    expect(summary).not.toMatch(/\b(?:fixing|repairing) (?:2|two|both) files\b/i);
  });
});
