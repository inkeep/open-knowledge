import { canonicalCloudBrainPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import { type BrainIdentity, brainIdOnWire } from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  type CloudBrain,
  createPublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { act, screen, within } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { CloudWebSettingsRoot } from '@/cloud-web/CloudWebSettingsRoot';
import { Button } from '@/components/ui/base-button';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import { setBrowserBrainEntryAccess, VIEW_ONLY_ACCESS } from '@/lib/brain-capabilities';
import {
  __resetContentTrashForTests,
  deleteStep,
  hasFileOp,
  recordFileOp,
  setDeleteUndo,
  type TrashedItem,
} from '@/lib/content-trash';
import { invalidateChannelResources } from '@/lib/data/resource';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiTrashEntry,
  type SettingsApiTrashSeed,
} from '@/lib/data/settings-api.test-helper';
import {
  cloudBrainIdentity,
  deviceBrainIdentity,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { setFolderSync } from '@/lib/folder-sync-store';
import { subscribeUnreadablePublicApiAnswers } from '@/lib/public-api-failure';
import { BrainTrashSection } from './BrainTrashSection';

const WORKSPACE_ID = 'ws_acme';
const BRAIN_PATH = '/acme/research';
const RESEARCH: SettingsApiBrainSeed = {
  brainId: '7a3c1e2b-9d4f-4c6e-8b0a-2f1e3d4c5b6a',
  workspaceId: WORKSPACE_ID,
  name: 'Research',
  alias: 'research',
  role: 'editor',
};
const CLOUD_RESEARCH: BrainIdentity = cloudBrainIdentity(RESEARCH.brainId);
const FOLDER: BrainIdentity = deviceBrainIdentity('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');
const BRAINS = [
  ['a Cloud brain', CLOUD_RESEARCH],
  ['a folder brain', FOLDER],
] as const;
const MINUTE = 60_000;
const FILES_NOTE =
  'Pages are deleted for good. Files go to your system Trash where available; otherwise they’re deleted.';
const WINDOWS_FILES_NOTE = 'Pages and files are deleted for good.';

function trashEntry(
  id: string,
  kind: SettingsApiTrashEntry['kind'],
  path: string,
  minutesAgo: number,
  fileCount = 1,
): SettingsApiTrashEntry {
  const deletedAt = Date.now() - minutesAgo * MINUTE;
  const expiresAt = deletedAt + 7 * 24 * 60 * MINUTE;
  return {
    id,
    kind,
    path,
    deletedAt: new Date(deletedAt).toISOString(),
    createdAt: new Date(deletedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    bytes: 1024,
    fileCount,
  };
}

const EXPLAINERS = trashEntry('trash-explainers', 'folder', 'research/explainers', 8, 6);
const LIMIT_WARNINGS = trashEntry(
  'trash-limit-warnings',
  'document',
  'features/limit-warnings',
  25,
);
const LIFECYCLE = trashEntry('trash-lifecycle', 'asset', 'reports/diagrams/lifecycle.png', 120);
const RELEASE_NOTES = trashEntry(
  'trash-release-notes',
  'folder',
  '.agents/skills/release-notes',
  300,
  2,
);

function Trash() {
  return (
    <BrainTrashSection
      unavailable={({ retry }) => (
        <div role="alert">
          unavailable
          <Button onClick={retry}>Retry</Button>
        </div>
      )}
    />
  );
}

function mountNewerTrash(items: readonly unknown[]) {
  return mountTrashWithFetch(async () =>
    Response.json({ items, retentionDays: 7, nextCursor: null }),
  );
}

function mountTrashWithFetch(fetch: (url: URL | string, init: RequestInit) => Promise<Response>) {
  return mountSettingsSection(() => <Trash />, {
    brainPath: BRAIN_PATH,
    brain: CLOUD_RESEARCH,
    brains: [RESEARCH],
    connect: async () => ({
      brainId: RESEARCH.brainId,
      api: createPublicApiClient({
        connection: { connectionType: 'browser' },
        validation: 'except-outputs',
        origin: location.origin,
        fetch,
      }),
    }),
  });
}

interface TrashMount {
  readonly brain?: BrainIdentity;
  readonly role?: SettingsApiBrainSeed['role'];
}

function mountTrash(
  trash: SettingsApiTrashSeed,
  { brain = CLOUD_RESEARCH, role = 'editor' }: TrashMount = {},
) {
  return mountSettingsSection(({ brainPath }) => (brainPath === null ? null : <Trash />), {
    brainPath: BRAIN_PATH,
    workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
    brains: [{ ...RESEARCH, role }],
    trash: { [brainIdOnWire(brain)]: trash },
    brain,
    ...(brain.host === 'cloud'
      ? {
          capabilities: brainCapabilities({ kind: 'role', role, workspaceReadOnly: false })
            .capabilities,
        }
      : {}),
  });
}

function trashOf(fake: SettingsApiFake, brain: BrainIdentity) {
  const trash = fake.trash.get(brainIdOnWire(brain));
  if (trash === undefined)
    throw new Error(`the settings fake holds no trash for ${brainIdOnWire(brain)}`);
  return trash;
}

function undoKind(kind: SettingsApiTrashEntry['kind']): TrashedItem['item']['kind'] {
  switch (kind) {
    case 'document':
      return 'file';
    case 'folder':
    case 'asset':
      return kind;
    default:
      throw new Error(`an Undo step cannot hold a trash entry of kind ${kind}`);
  }
}

function recordUndoStep(entry: SettingsApiTrashEntry): void {
  onTestFinished(() => __resetContentTrashForTests());
  setDeleteUndo(true);
  const trashed: TrashedItem = {
    id: entry.id,
    item: { kind: undoKind(entry.kind), path: entry.path },
    label: entry.path,
  };
  const step = deleteStep([trashed]);
  if (step !== null) recordFileOp(step);
}

function restoreRequests(fake: SettingsApiFake): number {
  return fake.requests.filter((request) => request.operation === 'brains.trash.restore').length;
}

async function rowNames(): Promise<string[]> {
  const table = await screen.findByRole('table', { name: 'Trash' });
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('cell')[0]?.textContent ?? '');
}

describe('the trash page', () => {
  test.each(BRAINS)(
    'on %s, lists the newest delete first, with what each entry was and where it was deleted from',
    async (_kind, brain) => {
      mountTrash(
        { entries: [LIFECYCLE, RELEASE_NOTES, EXPLAINERS, LIMIT_WARNINGS], retentionDays: 30 },
        { brain },
      );

      expect(await rowNames()).toEqual([
        'explainers · 6 itemsFolder · from research/',
        'limit-warningsPage · from features/',
        'lifecycle.pngAttachment · from reports/diagrams/',
        'release-notesSkill · from .agents/skills/',
      ]);
      expect(
        screen.getByText('Items in the trash will be permanently deleted after 30 days.'),
      ).toBeVisible();
      expect(screen.getByRole('button', { name: 'Restore explainers' })).toBeVisible();
      expect(screen.getByRole('button', { name: 'Permanently delete explainers' })).toBeVisible();
      expect(screen.getByRole('button', { name: 'Empty trash' })).toBeVisible();
    },
  );

  async function atDesktopWidth(): Promise<void> {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1024, 768);
  }

  async function shownSizes(): Promise<(string | null | undefined)[]> {
    const table = await screen.findByRole('table', { name: 'Trash' });
    const header = within(table).getAllByRole('columnheader');
    const sizeColumn = header.findIndex((cell) => cell.textContent === 'Size');
    expect(sizeColumn).toBeGreaterThan(-1);
    return within(table)
      .getAllByRole('row')
      .slice(1)
      .map((row) => within(row).getAllByRole('cell')[sizeColumn]?.textContent);
  }

  test("shows each entry's size, a folder counting everything in it", async () => {
    await atDesktopWidth();
    mountTrash({
      entries: [
        { ...EXPLAINERS, bytes: 3_400_000 },
        { ...LIMIT_WARNINGS, bytes: 2_048 },
        { ...LIFECYCLE, bytes: 12_500_000 },
      ],
    });

    expect(await shownSizes()).toEqual(['3.4 MB', '2 KB', '12.5 MB']);
  });

  test('shows an empty entry as zero bytes and an entry whose size is not known as not available', async () => {
    await atDesktopWidth();
    mountTrash({
      entries: [
        { ...EXPLAINERS, bytes: null },
        { ...LIMIT_WARNINGS, bytes: 0 },
        { ...LIFECYCLE, bytes: 12_500_000 },
      ],
    });

    expect(await shownSizes()).toEqual(['Size not available', '0 B', '12.5 MB']);
    expect(await rowNames()).toEqual([
      'explainers · 6 itemsFolder · from research/',
      'limit-warningsPage · from features/',
      'lifecycle.pngAttachment · from reports/diagrams/',
    ]);
  });

  test('lists an entry of a kind this version does not know as a file it can restore', async () => {
    mountNewerTrash([{ ...LIMIT_WARNINGS, kind: 'symlink' }]);

    expect(await rowNames()).toEqual(['limit-warningsFile · from features/']);
    expect(screen.getByRole('button', { name: 'Restore limit-warnings' })).toBeVisible();
  });

  test('counts the files of an entry of a kind this version does not know when it holds several, in its row and its delete confirmation', async () => {
    const h = mountNewerTrash([
      { ...LIMIT_WARNINGS, kind: 'bundle', path: 'features/bundle', fileCount: 3 },
    ]);

    expect(await rowNames()).toEqual(['bundle · 3 itemsFile · from features/']);
    await h.user.click(screen.getByRole('button', { name: 'Permanently delete bundle' }));

    expect(
      await screen.findByRole('alertdialog', { name: 'Permanently delete bundle?' }),
    ).toHaveAccessibleDescription(
      'These 3 items will be permanently deleted. You can’t restore them after this.',
    );
  });

  test('keeps known rows usable but cannot empty trash when a new kind lacks its details', async () => {
    const unreadable = vi.fn();
    onTestFinished(subscribeUnreadablePublicApiAnswers(unreadable));
    mountNewerTrash([EXPLAINERS, { kind: 'bundle', path: 'other' }]);

    expect(await rowNames()).toEqual([
      'explainers · 6 itemsFolder · from research/',
      expect.stringContaining("cannot read the server's answer"),
    ]);
    expect(unreadable).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Restore explainers' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Empty trash' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Permanently delete / })).toHaveLength(1);
  });

  test('wraps the unreadable-answer guidance instead of widening the table at a narrow width', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(560, 800);
    mountNewerTrash([LIMIT_WARNINGS, { kind: 'bundle', path: 'other' }]);

    const table = await screen.findByRole('table', { name: 'Trash' });
    await vi.waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(3));
    const scroller = table.parentElement;
    expect(scroller).not.toBeNull();
    expect(scroller?.scrollWidth).toBeLessThanOrEqual(scroller?.clientWidth ?? 0);
    expect(screen.getByRole('button', { name: 'Restore limit-warnings' })).toBeVisible();
  });

  test('an unreadable entry cannot settle a restore whose answer was lost', async () => {
    let items: readonly unknown[] = [EXPLAINERS];
    const h = mountTrashWithFetch(async (_, init) => {
      if (init.method === 'POST') {
        items = [{ kind: 'bundle' }];
        throw new TypeError('Connection lost');
      }
      return Response.json({ items, retentionDays: 7, nextCursor: null });
    });

    await h.user.click(await screen.findByRole('button', { name: 'Restore explainers' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'warning',
          title: 'There was a problem restoring explainers',
          description: 'Reload the page to check whether it was restored.',
        },
      ]),
    );
  });

  test('an unreadable row closes an Empty trash confirmation not yet confirmed, and it does not come back once the trash reads cleanly', async () => {
    let items: readonly unknown[] = [EXPLAINERS];
    const h = mountTrashWithFetch(async () =>
      Response.json({ items, retentionDays: 7, nextCursor: null }),
    );
    await h.user.click(await screen.findByRole('button', { name: 'Empty trash' }));
    expect(await screen.findByRole('alertdialog', { name: 'Empty the trash?' })).toBeVisible();

    items = [EXPLAINERS, { kind: 'bundle', path: 'other' }];
    act(() => invalidateChannelResources(['files']));
    expect(await screen.findByText(/cannot read the server's answer/)).toBeVisible();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    items = [EXPLAINERS, LIMIT_WARNINGS];
    act(() => invalidateChannelResources(['files']));
    expect(await screen.findByText('limit-warnings')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();

    await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
    expect(
      await screen.findByRole('alertdialog', { name: 'Empty the trash?' }),
    ).toHaveAccessibleDescription(
      'All 7 items will be permanently deleted. You can’t restore them after this.',
    );
  });

  test('an empty already confirmed keeps its confirmation through an unreadable row and reports how it ended', async () => {
    let items: readonly unknown[] = [EXPLAINERS];
    const sent = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const h = mountTrashWithFetch(async (_, init) => {
      if (init.method === 'DELETE') {
        sent.resolve();
        await answered.promise;
        items = [];
        return Response.json({ removed: 1, failed: 0 });
      }
      return Response.json({ items, retentionDays: 7, nextCursor: null });
    });
    onTestFinished(() => answered.resolve());
    await h.user.click(await screen.findByRole('button', { name: 'Empty trash' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Empty the trash?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Empty trash' }));
    await sent.promise;

    items = [EXPLAINERS, { kind: 'bundle', path: 'other' }];
    act(() => invalidateChannelResources(['files']));
    expect(await screen.findByText(/cannot read the server's answer/)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog', { name: 'Empty the trash?' })).toBe(dialog);

    answered.resolve();
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'Trash emptied', description: null },
      ]),
    );
  });

  test('an empty that failed keeps its message through an unreadable row and cannot be sent again', async () => {
    let items: readonly unknown[] = [EXPLAINERS];
    const h = mountTrashWithFetch(async (_, init) => {
      if (init.method === 'DELETE') throw new TypeError('Connection lost');
      return Response.json({ items, retentionDays: 7, nextCursor: null });
    });
    await h.user.click(await screen.findByRole('button', { name: 'Empty trash' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Empty the trash?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Empty trash' }));
    const failed = "Couldn't empty the trash. Try again.";
    expect(await within(dialog).findByText(failed)).toBeVisible();

    items = [EXPLAINERS, { kind: 'bundle', path: 'other' }];
    act(() => invalidateChannelResources(['files']));
    expect(await screen.findByText(/cannot read the server's answer/)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog', { name: 'Empty the trash?' })).toBe(dialog);
    expect(within(dialog).getByText(failed)).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Empty trash' })).toBeDisabled();
  });

  test('lists every entry of a trash longer than one page the brain answers', async () => {
    const entries = Array.from({ length: 105 }, (_, index) =>
      trashEntry(`trash-note-${index}`, 'document', `notes/note-${index}`, index + 1),
    );
    const h = mountTrash({ entries });

    await vi.waitFor(async () => expect(await rowNames()).toHaveLength(105));
    expect((await rowNames()).at(-1)).toBe('note-104Page · from notes/');
    expect(
      h.fake.requests.filter((request) => request.operation === 'brains.trash.list').length,
    ).toBeGreaterThan(1);
  });

  test('an empty trash says so and offers nothing to empty', async () => {
    mountTrash({ entries: [] });

    expect(await screen.findByText('Nothing in the trash')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Empty trash' })).toBeNull();
  });

  test('a reader whose brain capabilities refuse edit sees the trash with no way to change it', async () => {
    mountTrash({ entries: [EXPLAINERS] }, { role: 'viewer' });

    expect(await rowNames()).toEqual(['explainers · 6 itemsFolder · from research/']);
    expect(screen.queryByRole('button', { name: 'Restore explainers' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Permanently delete explainers' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Empty trash' })).toBeNull();
  });

  test('in a window that holds no brain capabilities, the window’s own edit access decides, as it changes', async () => {
    onTestFinished(() => setBrowserBrainEntryAccess(null));
    mountTrash({ entries: [EXPLAINERS] }, { brain: FOLDER });
    act(() => setBrowserBrainEntryAccess(VIEW_ONLY_ACCESS));

    expect(await rowNames()).toEqual(['explainers · 6 itemsFolder · from research/']);
    expect(screen.queryByRole('button', { name: 'Restore explainers' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Empty trash' })).toBeNull();

    act(() => setBrowserBrainEntryAccess({ canEdit: true, canComment: true }));

    expect(await screen.findByRole('button', { name: 'Restore explainers' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Permanently delete explainers' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Empty trash' })).toBeVisible();
  });

  test('reads the trash again when the brain says its files changed, so an item deleted elsewhere appears', async () => {
    const h = mountTrash({ entries: [EXPLAINERS] }, { brain: FOLDER });
    expect(await rowNames()).toEqual(['explainers · 6 itemsFolder · from research/']);

    trashOf(h.fake, FOLDER).entries.push(LIMIT_WARNINGS);
    act(() => invalidateChannelResources(['files']));

    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual([
        'explainers · 6 itemsFolder · from research/',
        'limit-warningsPage · from features/',
      ]),
    );
  });

  test('on the Cloud web app, the section reads the trash of the brain the page shows, through that brain', async () => {
    const access = {
      kind: 'member',
      principalId: SETTINGS_API_ACCOUNT.userId,
      brain: {
        kind: 'cloud',
        id: RESEARCH.brainId,
        workspaceId: WORKSPACE_ID,
        name: RESEARCH.name,
        alias: RESEARCH.alias,
        description: '',
        audience: 'team',
        status: 'ready',
        origin: null,
        url: null,
        collabUrl: null,
        createdAt: '2026-09-01T09:00:00.000Z',
        updatedAt: '2026-10-02T10:30:00.000Z',
        ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
        lastOpenedAt: null,
        owners: [],
      } satisfies CloudBrain,
    } as const;
    const h = mountSettingsSection(
      ({ brainPath }) =>
        brainPath === null ? null : (
          <CloudWebSettingsRoot access={access}>
            <Trash />
          </CloudWebSettingsRoot>
        ),
      {
        brainPath: BRAIN_PATH,
        workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
        brains: [RESEARCH],
        trash: { [RESEARCH.brainId]: { entries: [EXPLAINERS] } },
      },
    );

    expect(await rowNames()).toEqual(['explainers · 6 itemsFolder · from research/']);
    const lists = h.fake.requests.filter((request) => request.operation === 'brains.trash.list');
    expect(lists.map((request) => request.destination)).toEqual([
      canonicalCloudBrainPath(RESEARCH.brainId),
    ]);
  });
});

describe('restoring an entry', () => {
  test.each(BRAINS)(
    'on %s, takes it out of the trash and says it was restored',
    async (_kind, brain) => {
      const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] }, { brain });

      await h.user.click(await screen.findByRole('button', { name: 'Restore explainers' }));

      await vi.waitFor(() =>
        expect(shownToasts()).toEqual([
          { type: 'success', title: 'Restored explainers', description: null },
        ]),
      );
      await vi.waitFor(async () =>
        expect(await rowNames()).toEqual(['limit-warningsPage · from features/']),
      );
    },
  );

  test('takes the entry out at once, before the server answers, and keeps it out while the trash is read again', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    const answer = h.fake.hold('brains.trash.restore', { phase: 'answer' });
    onTestFinished(() => answer.release());

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));
    await answer.reached;

    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual(['limit-warningsPage · from features/']),
    );

    const reread = h.fake.hold('brains.trash.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    answer.release();
    await reread.reached;
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'Restored explainers', description: null },
      ]),
    );
    expect(await rowNames()).toEqual(['limit-warningsPage · from features/']);
  });

  test('a restore the server refuses brings the entry back and says why', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    h.fake.failNext('brains.trash.restore', { status: 409, code: 'PARENT_DELETED' });
    const answer = h.fake.hold('brains.trash.restore', { phase: 'answer' });
    onTestFinished(() => answer.release());

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));
    await answer.reached;
    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual(['limit-warningsPage · from features/']),
    );
    const reread = h.fake.hold('brains.trash.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    answer.release();

    await reread.reached;
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't restore explainers",
          description:
            'The folder it was deleted from is no longer there. Bring that folder back, then restore again.',
        },
      ]),
    );
    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual([
        'explainers · 6 itemsFolder · from research/',
        'limit-warningsPage · from features/',
      ]),
    );
  });

  test('a restore whose outcome is unknown keeps the entry out, says so, and lets the next read decide', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    h.fake.failNext('brains.trash.restore', { answer: 'none', applied: false });
    h.fake.failNext('brains.trash.list', { answer: 'none', applied: false });
    const check = h.fake.hold('brains.trash.list', { phase: 'request' });
    const reread = h.fake.hold('brains.trash.list', { phase: 'request' });
    onTestFinished(() => {
      check.release();
      reread.release();
    });

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));
    await check.reached;
    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual(['limit-warningsPage · from features/']),
    );
    check.release();
    await reread.reached;

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'warning',
          title: 'There was a problem restoring explainers',
          description: 'Reload the page to check whether it was restored.',
        },
      ]),
    );
    expect(await rowNames()).toEqual(['limit-warningsPage · from features/']);

    reread.release();

    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual([
        'explainers · 6 itemsFolder · from research/',
        'limit-warningsPage · from features/',
      ]),
    );
  });

  test('a restored entry hands focus to the next entry by name as its row leaves, so a second Enter restores nothing', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    const answer = h.fake.hold('brains.trash.restore', { phase: 'answer' });
    onTestFinished(() => answer.release());
    screen.getByRole('button', { name: 'Restore explainers' }).focus();

    await h.user.keyboard('{Enter}');
    await answer.reached;
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('limit-warnings'));
    await h.user.keyboard('{Enter}');
    answer.release();

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'Restored explainers', description: null },
      ]),
    );
    expect(restoreRequests(h.fake)).toBe(1);
    expect(await rowNames()).toEqual(['limit-warningsPage · from features/']);
  });

  test('the second click of a double-click on Restore does not restore the entry that moves under the pointer', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    const answer = h.fake.hold('brains.trash.restore', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const rect = screen.getByRole('button', { name: 'Restore explainers' }).getBoundingClientRect();
    const at = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    const frame = window.frameElement?.getBoundingClientRect();
    const click = async (clickCount: number) => {
      const point = {
        x: at.x + (frame?.x ?? 0),
        y: at.y + (frame?.y ?? 0),
        button: 'left' as const,
        clickCount,
      };
      await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
      await cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
    };

    await click(1);
    await answer.reached;
    await vi.waitFor(() =>
      expect(document.elementFromPoint(at.x, at.y)?.closest('button')).toBe(
        screen.getByRole('button', { name: 'Restore limit-warnings' }),
      ),
    );
    await click(2);
    answer.release();

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'Restored explainers', description: null },
      ]),
    );
    expect(restoreRequests(h.fake)).toBe(1);
    expect(await rowNames()).toEqual(['limit-warningsPage · from features/']);
  });

  test('restoring the last entry hands focus to the entry above it by name', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    const answer = h.fake.hold('brains.trash.restore', { phase: 'answer' });
    onTestFinished(() => answer.release());

    await h.user.click(screen.getByRole('button', { name: 'Restore limit-warnings' }));
    await answer.reached;

    await vi.waitFor(() =>
      expect(document.activeElement?.textContent).toBe('explainers · 6 items'),
    );
  });

  test('restoring the only entry hands focus to the section title', async () => {
    const h = mountTrash({ entries: [EXPLAINERS] });
    await rowNames();
    const answer = h.fake.hold('brains.trash.restore', { phase: 'answer' });
    onTestFinished(() => answer.release());

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));
    await answer.reached;

    await vi.waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Deleted items' })),
    );
  });

  test('a refused restore puts focus back on the Restore button of the entry that comes back', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    h.fake.failNext('brains.trash.restore', { status: 409, code: 'PARENT_DELETED' });
    const answer = h.fake.hold('brains.trash.restore', { phase: 'answer' });
    onTestFinished(() => answer.release());

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));
    await answer.reached;
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('limit-warnings'));

    answer.release();

    await vi.waitFor(() => expect(shownToasts()).toHaveLength(1));
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Restore explainers' }),
      ),
    );
  });

  test('a refused restore leaves focus where the person moved it after the row left', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    h.fake.failNext('brains.trash.restore', { status: 409, code: 'PARENT_DELETED' });
    const answer = h.fake.hold('brains.trash.restore', { phase: 'answer' });
    onTestFinished(() => answer.release());
    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));
    await answer.reached;
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('limit-warnings'));
    await h.user.tab();
    const moved = screen.getByRole('button', { name: 'Restore limit-warnings' });
    expect(document.activeElement).toBe(moved);

    answer.release();

    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual([
        'explainers · 6 itemsFolder · from research/',
        'limit-warningsPage · from features/',
      ]),
    );
    expect(document.activeElement).toBe(moved);
  });

  test('a restore of an entry no longer in the trash keeps it out while the trash is read again and says so', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    h.fake.failNext('brains.trash.restore', { status: 404 });
    const check = h.fake.hold('brains.trash.list', { phase: 'request' });
    const reread = h.fake.hold('brains.trash.list', { phase: 'request' });
    onTestFinished(() => {
      check.release();
      reread.release();
    });

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));
    await check.reached;
    check.release();
    await reread.reached;

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't restore explainers",
          description: "It's no longer in the trash.",
        },
      ]),
    );
    await vi.waitFor(() => expect(h.queries.isMutating()).toBe(0));
    expect(await rowNames()).toEqual(['limit-warningsPage · from features/']);
  });

  test('a restore whose outcome is unknown ends on the next read even when the clock has not moved since it settled', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    h.fake.failNext('brains.trash.restore', { answer: 'none', applied: false });
    h.fake.failNext('brains.trash.list', { answer: 'none', applied: false });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    onTestFinished(() => clock.mockRestore());

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'warning',
          title: 'There was a problem restoring explainers',
          description: 'Reload the page to check whether it was restored.',
        },
      ]),
    );
    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual([
        'explainers · 6 itemsFolder · from research/',
        'limit-warningsPage · from features/',
      ]),
    );
  });

  test('takes it out of the trash and names where it landed when its name was taken', async () => {
    const h = mountTrash({
      entries: [EXPLAINERS, LIMIT_WARNINGS],
      restoredPaths: { [EXPLAINERS.id]: 'research/explainers-2' },
    });

    await h.user.click(await screen.findByRole('button', { name: 'Restore explainers' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'success',
          title: 'Restored explainers as explainers-2',
          description: 'The name explainers was already taken.',
        },
      ]),
    );
    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual(['limit-warningsPage · from features/']),
    );
  });

  test('a missing folder names the surviving parent where the item was restored', async () => {
    const entry = { ...EXPLAINERS, path: 'meeting\tminutes/drafts/explainers' };
    const h = mountTrash({
      entries: [entry],
      restoredPaths: { [entry.id]: 'meeting\tminutes/explainers' },
    });
    await h.user.click(await screen.findByRole('button', { name: 'Restore explainers' }));
    const notice = await screen.findByRole('dialog', {
      name: 'Restored explainers to meeting\\u0009minutes/',
    });
    expect(notice.querySelector('code')?.textContent).toBe('meeting\\u0009minutes/');
    expect(notice).toHaveAccessibleDescription(
      'The folder it was deleted from is no longer there.',
    );
  });

  test('a restore whose answer was lost but which landed is shown as restored', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] }, { brain: FOLDER });
    h.fake.failNext('brains.trash.restore', { answer: 'none', applied: true });

    await h.user.click(await screen.findByRole('button', { name: 'Restore explainers' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'Restored explainers', description: null },
      ]),
    );
    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual(['limit-warningsPage · from features/']),
    );
  });

  test('a skill whose name is taken stays in the trash and says how to restore it', async () => {
    const h = mountTrash({ entries: [RELEASE_NOTES] });
    h.fake.failNext('brains.trash.restore', {
      status: 409,
      data: { reason: 'already_exists' },
    });

    await h.user.click(await screen.findByRole('button', { name: 'Restore release-notes' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't restore release-notes",
          description:
            'A skill named release-notes already exists. Rename or delete it, then restore again.',
        },
      ]),
    );
    expect(await rowNames()).toEqual(['release-notesSkill · from .agents/skills/']);
  });

  test.each([
    {
      refusal: 'a taken name',
      failure: { status: 409, data: { reason: 'already_exists' } },
      words: 'Every name it could come back under is taken.',
    },
    {
      refusal: 'a deleted folder',
      failure: { status: 409, code: 'PARENT_DELETED' },
      words:
        'The folder it was deleted from is no longer there. Bring that folder back, then restore again.',
    },
    {
      refusal: 'a missing permission',
      failure: { status: 403 },
      words: "You can't restore items in this brain.",
    },
  ])('a restore refused for $refusal says why in words', async ({ failure, words }) => {
    const h = mountTrash({ entries: [LIMIT_WARNINGS] });
    await rowNames();
    h.fake.failNext('brains.trash.restore', failure);

    await h.user.click(screen.getByRole('button', { name: 'Restore limit-warnings' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'error', title: "Couldn't restore limit-warnings", description: words },
      ]),
    );
    expect(await rowNames()).toEqual(['limit-warningsPage · from features/']);
  });

  test('a restore refused while folder sync is paused shows the pause the app holds', async () => {
    const h = mountTrash({ entries: [LIMIT_WARNINGS] });
    await rowNames();
    setFolderSync({
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
      action: 'switch',
    });
    onTestFinished(() => setFolderSync(undefined));
    const reason = 'Server English that the app must not show.';
    h.fake.failNext('brains.trash.restore', {
      status: 409,
      message: reason,
      data: {
        reason: 'git_operation',
        type: 'urn:openknowledge:error:sync-not-active',
        committed: false,
      },
    });

    await h.user.click(screen.getByRole('button', { name: 'Restore limit-warnings' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't restore limit-warnings",
          description:
            'Folder sync is paused. The folder is on feature; this brain syncs from main.',
        },
      ]),
    );
    expect(await rowNames()).toEqual(['limit-warningsPage · from features/']);
  });

  test('a restore refused while Git holds the brain says so in the app’s own words', async () => {
    const h = mountTrash({ entries: [LIMIT_WARNINGS] });
    await rowNames();
    h.fake.failNext('brains.trash.restore', {
      status: 503,
      message:
        'The trash could not restore this item, so nothing was restored. OpenKnowledge did not restore this entry from the trash, since a Git operation is in progress in the brain. Restore it again once it ends.',
      data: { reason: 'git_operation', type: 'urn:openknowledge:error:git-operation-in-progress' },
    });

    await h.user.click(screen.getByRole('button', { name: 'Restore limit-warnings' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't restore limit-warnings",
          description: "Git is working in this brain's folder. Try again once Git finishes.",
        },
      ]),
    );
    expect(await rowNames()).toEqual(['limit-warningsPage · from features/']);
  });

  test('a restore refused because the reader may no longer change the trash says so and keeps the entry listed', async () => {
    const h = mountTrash({ entries: [EXPLAINERS] });
    await rowNames();
    h.fake.setBrainRole(RESEARCH.brainId, 'viewer');

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't restore explainers",
          description: "You can't restore items in this brain.",
        },
      ]),
    );
    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual(['explainers · 6 itemsFolder · from research/']),
    );
  });

  test('a restore refused because its folder was deleted keeps its undo step', async () => {
    const h = mountTrash({ entries: [LIMIT_WARNINGS] }, { brain: FOLDER });
    await rowNames();
    recordUndoStep(LIMIT_WARNINGS);
    h.fake.failNext('brains.trash.restore', { status: 409, code: 'PARENT_DELETED' });

    await h.user.click(screen.getByRole('button', { name: 'Restore limit-warnings' }));

    await vi.waitFor(() => expect(shownToasts()).toHaveLength(1));
    expect(hasFileOp('undo')).toBe(true);
  });

  test('an entry no longer in the trash, gone elsewhere, says so and leaves the list', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] }, { brain: FOLDER });
    await rowNames();
    const trash = trashOf(h.fake, FOLDER);
    trash.entries = trash.entries.filter((entry) => entry.id !== EXPLAINERS.id);

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't restore explainers",
          description: "It's no longer in the trash.",
        },
      ]),
    );
    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual(['limit-warningsPage · from features/']),
    );
  });

  test('a brain that is gone says it is no longer available', async () => {
    const h = mountTrash({ entries: [EXPLAINERS] }, { brain: FOLDER });
    await rowNames();
    h.fake.trash.delete(brainIdOnWire(FOLDER));

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'info', title: 'This brain is no longer available.', description: null },
      ]),
    );
  });

  test('drops the undo step for the entry it restored', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    recordUndoStep(EXPLAINERS);

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'Restored explainers', description: null },
      ]),
    );
    expect(hasFileOp('undo')).toBe(false);
  });

  test('keeps the undo step of an entry it did not restore', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    recordUndoStep(LIMIT_WARNINGS);

    await h.user.click(screen.getByRole('button', { name: 'Restore explainers' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'Restored explainers', description: null },
      ]),
    );
    expect(hasFileOp('undo')).toBe(true);
  });

  test('a restore that would land on a credentials file says why without a retry promise and its undo step goes', async () => {
    const h = mountTrash({ entries: [LIMIT_WARNINGS] });
    await rowNames();
    recordUndoStep(LIMIT_WARNINGS);
    h.fake.failNext('brains.trash.restore', {
      status: 400,
      data: { reason: 'reserved_name' },
    });

    await h.user.click(screen.getByRole('button', { name: 'Restore limit-warnings' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't restore limit-warnings",
          description: "It would come back as a credentials file, which the brain doesn't store.",
        },
      ]),
    );
    expect(hasFileOp('undo')).toBe(false);
  });

  test('an entry that changed since the list loaded is refused without a retry promise and its undo step goes', async () => {
    const h = mountTrash({ entries: [LIMIT_WARNINGS] });
    await rowNames();
    recordUndoStep(LIMIT_WARNINGS);
    h.fake.failNext('brains.trash.restore', {
      status: 409,
      data: { reason: 'trash_entry_stale' },
    });

    await h.user.click(screen.getByRole('button', { name: 'Restore limit-warnings' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'error',
          title: "Couldn't restore limit-warnings",
          description: 'It changed since this list loaded.',
        },
      ]),
    );
    expect(hasFileOp('undo')).toBe(false);
  });
});

describe('deleting for good', () => {
  test('an empty folder shows no item count and its confirmation does not count items', async () => {
    const archive = trashEntry('trash-archive', 'folder', 'research/archive', 3, 0);
    const h = mountTrash({ entries: [archive] });

    expect(await rowNames()).toEqual(['archiveFolder · from research/']);
    await h.user.click(screen.getByRole('button', { name: 'Permanently delete archive' }));

    expect(
      await screen.findByRole('alertdialog', { name: 'Permanently delete archive?' }),
    ).toHaveAccessibleDescription(
      'archive will be permanently deleted. You can’t restore it after this.',
    );
  });

  test.each(BRAINS)(
    'on %s, one entry, once confirmed, leaves the trash and the undo step for it is dropped',
    async (_kind, brain) => {
      const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] }, { brain });
      await rowNames();
      recordUndoStep(LIMIT_WARNINGS);
      expect(hasFileOp('undo')).toBe(true);

      await h.user.click(screen.getByRole('button', { name: 'Permanently delete limit-warnings' }));
      const dialog = await screen.findByRole('alertdialog', {
        name: 'Permanently delete limit-warnings?',
      });
      await h.user.click(within(dialog).getByRole('button', { name: 'Permanently delete' }));

      await vi.waitFor(() =>
        expect(shownToasts()).toEqual([
          { type: 'success', title: 'limit-warnings permanently deleted', description: null },
        ]),
      );
      await vi.waitFor(async () =>
        expect(await rowNames()).toEqual(['explainers · 6 itemsFolder · from research/']),
      );
      expect(hasFileOp('undo')).toBe(false);
    },
  );

  test.each([
    ['macOS', 'MacIntel', ` ${FILES_NOTE}`],
    ['Linux', 'Linux x86_64', ` ${FILES_NOTE}`],
    ['Windows', 'Win32', ` ${WINDOWS_FILES_NOTE}`],
  ])(
    'on a folder brain viewed on %s, the confirmations say where files go once deleted for good',
    async (_platform, navigatorPlatform, note) => {
      const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue(navigatorPlatform);
      onTestFinished(() => platform.mockRestore());
      const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] }, { brain: FOLDER });
      await rowNames();

      await h.user.click(screen.getByRole('button', { name: 'Permanently delete limit-warnings' }));
      const one = await screen.findByRole('alertdialog', {
        name: 'Permanently delete limit-warnings?',
      });
      expect(one).toHaveAccessibleDescription(
        `limit-warnings will be permanently deleted. You can’t restore it after this.${note}`,
      );
      await h.user.click(within(one).getByRole('button', { name: 'Cancel' }));

      await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
      const all = await screen.findByRole('alertdialog', { name: 'Empty the trash?' });
      expect(all).toHaveAccessibleDescription(
        `All 7 items will be permanently deleted. You can’t restore them after this.${note}`,
      );
    },
  );

  test('deleting another entry keeps the undo step of the one still in the trash', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    recordUndoStep(EXPLAINERS);

    await h.user.click(screen.getByRole('button', { name: 'Permanently delete limit-warnings' }));
    const dialog = await screen.findByRole('alertdialog');
    await h.user.click(within(dialog).getByRole('button', { name: 'Permanently delete' }));

    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual(['explainers · 6 itemsFolder · from research/']),
    );
    expect(hasFileOp('undo')).toBe(true);
  });

  test.each(BRAINS)(
    'on %s, emptying the trash, once confirmed, leaves it empty and drops every undo step',
    async (_kind, brain) => {
      const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] }, { brain });
      await rowNames();
      recordUndoStep(EXPLAINERS);
      recordUndoStep(LIMIT_WARNINGS);

      await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Empty the trash?' });
      expect(dialog).toHaveAccessibleDescription(
        brain === FOLDER
          ? `All 7 items will be permanently deleted. You can’t restore them after this. ${FILES_NOTE}`
          : 'All 7 items will be permanently deleted. You can’t restore them after this.',
      );
      await h.user.click(within(dialog).getByRole('button', { name: 'Empty trash' }));

      expect(await screen.findByText('Nothing in the trash')).toBeVisible();
      expect(shownToasts()).toEqual([
        { type: 'success', title: 'Trash emptied', description: null },
      ]);
      expect(hasFileOp('undo')).toBe(false);
    },
  );

  test('an empty that leaves entries in the trash says so and keeps their undo steps', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS], entriesEmptyLeaves: 1 });
    await rowNames();
    recordUndoStep(EXPLAINERS);

    await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Empty the trash?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Empty trash' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toEqual([
        {
          type: 'warning',
          title: "Some items couldn't be deleted",
          description: "They're still in the trash. Try again.",
        },
      ]),
    );
    expect(hasFileOp('undo')).toBe(true);
  });
});

describe('where focus goes once a confirmation closes', () => {
  function trashTitle() {
    return screen.getByRole('heading', { name: 'Deleted items' });
  }

  function listedBehindDialog() {
    const table = screen.getByRole('table', { name: 'Trash', hidden: true });
    return within(table).getAllByRole('row', { hidden: true }).slice(1);
  }

  async function confirm(h: ReturnType<typeof mountTrash>, action: string) {
    const dialog = await screen.findByRole('alertdialog');
    await h.user.click(within(dialog).getByRole('button', { name: action }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  }

  test('deleting one entry while others stay puts focus on the trash title', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();

    await h.user.click(screen.getByRole('button', { name: 'Permanently delete limit-warnings' }));
    await confirm(h, 'Permanently delete');

    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual(['explainers · 6 itemsFolder · from research/']),
    );
    await vi.waitFor(() => expect(trashTitle()).toHaveFocus());
  });

  test('deleting the last entry puts focus on the trash title', async () => {
    const h = mountTrash({ entries: [LIMIT_WARNINGS] });
    await rowNames();

    await h.user.click(screen.getByRole('button', { name: 'Permanently delete limit-warnings' }));
    await confirm(h, 'Permanently delete');

    expect(await screen.findByText('Nothing in the trash')).toBeVisible();
    await vi.waitFor(() => expect(trashTitle()).toHaveFocus());
  });

  test('emptying the trash puts focus on the trash title', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();

    await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
    await confirm(h, 'Empty trash');

    expect(await screen.findByText('Nothing in the trash')).toBeVisible();
    await vi.waitFor(() => expect(trashTitle()).toHaveFocus());
  });

  test('a permanently deleted entry leaves the trash as soon as the delete is confirmed, while the trash is still being read again', async () => {
    const h = mountTrash({ entries: [LIMIT_WARNINGS] });
    await rowNames();
    const reread = h.fake.hold('brains.trash.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(screen.getByRole('button', { name: 'Permanently delete limit-warnings' }));
    await confirm(h, 'Permanently delete');
    await reread.reached;

    expect(await screen.findByText('Nothing in the trash')).toBeVisible();
    await vi.waitFor(() => expect(trashTitle()).toHaveFocus());
  });

  test('an emptied trash shows nothing in it as soon as the empty is confirmed, while the trash is still being read again', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    const reread = h.fake.hold('brains.trash.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
    await confirm(h, 'Empty trash');
    await reread.reached;

    expect(await screen.findByText('Nothing in the trash')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Empty trash' })).toBeNull();
    await vi.waitFor(() => expect(trashTitle()).toHaveFocus());
  });

  test('an empty that leaves entries in the trash keeps every entry listed while the trash is read again', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS], entriesEmptyLeaves: 1 });
    await rowNames();
    const reread = h.fake.hold('brains.trash.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
    await confirm(h, 'Empty trash');
    await reread.reached;

    expect(await rowNames()).toHaveLength(2);
    reread.release();
    await vi.waitFor(async () => expect(await rowNames()).toHaveLength(1));
  });

  test('an empty the server refuses keeps every entry listed and says why', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    h.fake.failNext('brains.trash.empty', { status: 403 });
    const reread = h.fake.hold('brains.trash.list', { phase: 'request' });
    onTestFinished(() => reread.release());

    await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Empty the trash?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Empty trash' }));
    await reread.reached;

    expect(await within(dialog).findByText("You can't empty this brain's trash.")).toBeVisible();
    expect(listedBehindDialog()).toHaveLength(2);
  });

  test('an empty whose answer never arrives keeps every entry listed and says it is unclear', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    h.fake.failNext('brains.trash.empty', { answer: 'none', applied: false });
    h.fake.failNext('brains.trash.list', { answer: 'none', applied: false });

    await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Empty the trash?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Empty trash' }));

    expect(
      await within(dialog).findByText(
        "It isn't clear whether the trash was emptied. Reload the page to check.",
      ),
    ).toBeVisible();
    expect(listedBehindDialog()).toHaveLength(2);
  });

  test('a delete whose trash is read again only after its confirmation closed still ends on the trash title', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    const reread = h.fake.hold('brains.trash.list');

    await h.user.click(screen.getByRole('button', { name: 'Permanently delete limit-warnings' }));
    await confirm(h, 'Permanently delete');
    await reread.reached;
    reread.release();

    await vi.waitFor(async () =>
      expect(await rowNames()).toEqual(['explainers · 6 itemsFolder · from research/']),
    );
    await vi.waitFor(() => expect(trashTitle()).toHaveFocus());
  });

  test('an empty whose trash is read again only after its confirmation closed still ends on the trash title', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    const reread = h.fake.hold('brains.trash.list');

    await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
    await confirm(h, 'Empty trash');
    await reread.reached;
    reread.release();

    expect(await screen.findByText('Nothing in the trash')).toBeVisible();
    await vi.waitFor(() => expect(trashTitle()).toHaveFocus());
  });

  test('cancelling a delete returns focus to the button that opened it', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS] });
    await rowNames();
    const opener = screen.getByRole('button', { name: 'Permanently delete limit-warnings' });

    await h.user.click(opener);
    await confirm(h, 'Cancel');

    await vi.waitFor(() => expect(opener).toHaveFocus());
  });

  test('an empty that leaves entries in the trash returns focus to Empty trash', async () => {
    const h = mountTrash({ entries: [EXPLAINERS, LIMIT_WARNINGS], entriesEmptyLeaves: 1 });
    await rowNames();

    await h.user.click(screen.getByRole('button', { name: 'Empty trash' }));
    await confirm(h, 'Empty trash');

    await vi.waitFor(() => expect(shownToasts()).toHaveLength(1));
    await vi.waitFor(() =>
      expect(screen.getByRole('button', { name: 'Empty trash' })).toHaveFocus(),
    );
  });
});
