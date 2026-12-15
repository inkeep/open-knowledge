import { screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import type { SettingsApiBrainSeed } from '@/lib/data/settings-api.test-helper';
import { advanceTime } from '../../tests/foundation/controlled-time.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const STUDIO = { workspaceId: 'ws_studio', alias: 'studio', name: 'Studio' };
const REVIEW_CREW = { workspaceId: 'ws_review', alias: 'review-crew', name: 'Review Crew' };
const PLANNING: SettingsApiBrainSeed = {
  brainId: 'b000001d-0000-4000-8000-000000000000',
  workspaceId: STUDIO.workspaceId,
  name: 'Planning',
  alias: 'planning',
};
const TWENTY_MINUTES = 20 * 60_000;
const SHARED_AT = '2026-10-14T12:00:00.000Z';
const TITLE = 'Release notes';

afterEach(cleanupCloudWeb);

function sharedCard() {
  const home = within(screen.getByRole('main'));
  const section = within(home.getByRole('region', { name: 'Shared with you' }));
  const card = section.getByRole('listitem');
  within(card).getByRole('link', { name: TITLE });
  return within(card);
}

test.each([
  {
    home: 'guest Home',
    workspace: REVIEW_CREW,
    projects: [],
    homeText: "You're a guest in Review Crew. You see only what's shared with you.",
  },
  {
    home: 'empty member Home',
    workspace: STUDIO,
    projects: [],
    homeText: 'Welcome to OpenKnowledge',
  },
  {
    home: 'member Home with brains',
    workspace: STUDIO,
    projects: [PLANNING],
    homeText: PLANNING.name,
  },
])(
  'updates the age of an existing share while $home stays open',
  async ({ workspace, projects: brains, homeText }) => {
    vi.useFakeTimers({
      now: Date.parse(SHARED_AT),
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    renderCloudWebAt(`/${workspace.alias}`, {
      workspaces: [STUDIO],
      brains,
      sharedFilePages: [
        [
          {
            id: '00000000-0000-4000-8000-000000000001',
            brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
            title: TITLE,
            sharedBy: {
              userId: 'user-sharer',
              name: 'Test Owner',
              image: null,
              email: 'sharer@example.test',
            },
            grantVersion: 'grant_1',
            sharedAt: SHARED_AT,
            createdAt: SHARED_AT,
            workspace,
            url: `https://example.com/${workspace.alias}/handbook/~/guides/release-notes`,
          },
        ],
      ],
    });

    await vi.waitFor(() => {
      within(screen.getByRole('main')).getByText(
        (direct, element) =>
          direct === homeText || (element?.tagName === 'P' && element.textContent === homeText),
      );
      expect(
        sharedCard().getByText((_, el) => el?.textContent === 'Shared by Test Owner now'),
      ).toBeTruthy();
    });

    const firstSeenAt = Date.now();
    await advanceTime(TWENTY_MINUTES);

    expect(Date.now() - firstSeenAt).toBe(TWENTY_MINUTES);
    expect(
      sharedCard().getByText(
        (_, el) => el?.textContent?.startsWith('Shared by Test Owner ') === true,
        { selector: 'span' },
      ).textContent,
    ).toBe('Shared by Test Owner 20 minutes ago');
  },
);
