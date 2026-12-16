import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { sharedDocument } from '@/lib/data/brain-document-shares.test-helper';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const NOTES_ID = '3d6b1f0a-8c2e-4f5a-9b7d-1e0c2a4f6b8d';

function renderPersonalBrainGeneral(
  status: 'ready' | 'pending' = 'ready',
  prepare?: (fake: SettingsApiFake) => void,
) {
  const rendered = renderCloudWebAt(
    '/alex/notes/?settings=general',
    {
      workspaces: [
        {
          workspaceId: 'ws_alex',
          name: 'Alex Kim',
          alias: 'alex',
          role: 'owner',
          kind: 'personal',
        },
      ],
      brains: [
        {
          brainId: NOTES_ID,
          workspaceId: 'ws_alex',
          name: 'Notes',
          alias: 'notes',
          role: 'owner',
          status,
        },
      ],
      documentShares: {
        [NOTES_ID]: [
          {
            document: sharedDocument(
              NOTES_ID,
              '00000000-0000-4000-8000-000000000001',
              'Plans/Launch',
            ),
            person: {
              kind: 'guest',
              user: {
                userId: 'user_ravi_00000000000000000000000',
                name: 'Ravi Menon',
                image: null,
                email: 'ravi@vendor.test',
              },
            },
            role: 'viewer',
            sharedBy: {
              userId: 'user_alex_00000000000000000000000',
              name: 'Alex Kim',
              image: null,
              email: 'alex@acme.test',
            },
            grantVersion: 'grant_1',
            sharedAt: '2026-11-21T10:00:00.000Z',
            createdAt: '2026-11-21T10:00:00.000Z',
          },
        ],
      },
    },
    undefined,
    prepare,
  );
  onTestFinished(cleanupCloudWeb);
  return rendered;
}

function brainSections() {
  return within(screen.getByRole('navigation', { name: 'Brain settings' }));
}

test("a Personal brain's settings offer People and access, and its first click opens the brain's shared files", async () => {
  const { router, shownAt } = renderPersonalBrainGeneral();
  await shownAt('/alex/notes/');
  await screen.findByRole('dialog', { name: 'General' });

  await userEvent.click(await brainSections().findByRole('link', { name: 'People and access' }));

  await waitFor(() => expect(router.state.location.searchStr).toBe('?settings=people'));
  const table = await screen.findByRole('table', { name: 'Shared files' });
  expect(within(table).getByText('Ravi Menon')).toBeTruthy();
});
