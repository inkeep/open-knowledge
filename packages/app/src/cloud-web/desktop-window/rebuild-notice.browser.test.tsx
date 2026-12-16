import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { closeToastButton } from '@/components/header-banner-toast.test-helper';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { queryClient } from '@/lib/data/query-client';
import { brainServerReadAnswer } from '@/test-utils/brain-server-reads.test-helper';
import { brainDocumentSocket } from './brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from './brain-server-stand-in.test-helper';
import { openDesktopWindow } from './desktop-window.test-helper';

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('a rebuilt folder reports what the import may have missed and where the backup lives', async () => {
  const brainId =
    parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
    expect.unreachable('fixture brain');
  const rebuildBackup = `/Users/demo/.openknowledge/backups/${brainId}/2026-12-14T16-24-00.000Z`;
  const brain = {
    WebSocket: brainDocumentSocket(
      'The pond froze overnight. A line of tracks crosses the path to the north shore.',
    ),
    documents: ['Field notes.md', 'Trail map.md', 'Survey dates.md'],
    answer(url: URL) {
      if (url.pathname.endsWith('/server/status'))
        return brainServerReadAnswer(url, { status: { localFiles: true, rebuildBackup } });
      if (/^\/v1\/brains\/[^/]+$/.test(url.pathname))
        return Response.json({
          storage: 'local',
          id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
          name: 'Survey',
          folder: '/Users/demo/Survey',
        });
      return undefined;
    },
  };
  await page.viewport(1180, 740);
  serveBrainToThePage(brain);
  await openDesktopWindow({
    beforeStart: () => installClientFetchWrapper(),
    windowKind: 'main',
    startTarget: {
      kind: 'brain',
      brain: { host: 'device', brainId },
      destination: { kind: 'doc', path: storedDocumentPath('Field notes.md') },
    },
    answers: {
      open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
      recentBrains: () => [],
    },
    prepare: (endpoint) => signedOutThisComputer(endpoint, brain),
  });
  await expect
    .element(
      page
        .getByRole('main')
        .getByRole('paragraph')
        .filter({ hasText: 'The pond froze overnight.' }),
    )
    .toBeVisible();
  const notice = await screen.findByTestId('rebuilt-brain-notice');
  expect(notice).toBeVisible();
  expect(notice.textContent).toContain('Rebuilt this brain from its folder');
  expect(notice.textContent).toContain(
    'Version history, comments, Trash and unsynced edits may be missing.',
  );
  expect(notice.textContent).toContain(rebuildBackup);
  expect(within(notice).getByRole('link', { name: /How to recover a page/ })).toHaveAttribute(
    'href',
    'https://openknowledge.com/docs/reference/local-host-upgrade#recover-a-page-after-a-local-database-rebuild',
  );
  await userEvent.click(closeToastButton(notice));
  await waitFor(() => expect(screen.queryByTestId('rebuilt-brain-notice')).toBeNull());
});
