import { screen, within } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
} from '@/lib/data/settings-api.test-helper';
import { type SettingsLayerScope, settingsKeys } from '@/lib/data/settings-keys';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import type { SitePage } from '@/lib/publish/site-api';
import { BrainPublishedPagesSection } from './BrainPublishedPagesSection';

const WORKSPACE_ID = 'ws_acme';
const BRAIN_PATH = '/acme/handbook';
const HANDBOOK: SettingsApiBrainSeed = {
  brainId: '4e1c7a2b-8d3f-4b6e-9a0c-1f2e3d4c5b6a',
  workspaceId: WORKSPACE_ID,
  name: 'Handbook',
  alias: 'handbook',
  role: 'owner',
};
const PAGE_ID = '6b2d9f14-3c8e-4a7b-b5d0-2e1f4a3c9d87';
const PAGE_URL = `https://handbook-calm-river.openknowledge.page/${PAGE_ID}`;
const PAGE: SitePage = {
  id: PAGE_ID,
  documentId: '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f',
  documentPath: null,
  url: PAGE_URL,
  title: 'Launch plan',
  status: 'published',
  liveSnapshotId: 'n1',
  liveSourceHash: null,
  lastSnapshotId: 'n1',
  publishedAt: '2026-10-20T09:00:00.000Z',
  unpublishedAt: null,
  createdAt: '2026-10-20T09:00:00.000Z',
  publishedBy: {
    userId: SETTINGS_API_ACCOUNT.userId,
    name: SETTINGS_API_ACCOUNT.name,
    image: null,
    email: SETTINGS_API_ACCOUNT.email,
  },
};

const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.userId,
  workspaceId: WORKSPACE_ID,
  brainId: HANDBOOK.brainId,
  brainPath: BRAIN_PATH,
};

function mountPublishedPages(
  role: SettingsApiBrainSeed['role'] = 'owner',
  pages: readonly SitePage[] = [PAGE],
) {
  return mountSettingsSection(
    ({ host }) => (
      <>
        <h1 tabIndex={-1} data-slot="arrival-heading">
          Handbook settings
        </h1>
        <BrainPublishedPagesSection
          host={host}
          scope={SCOPE}
          unavailable={() => <div role="alert">unavailable</div>}
        />
      </>
    ),
    {
      brainPath: BRAIN_PATH,
      workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
      brains: [{ ...HANDBOOK, role }],
      sitePages: { [HANDBOOK.brainId]: pages },
    },
  );
}

async function copyLinkFromRow(h: ReturnType<typeof mountPublishedPages>) {
  await h.user.click(await screen.findByRole('button', { name: 'Actions for Launch plan' }));
  await h.user.click(await screen.findByRole('menuitem', { name: 'Copy link' }));
}

describe('the row menu of a published page', () => {
  test('Copy link puts the page address on the clipboard and the toast shows it', async () => {
    const h = mountPublishedPages();
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => {
      vi.restoreAllMocks();
    });

    await copyLinkFromRow(h);

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'Link copied', description: PAGE_URL },
      ]),
    );
    expect(written.mock.calls).toEqual([[PAGE_URL]]);
    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  test('a refused copy says so in a red toast', async () => {
    const h = mountPublishedPages();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(
      new DOMException('Write permission denied.', 'NotAllowedError'),
    );
    onTestFinished(() => {
      vi.restoreAllMocks();
    });

    await copyLinkFromRow(h);

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'error', title: "Couldn't copy the link", description: null },
      ]),
    );
  });
});

describe('unpublishing a page', () => {
  test('an unpublished page leaves the list as soon as the unpublish is confirmed, while the list refreshes, with focus on the page heading', async () => {
    const h = mountPublishedPages();
    const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
    const dialog = await screen.findByRole('alertdialog');
    const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
    await reread.reached;

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(trigger.isConnected).toBe(false);
    expect(screen.getByText('No published pages yet')).toBeVisible();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Handbook settings' }),
      ),
    );
    expect(
      h.fake.requests.filter((r) => r.operation === 'brains.site.pages.unpublish'),
    ).toHaveLength(1);
    expect(h.fake.requests.filter((r) => r.operation === 'brains.site.pages.get')).toHaveLength(0);
  });

  test('an unpublish that a later publish overtook keeps the page listed while the list refreshes', async () => {
    const h = mountPublishedPages();
    const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
    const dialog = await screen.findByRole('alertdialog');
    h.fake.replaceEveryAnswer('brains.site.pages.unpublish', {
      ...PAGE,
      liveSnapshotId: 'n2',
      lastSnapshotId: 'n2',
    });
    const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
    await reread.reached;

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'warning',
          title: 'The page was published again in the meantime, so it stays live.',
          description: null,
        },
      ]),
    );
    expect(trigger.isConnected).toBe(true);
    expect(screen.queryByText('No published pages yet')).toBeNull();
  });

  test('unpublishes the version live at confirmation when the list refreshed with the dialog open', async () => {
    const h = mountPublishedPages();
    await h.user.click(await screen.findByRole('button', { name: 'Actions for Launch plan' }));
    await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
    const dialog = await screen.findByRole('alertdialog');
    const queryKey = settingsKeys(SCOPE.accountId).brainSitePages(SCOPE.brainId);
    h.fake.replaceEveryAnswer('brains.site.pages.list', {
      items: [{ ...PAGE, liveSnapshotId: 'n2', lastSnapshotId: 'n2' }],
      nextCursor: null,
    });
    await h.queries.invalidateQueries({ queryKey });
    const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
    await reread.reached;

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByText('No published pages yet')).toBeVisible();
    expect(shownToasts()).toEqual([
      { type: 'success', title: 'Launch plan unpublished', description: null },
    ]);
  });

  test.each(['received during unpublish', 'in flight during unpublish', 'pending at confirmation'])(
    'checks the page when a replacement list response is %s',
    async (listState) => {
      const h = mountPublishedPages();
      const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
      await h.user.click(trigger);
      await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
      const dialog = await screen.findByRole('alertdialog');
      const answer = h.fake.hold('brains.site.pages.unpublish', { phase: 'answer' });
      onTestFinished(() => answer.release());
      const confirm = async () => {
        await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
        await answer.reached;
      };
      if (listState !== 'pending at confirmation') await confirm();

      const queryKey = settingsKeys(SCOPE.accountId).brainSitePages(SCOPE.brainId);
      const replacement = { ...PAGE, liveSnapshotId: 'n2', lastSnapshotId: 'n2' };
      h.fake.replaceEveryAnswer('brains.site.pages.list', {
        items: [replacement],
        nextCursor: null,
      });
      h.fake.replaceEveryAnswer('brains.site.pages.get', replacement);
      const refresh = h.fake.hold('brains.site.pages.list', { phase: 'answer' });
      onTestFinished(() => refresh.release());
      const refreshing = h.queries.invalidateQueries({ queryKey });
      await refresh.reached;
      if (listState === 'pending at confirmation') await confirm();
      if (listState === 'received during unpublish') {
        refresh.release();
        await refreshing;
      }
      const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
      onTestFinished(() => reread.release());
      answer.release();
      await reread.reached;

      await vi.waitFor(() =>
        expect(shownToasts()).toEqual([
          {
            type: 'warning',
            title: 'The page was published again in the meantime, so it stays live.',
            description: null,
          },
        ]),
      );
      expect(h.fake.requests.filter((r) => r.operation === 'brains.site.pages.get')).toHaveLength(
        1,
      );
      expect(trigger.isConnected).toBe(true);
      await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    },
  );

  test.each(['confirmed', 'lost', 'unreadable'])(
    'reconciles a list refreshed before the server removes the page when the result is %s',
    async (result) => {
      const h = mountPublishedPages();
      await h.user.click(await screen.findByRole('button', { name: 'Actions for Launch plan' }));
      await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
      const dialog = await screen.findByRole('alertdialog');
      const write = h.fake.hold('brains.site.pages.unpublish', { phase: 'request' });
      onTestFinished(() => write.release());
      if (result === 'lost')
        h.fake.failNext('brains.site.pages.unpublish', { status: 503, applied: true });
      if (result === 'unreadable') h.fake.failNext('brains.site.pages.get', { status: 500 });
      await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
      await write.reached;

      const queryKey = settingsKeys(SCOPE.accountId).brainSitePages(SCOPE.brainId);
      h.fake.replaceEveryAnswer('brains.site.pages.list', {
        items: [{ ...PAGE, liveSnapshotId: 'n2', lastSnapshotId: 'n2' }],
        nextCursor: null,
      });
      await h.queries.invalidateQueries({ queryKey });
      const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
      onTestFinished(() => reread.release());
      write.release();
      await reread.reached;

      await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(h.fake.requests.filter((r) => r.operation === 'brains.site.pages.get')).toHaveLength(
        1,
      );
      if (result === 'unreadable') {
        expect(shownToasts()).toEqual([
          {
            type: 'warning',
            title: "It isn't clear whether the page was unpublished. Reload the page to check.",
            description: null,
          },
        ]);
      } else {
        expect(shownToasts()).toEqual([
          { type: 'success', title: 'Launch plan unpublished', description: null },
        ]);
        expect(await screen.findByText('No published pages yet')).toBeVisible();
      }
    },
  );

  test.each([
    {
      status: 'unpublishing',
      liveSnapshotId: 'n1',
      type: 'warning',
      title: "It isn't clear whether the page was unpublished. Reload the page to check.",
    },
    {
      status: 'publishing',
      liveSnapshotId: 'n2',
      type: 'warning',
      title: 'The page was published again in the meantime, so it stays live.',
    },
    {
      status: 'publishing',
      liveSnapshotId: null,
      type: 'success',
      title: 'Launch plan unpublished',
    },
  ])(
    'an unpublish answered with $status and live snapshot $liveSnapshotId keeps the page listed and reports $type',
    async ({ status, liveSnapshotId, type, title }) => {
      const h = mountPublishedPages();
      const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
      await h.user.click(trigger);
      await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
      const dialog = await screen.findByRole('alertdialog');
      h.fake.replaceEveryAnswer('brains.site.pages.unpublish', {
        ...PAGE,
        status,
        liveSnapshotId,
        lastSnapshotId: 'n3',
      });
      const reread = h.fake.hold('brains.site.pages.list', { phase: 'request' });
      onTestFinished(() => reread.release());

      await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));
      await reread.reached;

      await vi.waitFor(() => {
        expect(shownToasts()).toEqual([{ type, title, description: null }]);
        expect(trigger.isConnected).toBe(liveSnapshotId !== null);
        if (status === 'publishing') expect(screen.getByText('Publishing')).toBeVisible();
        expect(screen.queryByText('No published pages yet')).toBeNull();
      });
    },
  );

  test.each([503, 500])(
    'an unpublish answered with %s checks the page and reports an unclear outcome if still live',
    async (status) => {
      const h = mountPublishedPages();
      const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
      await h.user.click(trigger);
      await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
      const dialog = await screen.findByRole('alertdialog');
      h.fake.failNext('brains.site.pages.unpublish', { status });

      await h.user.click(within(dialog).getByRole('button', { name: 'Unpublish' }));

      expect((await within(dialog).findByRole('alert')).textContent).toBe(
        "It isn't clear whether the page was unpublished. Reload the page to check.",
      );
      expect(h.fake.requests.filter((r) => r.operation === 'brains.site.pages.get')).toHaveLength(
        1,
      );
      expect(trigger.isConnected).toBe(true);
    },
  );

  test('returns focus to the row menu when Cancel closes the confirmation', async () => {
    const h = mountPublishedPages();
    const trigger = await screen.findByRole('button', { name: 'Actions for Launch plan' });
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('menuitem', { name: 'Unpublish' }));
    const dialog = await screen.findByRole('alertdialog');

    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(h.fake.requests.filter((r) => r.operation === 'brains.site.pages.unpublish')).toEqual(
      [],
    );
  });
});

describe('a published page row', () => {
  test('names the path of the published document, with its extension', async () => {
    mountPublishedPages('owner', [{ ...PAGE, documentPath: 'plans/launch-plan.md' }]);

    expect(await screen.findByText('plans/launch-plan.md')).toBeVisible();
  });
});

describe('a page whose status the app does not know', () => {
  test('is listed as live while the server names a live snapshot for it', async () => {
    mountPublishedPages('owner', [{ ...PAGE, status: 'archived' }]);

    expect(await screen.findByRole('button', { name: 'Actions for Launch plan' })).toBeVisible();
    expect(screen.getByText('Live')).toBeVisible();
  });

  test('is left out of the list when no snapshot of it is live', async () => {
    mountPublishedPages('owner', [{ ...PAGE, status: 'archived', liveSnapshotId: null }]);

    expect(await screen.findByText('No published pages yet')).toBeVisible();
  });
});

describe('a brain with no published pages', () => {
  test('tells an Owner that pages they publish show up here', async () => {
    mountPublishedPages('owner', []);

    expect(
      await screen.findByText('Pages you publish from the editor show up here.'),
    ).toBeVisible();
  });

  test('tells a Viewer where published pages show up without saying they can publish', async () => {
    mountPublishedPages('viewer', []);

    expect(await screen.findByText('Pages published from this brain show up here.')).toBeVisible();
    expect(screen.queryByText('Pages you publish from the editor show up here.')).toBeNull();
  });
});
