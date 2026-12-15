import { CLOUD_FOLDER_ASSET_NOTICE_REASONS } from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  activityRow,
  BRAIN_URL,
  folderState,
  inFolderSyncSettings,
  installDesktop,
  openBadge,
  openFolderSyncSettings,
  renderFolderSync,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';
import { cloudFolderStateIsRead } from '@/lib/cloud-folder-state';

afterEach(() => {
  uninstallDesktop();
});

describe('Folder sync settings notices', () => {
  test('lists only notices about decisions on files and errors, newest first, with a relative time', async () => {
    const now = Date.now();
    installDesktop(
      folderState({
        activity: [
          activityRow({ id: 'reached', path: 'notes/today.md', kind: 'reached-cloud', at: now }),
          activityRow({
            id: 'kept',
            path: 'media/photo.png',
            kind: 'info',
            reason: 'asset-kept-both',
            at: now - 60_000,
          }),
          activityRow({ id: 'down', path: 'notes/yesterday.md', kind: 'downloaded', at: now }),
          activityRow({
            id: 'failed',
            path: 'notes/broken.md',
            kind: 'error',
            detail: 'the cloud refused the write',
            at: now - 3 * 60_000,
          }),
          activityRow({ id: 'new', path: 'notes/new.md', kind: 'created-locally', at: now }),
        ],
      }),
    );
    renderFolderSync();

    const list = await screen.findByRole('list', { name: 'Folder sync notices' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      "Kept both your copy and the cloud's version of media/photo.png1 minute ago",
      'notes/broken.mdErrorthe cloud refused the write3 minutes ago',
    ]);
  });

  test.each([
    'downloaded',
    'syncing',
    'reached-cloud',
    'created-locally',
    'renamed',
    'deleted',
    'stuck',
    'unstuck',
    'repaired',
  ] as const)('a routine %s row is not listed and shows nothing in the header', async (kind) => {
    installDesktop(folderState({ unseen: 1, activity: [activityRow({ kind, unseen: true })] }));
    renderFolderSync({ at: 'editor' });
    await vi.waitFor(() => expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(true));
    await act(async () => {});
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();

    uninstallDesktop();
    installDesktop(folderState({ unseen: 1, activity: [activityRow({ kind, unseen: true })] }));
    renderFolderSync();
    await screen.findByTestId('folder-sync-status');
    expect(screen.queryByRole('list', { name: 'Folder sync notices' })).toBeNull();
  });

  test.each([
    [
      'delete-lost-to-edit',
      null,
      'Brought back notes/today.md — it changed in the cloud after you deleted it',
    ],
    [
      'create-collision-suffixed',
      'notes/today (local).md',
      'Renamed to notes/today (local).md — the cloud already had a notes/today.md',
    ],
    ['something-new', null, 'Handled automatically'],
    ['asset-duplicate', 'media/banner.png', 'Handled automatically'],
  ] as const)('an info row for %s explains itself', async (reason, detail, copy) => {
    installDesktop(folderState({ activity: [activityRow({ kind: 'info', reason, detail })] }));
    renderFolderSync();

    expect((await screen.findByTestId('cloud-folder-notices')).textContent).toContain(copy);
  });

  test.each([
    [
      'asset-kept-both',
      'media/photo (1).png',
      "Kept your copy as media/photo (1).png. The cloud's version is at media/photo.png",
    ],
    [
      'asset-case-kept',
      'media/Photo.png',
      'Kept your spelling media/photo.png. The cloud spells it media/Photo.png',
    ],
    [
      'asset-case-kept',
      null,
      'Kept your spelling media/photo.png. The cloud spells it differently',
    ],
    [
      'asset-rename-target-occupied',
      'media/old.png',
      "Couldn't move media/old.png to media/photo.png because another file is already there",
    ],
    [
      'asset-path-held-by-document',
      null,
      'The cloud has a document and a file both named media/photo.png. Only the document syncs here',
    ],
    [
      'asset-path-contested',
      null,
      "Couldn't tell which cloud file media/photo.png belongs to, so it won't sync. Rename it to sync it as a new file",
    ],
    [
      'asset-trashed',
      '/state/trash/2026-09-22T10-00-00-000Z/media/photo.png',
      'media/photo.png was deleted in the cloud. A copy is in the sync trash',
    ],
    ['asset-uploads-waiting', null, 'The cloud is busy. Uploads will resume on their own'],
    [
      'asset-storage-full',
      null,
      "The cloud is out of storage. New files will upload once there's room",
    ],
    [
      'asset-storage-quota-exceeded',
      '100 GB',
      'media/photo.png is waiting to upload. This brain has reached its 100 GB storage limit',
    ],
    [
      'asset-storage-quota-exceeded',
      null,
      'media/photo.png is waiting to upload. This brain has reached its storage limit',
    ],
    ['asset-uploads-resumed', null, 'Uploads resumed. The cloud has room again'],
  ] as const)('an asset info row for %s says what happened', async (reason, detail, copy) => {
    installDesktop(
      folderState({
        activity: [activityRow({ kind: 'info', path: 'media/photo.png', reason, detail })],
      }),
    );
    renderFolderSync();

    expect((await screen.findByTestId('cloud-folder-notices')).textContent).toContain(copy);
  });

  test('no asset notice, with or without a detail, reads as handled automatically', async () => {
    const rows = CLOUD_FOLDER_ASSET_NOTICE_REASONS.flatMap((reason) => [
      activityRow({
        id: `${reason}-detail`,
        kind: 'info',
        path: 'media/photo.png',
        reason,
        detail: 'media/other.png',
      }),
      activityRow({ id: `${reason}-bare`, kind: 'info', path: 'media/photo.png', reason }),
    ]);
    const bridge = installDesktop(folderState({ activity: [] }));
    renderFolderSync();
    await screen.findByTestId('folder-sync-path');

    for (const row of rows) {
      act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ activity: [row] }) }));
      const items = within(await screen.findByTestId('cloud-folder-notices')).getAllByRole(
        'listitem',
      );
      expect(items).toHaveLength(1);
      expect(items[0]?.textContent).not.toContain('Handled automatically');
    }
  });

  test('a collision row names the destination path the host sent', async () => {
    installDesktop(
      folderState({
        activity: [
          activityRow({
            id: 'collision',
            path: 'notes/plan.md',
            kind: 'info',
            reason: 'create-collision-suffixed',
            detail: 'notes/plan (local).md',
          }),
        ],
      }),
    );
    renderFolderSync();

    const list = await screen.findByTestId('cloud-folder-notices');
    expect(list.textContent).toContain(
      'Renamed to notes/plan (local).md — the cloud already had a notes/plan.md',
    );
  });

  test.each([[null], ['']] as const)(
    'a collision row with no destination path falls back for %p',
    async (detail) => {
      installDesktop(
        folderState({
          activity: [
            activityRow({
              id: 'collision-blank',
              path: 'notes/plan.md',
              kind: 'info',
              reason: 'create-collision-suffixed',
              detail,
            }),
          ],
        }),
      );
      renderFolderSync();

      const list = await screen.findByTestId('cloud-folder-notices');
      expect(list.textContent).toContain('Handled automatically');
      expect(list.textContent).not.toContain('Renamed to');
    },
  );

  test('an error row shows the reason the host gave', async () => {
    installDesktop(
      folderState({
        activity: [
          activityRow({
            id: 'att',
            path: 'notes/conflicted.md',
            kind: 'error',
            detail: 'two versions of this file disagree',
          }),
        ],
      }),
    );
    renderFolderSync();

    const detail = await screen.findByTestId('cloud-folder-notice-detail');
    expect(detail.textContent).toBe('two versions of this file disagree');
    expect(detail.getAttribute('title')).toBe('two versions of this file disagree');
  });

  test('an error row never shows an internal code: a known cause is put in words, and a code or a blank detail reads as a plain line', async () => {
    installDesktop(
      folderState({
        activity: [
          activityRow({
            id: 'disk',
            kind: 'error',
            path: '',
            reason: 'disk-full',
            detail: 'disk-full',
          }),
          activityRow({ id: 'code', kind: 'error', path: '', detail: 'write-target-refused' }),
          activityRow({ id: 'blank', kind: 'error', path: '', detail: '   ' }),
          activityRow({ id: 'none', kind: 'error', path: '', detail: null }),
          activityRow({
            id: 'words',
            kind: 'error',
            path: '',
            detail: 'Folder sync is holding new changes until it can check the Cloud server again.',
          }),
        ],
      }),
    );
    renderFolderSync();

    const list = await screen.findByRole('list', { name: 'Folder sync notices' });
    expect(
      within(list)
        .getAllByTestId('cloud-folder-notice-detail')
        .map((detail) => detail.textContent),
    ).toEqual([
      'Free up disk space to continue',
      'Folder sync ran into a problem',
      'Folder sync ran into a problem',
      'Folder sync ran into a problem',
      'Folder sync is holding new changes until it can check the Cloud server again.',
    ]);
    expect(list.textContent).not.toMatch(/disk-full|write-target-refused/);
  });

  test.each([
    [
      'a missing folder',
      folderState({
        phase: 'paused',
        pauseReason: 'folder-missing',
        safety: {
          bindingId: 'binding-1',
          generation: 3,
          phase: 'paused',
          holds: [{ kind: 'root-missing', since: 1, detail: { cause: 'absent' } }],
          rescanRequired: false,
        },
      }),
      'folder-missing',
    ],
    ['a full disk', folderState({ phase: 'paused', pauseReason: 'disk-full' }), 'disk-full'],
  ])(
    '%s lists no error row that only repeats what the page already says',
    async (_case, state, reason) => {
      installDesktop({
        ...state,
        activity: [activityRow({ id: 'repeat', kind: 'error', path: '', reason, detail: reason })],
      });
      renderFolderSync({ badge: false });

      const page = await screen.findByRole('region', { name: 'Folder sync' });
      await screen.findByTestId('folder-sync-path');
      expect(screen.queryByRole('list', { name: 'Folder sync notices' })).toBeNull();
      expect(page.textContent).not.toContain(reason);
    },
  );

  test('a detail an info row does not explain itself with is left out', async () => {
    installDesktop(
      folderState({
        activity: [
          activityRow({
            kind: 'info',
            reason: 'delete-lost-to-edit',
            detail: 'internal bookkeeping',
          }),
        ],
      }),
    );
    renderFolderSync();

    const list = await screen.findByTestId('cloud-folder-notices');
    expect(list.textContent).toContain('Brought back notes/today.md');
    expect(list.textContent).not.toContain('internal bookkeeping');
  });

  test('caps the notices at twenty rows', async () => {
    installDesktop(
      folderState({
        activity: Array.from({ length: 34 }, (_, index) =>
          activityRow({
            id: `row-${index}`,
            path: `media/${index}.png`,
            kind: 'info',
            reason: 'asset-kept-both',
          }),
        ),
      }),
    );
    renderFolderSync();

    const list = await screen.findByTestId('cloud-folder-notices');
    expect(list.querySelectorAll('li').length).toBe(20);
  });

  test('an unseen notice shows the quiet icon with a dot, opening it marks nothing seen, and Folder settings does', async () => {
    const bridge = installDesktop(
      folderState({
        unseen: 1,
        activity: [activityRow({ id: 'unseen-row', kind: 'info', reason: null, unseen: true })],
      }),
    );
    const { router } = renderFolderSync({ at: 'editor' });

    const trigger = await screen.findByRole('button', { name: 'Folder sync: In sync' });
    expect(trigger.textContent).toBe('');
    expect(screen.getByTestId('folder-link-unseen')).toBeTruthy();

    await userEvent.click(trigger);
    expect((await screen.findByTestId('cloud-folder-needs-you')).textContent).toBe(
      '1 new notice about your files',
    );
    expect(bridge.markFolderSeen).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('link', { name: 'Folder settings' }));
    await expect.poll(() => inFolderSyncSettings(router)).toBe(true);
    expect(await screen.findByRole('list', { name: 'Folder sync notices' })).toBeVisible();
    await waitFor(() => {
      expect(bridge.markFolderSeen).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
    });
  });

  test('a settings search that draws Folder sync to look for matches marks no notice seen', async () => {
    const bridge = installDesktop(
      folderState({
        unseen: 1,
        activity: [activityRow({ id: 'unseen-row', kind: 'info', reason: null, unseen: true })],
      }),
    );
    renderFolderSync({ search: 'qqzz' });

    await vi.waitFor(() => expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(true));
    await act(async () => {});

    expect(bridge.markFolderSeen).not.toHaveBeenCalled();
  });

  test('rows that arrive while Folder sync settings is open are marked seen there', async () => {
    const bridge = installDesktop(folderState());
    renderFolderSync();
    await screen.findByTestId('folder-sync-path');
    expect(bridge.markFolderSeen).not.toHaveBeenCalled();

    act(() => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({
          unseen: 1,
          activity: [
            activityRow({
              id: 'late-row',
              kind: 'info',
              reason: 'delete-lost-to-edit',
              unseen: true,
            }),
          ],
        }),
      });
    });

    await waitFor(() => {
      expect(bridge.markFolderSeen).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
    });
    expect(screen.getByRole('list', { name: 'Folder sync notices' }).textContent).toContain(
      'Brought back notes/today.md',
    );
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
  });

  test('a notice seen in settings no longer shows the header icon when the person goes back', async () => {
    installDesktop(
      folderState({
        unseen: 1,
        activity: [activityRow({ id: 'unseen-row', kind: 'info', reason: null, unseen: true })],
      }),
    );
    const { router } = renderFolderSync({ at: 'editor' });
    expect(await screen.findByTestId('folder-link-unseen')).toBeTruthy();
    await openFolderSyncSettings(router);
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-badge')).toBeNull());
  });
});

const RAW_UNSAFE_NAME_CHARACTER = /[\p{Cc}\p{Bidi_Control}]/u;
const PAGE_FORMATTING_WHITESPACE = /^[\t\n ]*$/;

function titled(row: HTMLElement | undefined, title: string): HTMLElement | undefined {
  return [...(row?.querySelectorAll<HTMLElement>('[title]') ?? [])].find(
    (element) => element.getAttribute('title') === title,
  );
}

function rawUnsafeNameHits(root: HTMLElement): string[] {
  const hits: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    if (PAGE_FORMATTING_WHITESPACE.test(text)) continue;
    if (RAW_UNSAFE_NAME_CHARACTER.test(text)) hits.push(`text:${text}`);
  }
  for (const element of root.querySelectorAll('[title], [aria-label]')) {
    for (const attribute of ['title', 'aria-label']) {
      const value = element.getAttribute(attribute);
      if (value !== null && RAW_UNSAFE_NAME_CHARACTER.test(value))
        hits.push(`@${attribute}:${value}`);
    }
  }
  return hits;
}

describe('Folder sync names holding control or bidi characters', () => {
  test('every notice shows the names it carries escaped, in its text and its title', async () => {
    installDesktop(
      folderState({
        folder: '/Users/ada/Field\u202Eston',
        lastError: 'Could not read c1\u0085ctl.txt',
        activity: [
          activityRow({ id: 'bidi', path: 'invoice\u202Egpj.exe', kind: 'error', detail: null }),
          activityRow({
            id: 'c1',
            path: 'c1\u0085ctl.txt',
            kind: 'error',
            detail: 'c1\u0085ctl.txt is held',
          }),
          activityRow({
            id: 'trashed',
            path: 'media/old\u202Egnp.exe',
            kind: 'info',
            reason: 'asset-trashed',
            detail: '/state/trash/media/old\u202Egnp.exe',
          }),
          activityRow({
            id: 'collision',
            path: 'notes/plan\u202Edm.exe',
            kind: 'info',
            reason: 'create-collision-suffixed',
            detail: 'notes/plan (local)\u202Edm.exe',
          }),
        ],
      }),
    );
    renderFolderSync();

    const list = await screen.findByTestId('cloud-folder-notices');
    expect(rawUnsafeNameHits(list)).toEqual([]);
    const [bidiRow, c1Row, trashedRow, collisionRow] = within(list).getAllByRole('listitem');
    expect(bidiRow?.textContent).toContain('invoice\\u202egpj.exe');
    expect(titled(bidiRow, 'invoice\\u202egpj.exe')?.textContent).toBe('invoice\\u202egpj.exe');
    expect(c1Row?.textContent).toContain('c1\\u0085ctl.txt');
    expect(trashedRow?.textContent).toContain(
      'media/old\\u202egnp.exe was deleted in the cloud. A copy is in the sync trash',
    );
    expect(collisionRow?.textContent).toContain(
      'Renamed to notes/plan (local)\\u202edm.exe — the cloud already had a notes/plan\\u202edm.exe',
    );
    const folder = screen.getByTestId('folder-sync-path');
    expect(folder.textContent).toBe('/Users/ada/Field\\u202eston');
    expect(folder.getAttribute('title')).toBe('/Users/ada/Field\\u202eston');
    expect(screen.getByText('Could not read c1\\u0085ctl.txt')).toBeVisible();
    expect(rawUnsafeNameHits(document.body)).toEqual([]);
  });

  test('the header popover shows the folder path escaped too', async () => {
    installDesktop(
      folderState({
        folder: '/Users/ada/Field\u202Eston',
        unseen: 1,
        activity: [activityRow({ id: 'unseen', kind: 'info', reason: null, unseen: true })],
      }),
    );
    renderFolderSync({ at: 'editor' });
    await openBadge();

    const folder = await screen.findByTestId('cloud-folder-path');
    expect(folder.textContent).toBe('/Users/ada/Field\\u202eston');
    expect(folder.getAttribute('title')).toBe('/Users/ada/Field\\u202eston');
    expect(rawUnsafeNameHits(document.body)).toEqual([]);
  });
});
