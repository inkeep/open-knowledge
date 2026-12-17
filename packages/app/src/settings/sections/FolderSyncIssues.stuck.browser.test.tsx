import {
  CLOUD_FOLDER_ASSET_HOLD_REASONS,
  type CloudAssetStatusEntry,
  type CloudConvertWaitingCause,
  type CloudFolderConflictShape,
  type CloudFolderStuckDoc,
  type CloudFolderStuckReason,
  carriedHoldDetail,
  REJECTED_ATTACHMENT_CHANGE_DETAIL,
  REJECTED_NEW_ATTACHMENT_DETAIL,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { createBrowserHistory } from '@tanstack/react-router';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  activityRow,
  BRAIN_URL,
  folderState,
  inFolderSyncSettings,
  installDesktop,
  LEGACY_RECOVERY,
  openBadge,
  openFolderSyncSettings,
  renderFolderSync,
  SETTINGS_PATH,
  stuckDoc,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { dismissedCloudFolderIncidents } from '@/lib/cloud-folder-dismissals';
import { getCloudFolderState } from '@/lib/cloud-folder-state';
import { takeReportBugPrefill } from '@/lib/report-bug-prefill';
import { toast } from '@/lib/toast';

const shownNotices = vi.hoisted(() => [] as import('@/lib/toast').Notice[]);

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        shownNotices.push(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  uninstallDesktop();
  toast.clearAll();
  shownNotices.length = 0;
});

function renderFolderSyncOverDocument() {
  const previousAddress = window.location.href;
  const previousState: unknown = window.history.state;
  window.history.replaceState(null, '', `${SETTINGS_PATH}#/notes/previous`);
  const history = createBrowserHistory();
  let openedRoute = currentRoute();
  const unsubscribe = subscribeRoute(() => {
    openedRoute = currentRoute();
  });
  onTestFinished(() => {
    unsubscribe();
    history.destroy();
    window.history.replaceState(previousState, '', previousAddress);
  });
  return { ...renderFolderSync({ history }), openedRoute: () => openedRoute };
}

describe('Folder sync settings: files that are not syncing', () => {
  test('a conflict row offers only Resolve and leaves the resolution to the diff view', async () => {
    const bridge = installDesktop(folderState({ phase: 'needs-attention', stuck: [stuckDoc()] }));
    const { router } = renderFolderSyncOverDocument();

    const list = await screen.findByTestId('cloud-folder-stuck');
    expect(list.textContent).toContain('notes/plan.md');
    expect((await screen.findByTestId('cloud-folder-stuck-reason')).textContent).toBe(
      'You and the cloud both changed this file',
    );

    expect(
      Array.from(list.querySelectorAll('a, button'), (control) => control.textContent),
    ).toEqual(['Resolve']);
    await page.getByRole('link', { name: 'Resolve notes/plan.md' }).click();
    await expect.poll(() => inFolderSyncSettings(router)).toBe(false);
    expect(router.state.location.hash).toBe('/notes/plan.md');
    await waitFor(() => {
      expect(screen.queryByTestId('cloud-folder-stuck')).toBeNull();
    });
    expect(bridge.resolveFolderDoc).not.toHaveBeenCalled();
  });

  test('Resolve leaves settings for the conflicted document in the editor', async () => {
    installDesktop(folderState({ phase: 'needs-attention', stuck: [stuckDoc()] }));
    const { router, openedRoute } = renderFolderSyncOverDocument();
    expect(inFolderSyncSettings(router)).toBe(true);

    await page.getByRole('link', { name: 'Resolve notes/plan.md' }).click();
    await expect.poll(() => inFolderSyncSettings(router)).toBe(false);
    expect(router.state.location.hash).toBe('/notes/plan.md');
    await expect.poll(openedRoute).toBe('#/notes/plan.md');
  });

  test('Open in cloud leaves settings for the document whose cloud copy has conflict markers', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [stuckDoc({ reason: 'cloud-conflict-markers', shape: null })],
      }),
    );
    const { router, openedRoute } = renderFolderSyncOverDocument();

    await page.getByRole('link', { name: 'Open in cloud notes/plan.md' }).click();
    await expect.poll(() => inFolderSyncSettings(router)).toBe(false);
    expect(router.state.location.hash).toBe('/notes/plan.md');
    await expect.poll(openedRoute).toBe('#/notes/plan.md');
  });

  test('a modify-delete conflict reads as a cloud deletion', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [stuckDoc({ shape: 'modify-delete' })],
      }),
    );
    renderFolderSync();

    expect((await screen.findByTestId('cloud-folder-stuck-reason')).textContent).toBe(
      'You changed this file, but it was deleted in the cloud',
    );
  });

  test('a system-owned row reads as retrying and offers no action', async () => {
    installDesktop(
      folderState({
        phase: 'repairing',
        stuck: [stuckDoc({ owner: 'system', reason: 'internal', shape: null })],
      }),
    );
    renderFolderSync();

    expect((await screen.findByTestId('cloud-folder-stuck-reason')).textContent).toBe('Retrying');
    expect(screen.queryByTestId('cloud-folder-stuck-repair')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-stuck-retry')).toBeNull();
  });

  test('cloud conflict markers point at the cloud editor and offer Retry', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [stuckDoc({ reason: 'cloud-conflict-markers', shape: null })],
      }),
    );
    renderFolderSync();

    expect((await screen.findByTestId('cloud-folder-stuck-reason')).textContent).toBe(
      'The cloud copy has conflict markers; fix it in the cloud editor',
    );
    await userEvent.click(await screen.findByTestId('cloud-folder-stuck-retry'));
    expect(bridge.retryFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/plan.md',
    });
  });

  test('a refused path only offers the folder', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [stuckDoc({ reason: 'path-refused', shape: null })],
      }),
    );
    renderFolderSync();

    expect((await screen.findByTestId('cloud-folder-stuck-reason')).textContent).toBe(
      "Couldn't sync this path. Check that it's included in sync and stays inside the folder.",
    );
    expect(screen.queryByTestId('cloud-folder-stuck-retry')).toBeNull();
    await userEvent.click(await screen.findByTestId('cloud-folder-stuck-open-folder'));
    expect(bridge.openFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
  });

  test('a permission failure offers the folder and a retry', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [stuckDoc({ reason: 'permission', shape: null })],
      }),
    );
    renderFolderSync();

    expect((await screen.findByTestId('cloud-folder-stuck-reason')).textContent).toBe(
      "OpenKnowledge can't access this file — check the permissions on it and its folder",
    );
    expect(await screen.findByTestId('cloud-folder-stuck-retry')).toBeTruthy();
    expect(await screen.findByTestId('cloud-folder-stuck-open-folder')).toBeTruthy();
  });

  test.each([
    ['unsupported-file', "The cloud can't store this kind of file"],
    ['name-refused', "The cloud won't accept this file's name. Rename it to sync it"],
    ['empty-file', 'This file was emptied, so the cloud keeps its earlier copy'],
    [
      'local-copy-damaged',
      "The copy of this file on this device is damaged, so it wasn't uploaded",
    ],
  ] as const)('an asset held for %s says why and offers only the folder', async (reason, copy) => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason,
            shape: null,
            documentPath: 'asset:media/clip.mov',
            relPath: 'media/clip.mov',
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(copy);
    expect(
      within(row)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Open folder']);
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-open-folder'));
    expect(bridge.openFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
  });

  test('a page refused because a folder it is in has decomposed accents says the folder may be the refused name, and Copy details names it', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const folder = 'Résumés'.normalize('NFD');
    const detail = `'${folder}/notes.md' stays on this computer because '${folder}' has decomposed accents`;
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'name-refused',
            shape: null,
            documentPath: `${folder}/notes.md`,
            relPath: `${folder}/notes.md`,
            detail,
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "The cloud won't accept the name of this file or of a folder it's in. Rename the file or folder to sync it",
    );
    const details = within(row).getByRole('button', {
      name: `Copy details for ${folder}/notes.md`,
    });
    await userEvent.click(details);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalled();
    });
    expect(String(writeText.mock.calls[0]?.[0])).toContain(`detail: ${detail}`);
  });

  test('a file the cloud refused because it is in the root __file__/ folder names the path and the reserved folder, says to move it out or rename that folder, and offers only the folder', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'reserved-path',
            shape: null,
            documentPath: 'asset:__file__/x.txt',
            relPath: '__file__/x.txt',
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "__file__/x.txt is in __file__/, a folder reserved for the app, so it isn't synced.",
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Move it out of __file__/ or rename that folder to sync it.',
    );
    expect(
      within(row)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Open folder']);
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-open-folder'));
    expect(bridge.openFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
  });

  test('a damaged cloud copy offers Download again and Report problem', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'cloud-copy-damaged',
            shape: null,
            documentPath: 'asset:media/photo.png',
            relPath: 'media/photo.png',
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      'The cloud copy of this file is damaged',
    );
    expect(
      within(row)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Download again', 'Report problem']);
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-download-again'));
    expect(bridge.repairFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'asset:media/photo.png',
    });
  });

  test('a redirected cloud fetch says the file was refused, not damaged, and offers Download again and Report problem', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'cloud-redirected',
            shape: null,
            documentPath: 'asset:media/photo.png',
            relPath: 'media/photo.png',
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "The cloud sent this file in a way OpenKnowledge can't accept, so it can't be downloaded",
    );
    expect(
      within(row)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Download again', 'Report problem']);
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-retry'));
    expect(bridge.retryFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'asset:media/photo.png',
    });
    expect(bridge.repairFolderDoc).not.toHaveBeenCalled();
  });

  test.each([
    ['cloud-removed-by-member', 'Removed from the cloud', 'Upload again'],
    ['cloud-folder-deleted', 'Its folder was deleted in the cloud', 'Upload again'],
    [
      'not-uploader',
      'Another account started uploading this file, so it continues only when that account signs in on this device',
      'Upload with this account',
    ],
  ] as const)(
    'an upload held for %s names the cause and offers %s',
    async (reason, copy, action) => {
      const bridge = installDesktop(
        folderState({
          phase: 'needs-attention',
          stuck: [
            stuckDoc({
              reason,
              shape: null,
              documentPath: 'asset:media/photo.png',
              relPath: 'media/photo.png',
            }),
          ],
        }),
      );
      renderFolderSync();

      const row = await screen.findByTestId('cloud-folder-stuck-row');
      expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(copy);
      expect(
        within(row)
          .getAllByRole('button')
          .map((button) => button.textContent),
      ).toEqual([action, 'Open folder']);
      await userEvent.click(within(row).getByTestId('cloud-folder-stuck-retry'));
      expect(bridge.retryFolderDoc).toHaveBeenCalledWith({
        projectUrl: BRAIN_URL,
        documentPath: 'asset:media/photo.png',
      });
    },
  );

  test('no asset hold reason reads as the escalated fallback or as retrying', async () => {
    const stuck = CLOUD_FOLDER_ASSET_HOLD_REASONS.map((reason) =>
      stuckDoc({
        incidentId: `incident-${reason}`,
        reason,
        shape: null,
        documentPath: `asset:media/${reason}.png`,
        relPath: `media/${reason}.png`,
      }),
    );
    installDesktop(folderState({ phase: 'needs-attention', stuck }));
    renderFolderSync();

    const reasons = (await screen.findAllByTestId('cloud-folder-stuck-reason')).map(
      (node) => node.textContent,
    );
    expect(reasons).toHaveLength(CLOUD_FOLDER_ASSET_HOLD_REASONS.length);
    expect(
      reasons.filter(
        (copy) =>
          copy === "OpenKnowledge couldn't reconnect this file to its cloud copy" ||
          copy === 'Retrying' ||
          copy === '',
      ),
    ).toEqual([]);
  });

  const rowButtons = (row: HTMLElement) =>
    within(row)
      .getAllByRole('button')
      .map((button) => button.textContent);

  test('an oversized file names the limit the cloud advertised, says what to do, and offers Retry, Show in folder and Dismiss', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'too-large',
            shape: null,
            documentPath: 'media/huge.mov',
            relPath: 'media/huge.mov',
            limitBytes: 5 * 1024 ** 3,
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-path').textContent).toBe('media/huge.mov');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      'huge.mov is larger than the 5 GiB upload limit.',
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Make the file smaller to sync it.',
    );
    expect(rowButtons(row)).toEqual(['Retry', 'Show in folder', 'Dismiss']);
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-reveal'));
    expect(bridge.revealAsset).toHaveBeenCalledWith({ relPath: 'media/huge.mov' });
  });

  test('a page over the page line names the line, says how to recover, and Keep as read-only file asks the host to keep it as a file', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'page-too-large',
            shape: null,
            documentPath: 'notes/big.md',
            relPath: 'notes/big.md',
            limitBytes: 512 * 1024,
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "big.md is larger than the 512 KiB document limit, so your change wasn't uploaded.",
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Make the file smaller, or keep it as a read-only file. Keeping it replaces the shared editable document with a file for everyone in this brain.',
    );
    expect(rowButtons(row)).toEqual(['Keep as read-only file', 'Show in folder', 'Dismiss']);
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-keep-as-file'));
    expect(bridge.resolveFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/big.md',
      resolution: { strategy: 'file' },
    });
  });

  test('a page whose file is not UTF-8 says the change was not uploaded, says how to recover, and Keep as read-only file asks the host to keep it as a file', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'page-not-utf8',
            shape: null,
            documentPath: 'notes/latin.md',
            relPath: 'notes/latin.md',
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "This page's file isn't saved as UTF-8 text, so your change wasn't uploaded",
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Save the file again as UTF-8 to sync it as a page, or keep it as a read-only file. Keeping it replaces the shared page with a file for everyone in this brain.',
    );
    expect(rowButtons(row)).toEqual(['Keep as read-only file', 'Show in folder', 'Dismiss']);
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-keep-as-file'));
    expect(bridge.resolveFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'notes/latin.md',
      resolution: { strategy: 'file' },
    });
  });

  test('a file that changes too often names itself and when it last synced, and Try again asks the host for a fresh attempt', async () => {
    const lastSyncedAt = Date.UTC(2026, 9, 20, 14, 5);
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'changes-too-often',
            shape: null,
            documentPath: 'asset:logs/app.log',
            relPath: 'logs/app.log',
            lastSyncedAt,
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    const when = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
      lastSyncedAt,
    );
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      `app.log changes too often to sync. Last synced ${when}.`,
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'It syncs once the file stops changing, or choose Try again.',
    );
    expect(rowButtons(row)).toEqual(['Try again', 'Show in folder']);
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-try-again'));
    expect(bridge.retryFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'asset:logs/app.log',
    });
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-reveal'));
    expect(bridge.revealAsset).toHaveBeenCalledWith({ relPath: 'logs/app.log' });
  });

  test('a file that changes too often and never synced says it is not synced yet, with its name escaped', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'changes-too-often',
            shape: null,
            documentPath: 'asset:logs/new\u202egol.txt',
            relPath: 'logs/new\u202egol.txt',
            lastSyncedAt: null,
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      'new\\u202egol.txt changes too often to sync. Not synced yet.',
    );
  });

  test('an oversized skill page offers shrink-only recovery', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'page-too-large',
            shape: null,
            relPath: 'skills/x/notes.md',
            limitBytes: 512 * 1024,
            canKeepAsFile: false,
          }),
        ],
      }),
    );
    renderFolderSync();
    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).queryByTestId('cloud-folder-stuck-keep-as-file')).toBeNull();
    expect(row.textContent).toContain('Make the file smaller to sync it.');
  });

  test('keeping a page over the upload cap as a file is refused with the cap the host names, and the row stays', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'page-too-large',
            shape: null,
            documentPath: 'notes/big.md',
            relPath: 'notes/big.md',
            limitBytes: 512 * 1024,
          }),
        ],
      }),
    );
    bridge.resolveFolderDoc.mockResolvedValue({
      ok: false,
      reason: 'too-large',
      limitBytes: 20 * 1024 * 1024,
      message: "'notes/big.md' is larger than the 20 MiB upload limit",
    });
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-keep-as-file'));

    const error = await screen.findByTestId('cloud-folder-command-error');
    expect(error.textContent).toBe(
      'This file is larger than the 20 MiB upload limit; make it smaller and try again',
    );
    expect(screen.getByTestId('cloud-folder-stuck-row')).toBe(row);
  });

  test('a too-large row from a host that sent no limit still says the file is too large', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [stuckDoc({ reason: 'too-large', shape: null })],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      'This file is too large to upload',
    );
    expect(rowButtons(row)).toEqual(['Retry', 'Show in folder', 'Dismiss']);
  });

  test('a name-clash row that names the clashing file says which file it clashes with and what to do next', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'name-clash',
            shape: null,
            documentPath: 'asset:media/photo.png',
            relPath: 'media/photo.png',
            clashesWith: 'media/Photo.png',
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      'photo.png clashes with media/Photo.png, whose name differs only by letter case or accents.',
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Rename one of the two files to sync both.',
    );
    expect(rowButtons(row)).toEqual(['Open folder', 'Dismiss']);
  });

  test.each([
    [
      'symlink',
      'docs/AGENTS.md',
      "This is a link, so it isn't synced",
      'To sync the file, replace the link with a copy of the file it points to.',
      ['Show in folder', 'Dismiss'],
    ],
    [
      'special-file',
      'run/app.sock',
      "This is a pipe, socket or device rather than a regular file, so it isn't synced",
      'Only regular files sync. Dismiss this row if you meant to keep it here.',
      ['Show in folder', 'Dismiss'],
    ],
    [
      'inbound-floor',
      'node_modules/pkg/README.md',
      "This cloud file would go in .git, a credentials path or a folder OpenKnowledge never syncs, so it isn't written to this computer",
      'Move it out of that path in the cloud to sync it here.',
      ['Dismiss'],
    ],
    [
      'secret-floor',
      'deploy/.envrc',
      '.envrc looks like a credentials file, so it was not uploaded.',
      'Nothing to do if it holds credentials. If it holds none and no tool needs its exact name, rename it to sync it.',
      ['Show in folder', 'Dismiss'],
    ],
    [
      'name-clash',
      'media/photo.png',
      "This file's name differs from another file's only by letter case or accents",
      'Rename one of the two files to sync both.',
      ['Open folder', 'Dismiss'],
    ],
    [
      'name-unsupported-here',
      'notes/a:b.txt',
      "This computer can't hold this file's name, so it isn't written here",
      'Open the brain in the browser to see it, or rename it in the cloud.',
      ['Dismiss'],
    ],
  ] as const)(
    'a file not synced for %s names the file, the reason and what to do next',
    async (reason, relPath, copy, nextStep, buttons) => {
      installDesktop(
        folderState({
          phase: 'needs-attention',
          stuck: [stuckDoc({ reason, shape: null, documentPath: `asset:${relPath}`, relPath })],
        }),
      );
      renderFolderSync();
      const trigger = await openBadge();

      const row = await screen.findByTestId('cloud-folder-stuck-row');
      expect(trigger.dataset.phase).toBe('needs-attention');
      expect(within(row).getByTestId('cloud-folder-stuck-path').textContent).toBe(relPath);
      expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(copy);
      expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(nextStep);
      expect(rowButtons(row)).toEqual([...buttons]);
    },
  );

  test('a path holding a control or bidi-override character shows it escaped instead of reordering the name', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            reason: 'symlink',
            shape: null,
            relPath: 'invoices/report\u202Efdp.exe',
          }),
        ],
      }),
    );
    renderFolderSync();

    const path = await screen.findByTestId('cloud-folder-stuck-path');
    expect(path.textContent).toBe('invoices/report\\u202efdp.exe');
    expect(path.getAttribute('title')).toBe('invoices/report\\u202efdp.exe');
  });

  test('each row action is named for the file it acts on, so Dismiss on one link dismisses only that file', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({
            incidentId: 'incident agents',
            reason: 'symlink',
            shape: null,
            documentPath: 'asset:docs/AGENTS.md',
            relPath: 'docs/AGENTS.md',
          }),
          stuckDoc({
            incidentId: 'incident claude',
            reason: 'symlink',
            shape: null,
            documentPath: 'asset:docs/CLAUDE.md',
            relPath: 'docs/CLAUDE.md',
          }),
        ],
      }),
    );
    renderFolderSync();
    await expandFolderRow(await screen.findByTestId('cloud-folder-stuck'), 'docs/');
    expect(screen.getAllByTestId('cloud-folder-stuck-row')).toHaveLength(2);

    expect(screen.getByRole('button', { name: 'Show in folder docs/CLAUDE.md' })).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss docs/AGENTS.md' }));

    expect(screen.getAllByTestId('cloud-folder-stuck-row').map((row) => row.dataset.doc)).toEqual([
      'asset:docs/CLAUDE.md',
    ]);
  });

  test('a reason a newer background process sends that this app does not know still shows the file as not syncing', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          {
            ...stuckDoc({ shape: null, relPath: 'notes/later.txt' }),
            reason: 'a-reason-from-a-newer-host' as CloudFolderStuckDoc['reason'],
          },
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-path').textContent).toBe('notes/later.txt');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "This file isn't syncing",
    );
    expect(within(row).queryByTestId('cloud-folder-stuck-next-step')).toBeNull();
    expect(rowButtons(row)).toEqual(['Open folder', 'Dismiss']);
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-open-folder'));
    expect(bridge.openFolder).toHaveBeenCalledWith({ projectUrl: BRAIN_URL });
  });

  test.each(['cloud-rejected', 'unreachable', 'internal'] as const)(
    'an escalated %s row on an identity-less provider offers Repair this file plus diagnostics',
    async (reason) => {
      const bridge = installDesktop(
        folderState({
          ...LEGACY_RECOVERY,
          phase: 'needs-attention',
          stuck: [stuckDoc({ reason, shape: null })],
        }),
      );
      renderFolderSync();

      expect((await screen.findByTestId('cloud-folder-stuck-reason')).textContent).toBe(
        "OpenKnowledge couldn't reconnect this file to its cloud copy",
      );
      await userEvent.click(await screen.findByTestId('cloud-folder-stuck-repair'));
      expect(bridge.repairFolderDoc).toHaveBeenCalledWith({
        projectUrl: BRAIN_URL,
        documentPath: 'notes/plan.md',
      });
      expect(
        await screen.findByRole('button', { name: 'Copy details for notes/plan.md' }),
      ).toBeTruthy();
      expect(await screen.findByTestId('cloud-folder-stuck-report')).toBeTruthy();
    },
  );

  test('Report problem seeds the bug report with ids and reason codes only', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [stuckDoc({ reason: 'internal', shape: null })],
      }),
    );
    renderFolderSync();

    await userEvent.click(await screen.findByTestId('cloud-folder-stuck-report'));

    const prefill = takeReportBugPrefill() ?? '';
    expect(prefill).toContain('incident-1');
    expect(prefill).toContain('internal');
    expect(prefill).not.toContain('notes/plan.md');
    expect(prefill).not.toContain('failed check');
  });

  test.each([
    { failedCheck: 'download-digest-mismatch', line: 'failed check: download-digest-mismatch' },
    { failedCheck: 'download-not-found', line: 'failed check: download-not-found' },
    { failedCheck: 'upload-digest-mismatch', line: 'failed check: upload-digest-mismatch' },
    { failedCheck: undefined, line: 'failed check: not recorded' },
  ] as const)(
    'Report problem on a damaged cloud copy seeds the line "$line"',
    async ({ failedCheck, line }) => {
      installDesktop(
        folderState({
          phase: 'needs-attention',
          stuck: [
            stuckDoc({
              reason: 'cloud-copy-damaged',
              shape: null,
              documentPath: 'asset:media/photo.png',
              relPath: 'media/photo.png',
              ...(failedCheck === undefined ? {} : { failedCheck }),
            }),
          ],
        }),
      );
      renderFolderSync();

      await userEvent.click(await screen.findByTestId('cloud-folder-stuck-report'));

      const prefill = takeReportBugPrefill() ?? '';
      expect(prefill.split('\n')).toContain(line);
      expect(prefill).toContain('incident-1');
      expect(prefill).not.toContain('media/photo.png');
    },
  );

  test.each([
    ['not-bound', "This folder isn't syncing right now"],
    ['offline', 'Come back online to repair'],
    ['not-stuck', 'This file is syncing normally again'],
    ['stale', 'This file changed since you opened it; the sides were refreshed'],
    ['busy', 'Folder sync is busy. Try again in a moment.'],
    [
      'path-refused',
      "Couldn't sync this path. Check that it's included in sync and stays inside the folder.",
    ],
    ['too-large', 'This file is larger than the upload limit; make it smaller and try again'],
    ['error', "Folder sync couldn't do that. Try again."],
  ] as const)('a command that fails with %s explains it in our own words', async (reason, copy) => {
    const bridge = installDesktop(
      folderState({
        ...LEGACY_RECOVERY,
        phase: 'needs-attention',
        stuck: [stuckDoc({ reason: 'internal', shape: null })],
      }),
    );
    bridge.repairFolderDoc.mockResolvedValue({
      ok: false,
      reason,
      message: 'cloud-folder-host: ENOTCONN on daemon socket',
    });
    renderFolderSync();

    await userEvent.click(await screen.findByTestId('cloud-folder-stuck-repair'));

    const error = await screen.findByTestId('cloud-folder-command-error');
    expect(error.textContent).toBe(copy);
    expect(document.body.textContent).not.toContain('ENOTCONN');
  });
});

const HELD_PATH = 'media/clip.png';

function heldFile(overrides: Partial<CloudFolderStuckDoc> = {}): CloudFolderStuckDoc {
  return stuckDoc({
    incidentId: 'incident-held',
    documentPath: HELD_PATH,
    relPath: HELD_PATH,
    reason: 'cloud-removed-by-member',
    shape: null,
    ...overrides,
  });
}

function heldStatus(
  relPath = HELD_PATH,
  reason: CloudFolderStuckReason = 'cloud-removed-by-member',
): CloudAssetStatusEntry {
  return { kind: 'status', relPath, root: 'folder', status: { kind: 'held', reason } };
}

async function heldRowButtons(): Promise<HTMLElement> {
  const row = await screen.findByTestId('cloud-folder-stuck-row');
  await waitFor(() => {
    expect(within(row).queryByTestId('cloud-folder-stuck-remove')).not.toBeNull();
  });
  return row;
}

function recoveryOf(
  lifecycle: 'scheduled' | 'running' | 'exhausted' | 'blocked',
  overrides: Partial<NonNullable<CloudFolderStuckDoc['recovery']>> = {},
): NonNullable<CloudFolderStuckDoc['recovery']> {
  return {
    lifecycle,
    stage: 'ordinary',
    stop: lifecycle === 'exhausted' ? 'attempts' : null,
    identityUncertain: false,
    maxAttempts: 6,
    deadlineAt: Date.now() + 600_000,
    ...overrides,
  };
}

function machineDoc(overrides: Partial<CloudFolderStuckDoc> = {}): CloudFolderStuckDoc {
  return stuckDoc({
    incidentId: 'incident-machine',
    documentPath: 'notes/stuck.md',
    relPath: 'notes/stuck.md',
    owner: 'system',
    reason: 'internal',
    shape: null,
    detail: 'an unforeseen daemon failure',
    ...overrides,
  });
}

function buttonsIn(row: HTMLElement): (string | null)[] {
  return within(row)
    .queryAllByRole('button')
    .map((button) => button.getAttribute('aria-label') ?? button.textContent);
}

describe('Folder sync settings: automatic recovery', () => {
  test('a file whose automatic retries stopped says it could not sync and offers diagnostics instead of a repair', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [machineDoc({ attempts: 6, recovery: recoveryOf('exhausted') })],
      }),
    );
    renderFolderSync();
    const trigger = await openBadge();

    expect(trigger.dataset.phase).toBe('needs-attention');
    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe(
      "1 file couldn't sync",
    );
    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(row.dataset.recovery).toBe('exhausted');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "Couldn't sync this file",
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Automatic retries stopped. Your file is kept. Edit it to try again, or report the problem.',
    );
    expect(buttonsIn(row)).toEqual([
      'Open folder',
      'Copy details for notes/stuck.md',
      'Report problem',
    ]);
    expect(screen.queryByTestId('cloud-folder-repair')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-outdated-host')).toBeNull();

    await userEvent.click(
      within(row).getByRole('button', { name: 'Copy details for notes/stuck.md' }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalled();
    });
    const copied = String(writeText.mock.calls[0]?.[0]);
    expect(copied).toContain('recovery: exhausted');
    expect(copied).toContain('stopped by: attempts');
    expect(copied).toContain('attempt limit: 6');
    expect(copied).not.toContain('an unforeseen daemon failure\nmessage');

    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-report'));
    const prefill = takeReportBugPrefill() ?? '';
    expect(prefill).toContain('incident-machine');
    expect(prefill).toContain('recovery: exhausted');
    expect(prefill).not.toContain('notes/stuck.md');
    expect(bridge.repairFolderDoc).not.toHaveBeenCalled();
  });

  test('a file whose Cloud page keeps failing after its six fast tries says sync keeps trying and offers diagnostics', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    installDesktop(
      folderState({
        phase: 'repairing',
        stuck: [
          machineDoc({
            reason: 'unreachable',
            detail: 'documents/lookup failed: 503',
            attempts: 9,
            nextRetryAt: Date.now() + 3_600_000,
            recovery: recoveryOf('scheduled', { retriesUntilResolved: true }),
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(row.dataset.recovery).toBe('scheduled');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "Couldn't sync this file",
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Sync keeps trying on its own and catches up when the cloud answers.',
    );
    expect(buttonsIn(row)).toEqual([
      'Open folder',
      'Copy details for notes/stuck.md',
      'Report problem',
    ]);

    await userEvent.click(
      within(row).getByRole('button', { name: 'Copy details for notes/stuck.md' }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalled();
    });
    const copied = String(writeText.mock.calls[0]?.[0]);
    expect(copied).toContain('recovery: scheduled');
    expect(copied).toContain('attempt limit: none');
    expect(copied).toContain('no new attempts after: none');
  });

  test.each([
    [
      'an unsent deletion',
      { localCopy: 'absent', unsentLocalChange: 'deletion' },
      "Couldn't sync this deletion",
      "This file is no longer in the folder, but its cloud copy wasn't deleted. Sync keeps trying on its own and catches up when the cloud answers.",
    ],
    [
      'a file missing here',
      { localCopy: 'absent' },
      "Couldn't sync this file",
      "This file isn't in the folder on this device. Sync keeps trying on its own and catches up when the cloud answers.",
    ],
  ] as const)(
    'a Cloud page that keeps failing after its six fast tries for %s says what is missing and that sync keeps trying',
    async (_case, facts, reason, nextStep) => {
      installDesktop(
        folderState({
          phase: 'repairing',
          stuck: [
            machineDoc({
              reason: 'unreachable',
              attempts: 7,
              nextRetryAt: Date.now() + 1_200_000,
              recovery: recoveryOf('scheduled', { retriesUntilResolved: true, ...facts }),
            }),
          ],
        }),
      );
      renderFolderSync();

      const row = await screen.findByTestId('cloud-folder-stuck-row');
      expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(reason);
      expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(nextStep);
    },
  );

  test('a Cloud page still on its six fast tries reads as retrying and offers no action', async () => {
    installDesktop(
      folderState({
        phase: 'repairing',
        stuck: [
          machineDoc({
            reason: 'unreachable',
            attempts: 3,
            recovery: recoveryOf('scheduled', { retriesUntilResolved: true }),
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      'Retrying · attempt 3 of 6',
    );
    expect(buttonsIn(row)).toEqual([]);
  });

  test('a deleted file whose automatic retries stopped says the deletion did not sync, that nothing is kept on disk, and how to finish or undo it', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          machineDoc({
            attempts: 1,
            recovery: recoveryOf('exhausted', {
              stop: 'deadline',
              localCopy: 'absent',
              unsentLocalChange: 'deletion',
            }),
          }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "Couldn't sync this deletion",
    );
    const nextStep = within(row).getByTestId('cloud-folder-stuck-next-step').textContent;
    expect(nextStep).toBe(
      "Automatic retries stopped. This file is no longer in the folder, but its cloud copy wasn't deleted. To delete it, delete the page in the app. To keep it, put the file back in the folder.",
    );
    expect(nextStep).not.toMatch(/is kept|Edit it/);
    expect(buttonsIn(row)).toEqual([
      'Open folder',
      'Copy details for notes/stuck.md',
      'Report problem',
    ]);

    await userEvent.click(
      within(row).getByRole('button', { name: 'Copy details for notes/stuck.md' }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalled();
    });
    const copied = String(writeText.mock.calls[0]?.[0]);
    expect(copied).toContain('local copy: absent');
    expect(copied).toContain('unsent local change: deletion');
  });

  test('a stopped file that is not in the folder for any other reason, such as a Cloud page that never arrived, is never told to delete anything', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          machineDoc({ attempts: 6, recovery: recoveryOf('exhausted', { localCopy: 'absent' }) }),
        ],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "Couldn't sync this file",
    );
    const nextStep = within(row).getByTestId('cloud-folder-stuck-next-step').textContent;
    expect(nextStep).toBe(
      "Automatic retries stopped. This file isn't in the folder on this device. Report the problem if it should be here.",
    );
    expect(nextStep).not.toMatch(/delet|is kept|Edit it/i);
    expect(buttonsIn(row)).toEqual([
      'Open folder',
      'Copy details for notes/stuck.md',
      'Report problem',
    ]);

    await userEvent.click(
      within(row).getByRole('button', { name: 'Copy details for notes/stuck.md' }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalled();
    });
    const copied = String(writeText.mock.calls[0]?.[0]);
    expect(copied).toContain('local copy: absent');
    expect(copied).toContain('unsent local change: none');
  });

  test.each([
    ['is still in the folder', { localCopy: 'present' as const }],
    ['was not checked', {}],
  ])('a stopped file whose local copy %s keeps the edit-to-retry advice', async (_case, fact) => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [machineDoc({ attempts: 6, recovery: recoveryOf('exhausted', fact) })],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "Couldn't sync this file",
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Automatic retries stopped. Your file is kept. Edit it to try again, or report the problem.',
    );
  });

  test('a file still being retried shows its attempt out of the limit and offers no action', async () => {
    installDesktop(
      folderState({
        phase: 'repairing',
        stuck: [machineDoc({ attempts: 2, recovery: recoveryOf('scheduled') })],
      }),
    );
    renderFolderSync();

    expect((await screen.findByTestId('folder-sync-status')).textContent).toBe('Fixing files');
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      'Retrying · attempt 2 of 6',
    );
    expect(buttonsIn(row)).toEqual([]);
  });

  test('an interrupted creation says it could not confirm the file reached the cloud and offers no way to force it', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [machineDoc({ recovery: recoveryOf('blocked', { identityUncertain: true }) })],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "Couldn't confirm this file reached the cloud",
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Your file is unchanged. Compare it with the cloud copy before you decide what to keep.',
    );
    expect(buttonsIn(row)).toEqual([
      'Open folder',
      'Copy details for notes/stuck.md',
      'Report problem',
    ]);
  });

  test('a stopped file keeps the folder warning while another file syncs and after a held file is dismissed', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        pending: 2,
        stuck: [
          machineDoc({ recovery: recoveryOf('exhausted') }),
          stuckDoc({ incidentId: 'incident-skip', reason: 'symlink', shape: null }),
        ],
      }),
    );
    renderFolderSync();
    const trigger = await openBadge();

    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe(
      "1 file needs you · 1 file couldn't sync",
    );
    const rows = await screen.findAllByTestId('cloud-folder-stuck-row');
    const skipped = rows.find((row) => row.dataset.reason === 'symlink');
    if (skipped === undefined) throw new Error('missing symlink row');
    await userEvent.click(within(skipped).getByTestId('cloud-folder-stuck-dismiss'));

    await waitFor(() => {
      expect(screen.getAllByTestId('cloud-folder-stuck-row')).toHaveLength(1);
    });
    expect(trigger.dataset.phase).toBe('needs-attention');
    await openBadge();
    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe(
      "1 file couldn't sync",
    );
  });

  test('a user-held machine failure on an automatic host offers diagnostics without Repair this file', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [stuckDoc({ reason: 'internal', shape: null })],
      }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(buttonsIn(row)).toEqual([
      'Open folder',
      'Copy details for notes/plan.md',
      'Report problem',
    ]);
  });

  test('a background process that does not report automatic recovery asks for a restart and keeps its repair controls', async () => {
    installDesktop(
      folderState({
        automaticRecovery: undefined,
        phase: 'needs-attention',
        stuck: [stuckDoc({ reason: 'internal', shape: null })],
      }),
    );
    renderFolderSync();

    expect((await screen.findByTestId('cloud-folder-outdated-host')).textContent).toBe(
      "Restart OpenKnowledge to finish updating folder sync. Until then, files that fail to sync won't recover on their own.",
    );
    expect(screen.getByTestId('cloud-folder-repair')).toBeTruthy();
    expect(screen.getByTestId('cloud-folder-stuck-repair')).toBeTruthy();
  });

  test('an identity-less local provider keeps its repair controls without an update notice', async () => {
    installDesktop(folderState(LEGACY_RECOVERY));
    renderFolderSync();

    expect(await screen.findByTestId('cloud-folder-repair')).toBeTruthy();
    expect(screen.queryByTestId('cloud-folder-outdated-host')).toBeNull();
  });
});

describe('Folder sync settings: held files', () => {
  test('a held file seeded at launch names itself and the reason and offers Upload again, Remove, Show in folder and Dismiss', async () => {
    const bridge = installDesktop(folderState({ phase: 'needs-attention', stuck: [heldFile()] }), {
      assetStatuses: [heldStatus()],
    });
    renderFolderSync();
    const trigger = await openBadge();

    const row = await heldRowButtons();
    expect(trigger.dataset.phase).toBe('needs-attention');
    expect(row.dataset.attention).toBe('true');
    expect(within(row).getByTestId('cloud-folder-stuck-path').textContent).toBe(HELD_PATH);
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      'Removed from the cloud',
    );
    expect(
      within(row)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Upload again', 'Remove', 'Show in folder', 'Dismiss']);

    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-retry'));
    expect(bridge.retryFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: HELD_PATH,
    });
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-reveal'));
    expect(bridge.revealAsset).toHaveBeenCalledWith({ relPath: HELD_PATH });
    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-remove'));
    expect(bridge.removeAsset).toHaveBeenCalledWith({ relPath: HELD_PATH });
    expect(shownNotices.filter(({ tone }) => tone === 'warning' || tone === 'error')).toEqual([]);
  });

  test('Remove with no link registered in this window still hands the file to main, whose sync daemon removes its page links', async () => {
    const bridge = installDesktop(folderState({ phase: 'needs-attention', stuck: [heldFile()] }), {
      assetStatuses: [heldStatus()],
    });
    renderFolderSync();
    const row = await heldRowButtons();

    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-remove'));

    await waitFor(() => expect(bridge.removeAsset).toHaveBeenCalledWith({ relPath: HELD_PATH }));
    expect(bridge.removeAsset).toHaveBeenCalledTimes(1);
    expect(shownNotices.filter(({ tone }) => tone === 'warning' || tone === 'error')).toEqual([]);
  });

  test('Dismiss hides the notice and its attention, stays dismissed after a remount, and a new failure of the file shows again', async () => {
    const bridge = installDesktop(folderState({ phase: 'needs-attention', stuck: [heldFile()] }), {
      assetStatuses: [heldStatus()],
    });
    const view = renderFolderSync();
    expect((await screen.findByTestId('cloud-folder-badge')).dataset.phase).toBe('needs-attention');
    const row = await heldRowButtons();

    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-dismiss'));

    expect(screen.queryByTestId('cloud-folder-stuck-row')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
    expect(screen.getByTestId('folder-sync-status').textContent).toBe('In sync');
    expect(screen.getByRole('button', { name: 'Change folder' })).toHaveFocus();

    view.unmount();
    renderFolderSync();
    expect((await screen.findByTestId('folder-sync-status')).textContent).toBe('In sync');
    expect(screen.queryByTestId('cloud-folder-stuck-row')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();

    act(() => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({
          phase: 'needs-attention',
          stuck: [heldFile({ incidentId: 'incident-held-again', reason: 'too-large' })],
        }),
      });
    });
    expect(
      within(await screen.findByTestId('cloud-folder-stuck-row')).getByTestId(
        'cloud-folder-stuck-reason',
      ).textContent,
    ).toBe('This file is too large to upload');
    expect((await screen.findByTestId('cloud-folder-badge')).dataset.phase).toBe('needs-attention');
  });

  test('a new file the cloud rejected says retries stopped and the file is kept, and offers Report problem', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [heldFile({ reason: 'cloud-rejected', detail: REJECTED_NEW_ATTACHMENT_DETAIL })],
      }),
      { assetStatuses: [heldStatus(HELD_PATH, 'cloud-rejected')] },
    );
    renderFolderSync();

    const row = await heldRowButtons();
    expect(row.dataset.attention).toBe('true');
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "Couldn't sync this file",
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Automatic retries stopped. Your file is kept. Edit it to try again, or report the problem.',
    );
    expect(
      within(row)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Retry', 'Remove', 'Show in folder', 'Report problem', 'Dismiss']);

    await userEvent.click(within(row).getByTestId('cloud-folder-stuck-report'));
    expect(takeReportBugPrefill()).toContain('cloud-rejected');
  });

  test('a folder of new files the cloud rejected names the stopped sync, not a lost cloud copy', async () => {
    const other = 'media/other.png';
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          heldFile({ reason: 'cloud-rejected', detail: REJECTED_NEW_ATTACHMENT_DETAIL }),
          heldFile({
            incidentId: 'incident-other',
            documentPath: other,
            relPath: other,
            reason: 'cloud-rejected',
            detail: REJECTED_NEW_ATTACHMENT_DETAIL,
          }),
        ],
      }),
      {
        assetStatuses: [
          heldStatus(HELD_PATH, 'cloud-rejected'),
          heldStatus(other, 'cloud-rejected'),
        ],
      },
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');

    await waitFor(() => {
      expect(folderRow(list, 'media/').dataset.attention).toBe('true');
    });
    expect(
      within(folderRow(list, 'media/')).getByTestId('cloud-folder-stuck-group-reason').textContent,
    ).toBe("Couldn't sync this file");
  });

  test('a new file the cloud rejected keeps its explanation and recovery actions before upload statuses arrive', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [heldFile({ reason: 'cloud-rejected', detail: REJECTED_NEW_ATTACHMENT_DETAIL })],
      }),
    );
    renderFolderSync();

    const row = await heldRowButtons();
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "Couldn't sync this file",
    );
    expect(within(row).getByTestId('cloud-folder-stuck-next-step').textContent).toBe(
      'Automatic retries stopped. Your file is kept. Edit it to try again, or report the problem.',
    );
    expect(
      within(row)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Retry', 'Remove', 'Show in folder', 'Report problem', 'Dismiss']);
  });

  test('a folder of new files the cloud rejected names the stopped sync before upload statuses arrive', async () => {
    const other = 'media/other.png';
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          heldFile({ reason: 'cloud-rejected', detail: REJECTED_NEW_ATTACHMENT_DETAIL }),
          heldFile({
            incidentId: 'incident-other',
            documentPath: other,
            relPath: other,
            reason: 'cloud-rejected',
            detail: REJECTED_NEW_ATTACHMENT_DETAIL,
          }),
        ],
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');

    expect(
      within(folderRow(list, 'media/')).getByTestId('cloud-folder-stuck-group-reason').textContent,
    ).toBe("Couldn't sync this file");
  });

  test('a synced attachment whose change the cloud rejected keeps its copy and actions when an upload status holds the same path', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [heldFile({ reason: 'cloud-rejected', detail: REJECTED_ATTACHMENT_CHANGE_DETAIL })],
      }),
      {
        assetStatuses: [
          {
            kind: 'status',
            relPath: HELD_PATH,
            root: 'folder',
            status: { kind: 'held', reason: 'cloud-rejected', cloudCopyKept: true },
          },
        ],
      },
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    await waitFor(() => {
      expect(row.dataset.attention).toBe('true');
    });
    expect(within(row).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "Couldn't sync this file",
    );
    expect(within(row).queryByTestId('cloud-folder-stuck-next-step')).toBeNull();
    expect(within(row).queryByTestId('cloud-folder-stuck-remove')).toBeNull();
    expect(within(row).getByRole('button', { name: `Copy details for ${HELD_PATH}` })).toBeTruthy();
    expect(within(row).getByTestId('cloud-folder-stuck-report')).toBeTruthy();
  });

  test('a synced attachment whose change the cloud rejected says sync stopped without asking for an edit, while a rejected page keeps its own copy', async () => {
    const page = 'notes/plan.md';
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          heldFile({ reason: 'cloud-rejected', detail: REJECTED_ATTACHMENT_CHANGE_DETAIL }),
          stuckDoc({
            incidentId: 'incident-page',
            documentPath: page,
            relPath: page,
            reason: 'cloud-rejected',
            shape: null,
            detail: 'rejected by the project',
          }),
        ],
      }),
    );
    renderFolderSync();

    const rows = await screen.findAllByTestId('cloud-folder-stuck-row');
    const rowOf = (relPath: string) => {
      const row = rows.find((item) => item.dataset.doc === relPath);
      if (row === undefined) throw new Error(`no row for ${relPath}`);
      return row;
    };
    const attachment = rowOf(HELD_PATH);
    expect(within(attachment).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "Couldn't sync this file",
    );
    expect(within(attachment).queryByTestId('cloud-folder-stuck-next-step')).toBeNull();
    expect(
      within(attachment).getByRole('button', { name: `Copy details for ${HELD_PATH}` }),
    ).toBeTruthy();
    expect(within(attachment).getByTestId('cloud-folder-stuck-report')).toBeTruthy();
    expect(within(rowOf(page)).getByTestId('cloud-folder-stuck-reason').textContent).toBe(
      "OpenKnowledge couldn't reconnect this file to its cloud copy",
    );
  });

  test('a folder of synced attachments whose changes the cloud rejected names the stopped sync, not a lost cloud copy', async () => {
    const other = 'media/other.png';
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          heldFile({ reason: 'cloud-rejected', detail: REJECTED_ATTACHMENT_CHANGE_DETAIL }),
          heldFile({
            incidentId: 'incident-other',
            documentPath: other,
            relPath: other,
            reason: 'cloud-rejected',
            detail: REJECTED_ATTACHMENT_CHANGE_DETAIL,
          }),
        ],
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');

    expect(
      within(folderRow(list, 'media/')).getByTestId('cloud-folder-stuck-group-reason').textContent,
    ).toBe("Couldn't sync this file");
  });

  test('dismissing one held file leaves the other notices and the attention they need', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          heldFile(),
          heldFile({
            incidentId: 'incident-other',
            documentPath: 'media/other.png',
            relPath: 'media/other.png',
            reason: 'name-refused',
          }),
          stuckDoc({ incidentId: 'incident-conflict' }),
        ],
      }),
      { assetStatuses: [heldStatus(), heldStatus('media/other.png', 'name-refused')] },
    );
    renderFolderSync();
    const trigger = await openBadge();
    await waitFor(() => {
      expect(screen.getAllByTestId('cloud-folder-stuck-dismiss')).toHaveLength(2);
    });

    const [first] = screen.getAllByTestId('cloud-folder-stuck-row');
    if (first === undefined) throw new Error('no stuck row');
    await userEvent.click(within(first).getByTestId('cloud-folder-stuck-dismiss'));
    const [next] = screen.getAllByTestId('cloud-folder-stuck-row');
    expect(next?.dataset.doc).toBe('media/other.png');
    expect(next).toContainElement(document.activeElement as HTMLElement);

    expect(screen.getAllByTestId('cloud-folder-stuck-row').map((row) => row.dataset.doc)).toEqual([
      'media/other.png',
      'notes/plan.md',
    ]);
    expect(trigger.dataset.phase).toBe('needs-attention');
    expect(trigger.getAttribute('aria-label')).toBe('Folder sync: Needs attention');
    await openBadge();
    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe('2 files need you');
  });

  test('a conflict row offers no Dismiss', async () => {
    installDesktop(folderState({ phase: 'needs-attention', stuck: [stuckDoc()] }), {
      assetStatuses: [heldStatus('notes/plan.md')],
    });
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    expect(within(row).queryAllByRole('button')).toEqual([]);
    expect(
      within(row)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['Resolve']);
    expect(row.dataset.attention).toBeUndefined();
  });

  test('cloud storage full is one attention-marked notice with no failed rows, and no notice raises a toast', async () => {
    const bridge = installDesktop(folderState());
    const { router } = renderFolderSync({ at: 'editor' });
    await vi.waitFor(() => expect(getCloudFolderState(BRAIN_URL)).not.toBeUndefined());

    const storageFull = activityRow({
      id: 'storage-full',
      kind: 'info',
      path: 'media/a.png',
      reason: 'asset-storage-full',
      unseen: true,
    });
    const waiting = activityRow({
      id: 'waiting',
      kind: 'info',
      path: 'media/b.png',
      reason: 'asset-uploads-waiting',
    });
    act(() => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ phase: 'syncing', pending: 3, unseen: 1, activity: [storageFull] }),
      });
    });
    act(() => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({
          phase: 'syncing',
          pending: 3,
          unseen: 1,
          activity: [waiting, storageFull],
        }),
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId('folder-link-unseen')).not.toBeNull();
    });
    act(() => {
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({
          phase: 'needs-attention',
          stuck: [heldFile()],
          unseen: 1,
          activity: [waiting, storageFull],
        }),
      });
    });
    await openFolderSyncSettings(router);

    const notices = within(await screen.findByTestId('cloud-folder-notices'))
      .getAllByRole('listitem')
      .map((item) => item.textContent ?? '');
    expect(
      notices.filter((text) =>
        text.includes("The cloud is out of storage. New files will upload once there's room"),
      ),
    ).toHaveLength(1);
    expect(
      notices.filter((text) =>
        text.includes('The cloud is busy. Uploads will resume on their own'),
      ),
    ).toHaveLength(1);
    expect(shownNotices).toEqual([]);
  });

  test('while storage is full nothing is listed as failed', async () => {
    installDesktop(
      folderState({
        phase: 'syncing',
        pending: 2,
        unseen: 1,
        activity: [
          activityRow({
            id: 'storage-full',
            kind: 'info',
            path: 'media/a.png',
            reason: 'asset-storage-full',
            unseen: true,
          }),
        ],
      }),
      {
        assetStatuses: [
          {
            kind: 'status',
            relPath: 'media/a.png',
            root: 'folder',
            status: { kind: 'leg-paused', cause: 'storage-full' },
          },
          {
            kind: 'status',
            relPath: 'media/b.png',
            root: 'folder',
            status: { kind: 'leg-paused', cause: 'storage-full' },
          },
        ],
      },
    );
    const { router } = renderFolderSync({ at: 'editor' });
    expect(await screen.findByTestId('folder-link-unseen')).toBeTruthy();
    await openFolderSyncSettings(router);

    expect(
      within(await screen.findByTestId('cloud-folder-notices')).getAllByRole('listitem'),
    ).toHaveLength(1);
    expect(screen.queryByTestId('cloud-folder-stuck')).toBeNull();
  });
});

test('a cloud page over the open limit explains sync recovery separately from upload refusal', async () => {
  installDesktop(
    folderState({
      phase: 'needs-attention',
      stuck: [stuckDoc({ reason: 'cloud-open-too-large', shape: null })],
    }),
  );
  renderFolderSync();
  const copy = (await screen.findByTestId('cloud-folder-stuck-reason')).textContent;
  expect(copy).toBe(
    'This cloud document is too large to sync. Ask an agent to move some content to another document without losing it, or preserve the current content before restoring a smaller version.',
  );
  expect(copy).not.toContain('upload');
  expect(await screen.findByTestId('cloud-folder-stuck-retry')).toBeTruthy();
});

test.each([
  [
    'cloud-edit-too-large',
    'This local change would exceed the 512 KiB cloud editing limit. Your local file is kept. Reduce or split its text to sync it.',
  ],
  [
    'cloud-edit-capacity',
    "This brain's editing capacity is full. Your local file is kept. Wait for capacity, then choose Retry.",
  ],
] as const)(
  'a live %s refusal names the local file and its recovery action',
  async (reason, copy) => {
    installDesktop(
      folderState({ phase: 'needs-attention', stuck: [stuckDoc({ reason, shape: null })] }),
    );
    renderFolderSync();
    expect((await screen.findByTestId('cloud-folder-stuck-reason')).textContent).toBe(copy);
    expect(await screen.findByTestId('cloud-folder-stuck-retry')).toBeTruthy();
    expect(screen.queryByText(/couldn't reconnect this file/)).toBeNull();
    expect(screen.queryByText(/resident-limit/)).toBeNull();
  },
);

test('a page the cloud refused for full storage names the condition and offers Retry', async () => {
  installDesktop(
    folderState({
      phase: 'needs-attention',
      stuck: [stuckDoc({ reason: 'project-storage-full', owner: 'user', shape: null })],
    }),
  );
  renderFolderSync();
  expect((await screen.findByTestId('cloud-folder-stuck-reason')).textContent).toBe(
    "This brain is full, so this change wasn't synced. Delete pages in the app and empty the trash there to free space, then choose Retry.",
  );
  expect(await screen.findByTestId('cloud-folder-stuck-retry')).toBeTruthy();
  expect(screen.queryByText(/couldn't reconnect this file/)).toBeNull();
});

test('a newer-version repair cause leads the badge even after an older unreadable-state cause', async () => {
  installDesktop(
    folderState({
      phase: 'paused',
      safety: {
        bindingId: 'binding-1',
        generation: 3,
        phase: 'paused',
        rescanRequired: false,
        holds: [
          {
            kind: 'state-repair-needed',
            since: 1,
            detail: { cause: 'unreadable' },
            causes: [
              { since: 1, detail: { cause: 'unreadable' } },
              { since: 2, detail: { cause: 'unsupported-version' } },
            ],
          },
        ],
      },
    }),
  );
  renderFolderSync();
  await openBadge();
  expect((await screen.findByTestId('cloud-folder-phase')).textContent).toContain(
    'Update OpenKnowledge to keep syncing',
  );
});

function linkDoc(relPath: string, overrides: Partial<CloudFolderStuckDoc> = {}) {
  return stuckDoc({
    incidentId: `incident ${relPath}`,
    documentPath: `asset:${relPath}`,
    relPath,
    reason: 'symlink',
    shape: null,
    ...overrides,
  });
}

function listedItems(list: HTMLElement): string[][] {
  return Array.from(list.querySelectorAll<HTMLElement>(':scope > li'), (item) =>
    item.dataset.testid === 'cloud-folder-stuck-group'
      ? ['group', item.dataset.reason ?? '', item.dataset.count ?? '']
      : ['row', item.dataset.reason ?? '', item.dataset.doc ?? ''],
  );
}

function folderRow(list: HTMLElement, folder: string): HTMLElement {
  const group = within(list)
    .queryAllByTestId('cloud-folder-stuck-group')
    .find(
      (item) => within(item).getByTestId('cloud-folder-stuck-group-folder').textContent === folder,
    );
  if (group === undefined) throw new Error(`no folder row for ${folder}`);
  return group;
}

async function expandFolderRow(list: HTMLElement, folder: string): Promise<HTMLElement> {
  const group = folderRow(list, folder);
  await userEvent.click(within(group).getByRole('button', { expanded: false }));
  await within(group).findAllByTestId('cloud-folder-stuck-row');
  return group;
}

describe('Folder sync settings: files grouped by folder and reason', () => {
  test('links in one folder show as one collapsed folder row with a count, beside rows for another folder and another reason', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          linkDoc('docs/a.md'),
          linkDoc('docs/b.md'),
          linkDoc('notes/c.md'),
          linkDoc('docs/d.md'),
          linkDoc('docs/.env', { reason: 'secret-floor' }),
        ],
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');

    expect(listedItems(list)).toEqual([
      ['group', 'symlink', '3'],
      ['row', 'symlink', 'asset:notes/c.md'],
      ['row', 'secret-floor', 'asset:docs/.env'],
    ]);
    const group = folderRow(list, 'docs/');
    expect(within(group).getByTestId('cloud-folder-stuck-group-count').textContent).toBe('3 files');
    expect(within(group).getByTestId('cloud-folder-stuck-group-reason').textContent).toBe(
      "This is a link, so it isn't synced",
    );
    expect(within(group).getByRole('button')).toHaveAttribute('aria-expanded', 'false');
    expect(within(group).queryAllByTestId('cloud-folder-stuck-row')).toEqual([]);
    expect(group.dataset.attention).toBeUndefined();
  });

  test('expanding a folder row shows each file with its reason, next step and actions, and Dismiss on one dismisses only that file', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [linkDoc('docs/a.md'), linkDoc('docs/b.md'), linkDoc('docs/d.md')],
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');
    const group = await expandFolderRow(list, 'docs/');

    expect(within(group).getByRole('button', { expanded: true })).toBeDefined();
    expect(
      within(group)
        .getAllByTestId('cloud-folder-stuck-row')
        .map((row) => [
          within(row).getByTestId('cloud-folder-stuck-path').textContent,
          within(row).getByTestId('cloud-folder-stuck-reason').textContent,
          within(row).getByTestId('cloud-folder-stuck-next-step').textContent,
          buttonsIn(row),
        ]),
    ).toEqual(
      ['docs/a.md', 'docs/b.md', 'docs/d.md'].map((path) => [
        path,
        "This is a link, so it isn't synced",
        'To sync the file, replace the link with a copy of the file it points to.',
        ['Show in folder', 'Dismiss'],
      ]),
    );
    expect(screen.getByRole('button', { name: 'Show in folder docs/b.md' })).toBeDefined();

    await userEvent.click(screen.getByRole('button', { name: 'Dismiss docs/b.md' }));

    expect(
      within(group)
        .getAllByTestId('cloud-folder-stuck-row')
        .map((row) => row.dataset.doc),
    ).toEqual(['asset:docs/a.md', 'asset:docs/d.md']);
    expect(group.dataset.count).toBe('2');
    expect([...dismissedCloudFolderIncidents(BRAIN_URL)]).toEqual(['incident docs/b.md']);
    expect(screen.getByRole('button', { name: 'Show in folder docs/d.md' })).toHaveFocus();
  });

  test('conflicts in one folder group only with conflicts changed on the same side', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          stuckDoc({ incidentId: 'both-a', documentPath: 'notes/a.md', relPath: 'notes/a.md' }),
          stuckDoc({
            incidentId: 'cloud-deleted',
            documentPath: 'notes/b.md',
            relPath: 'notes/b.md',
            shape: 'modify-delete',
          }),
          stuckDoc({
            incidentId: 'local-deleted',
            documentPath: 'notes/c.md',
            relPath: 'notes/c.md',
            shape: 'delete-modify',
          }),
          stuckDoc({ incidentId: 'both-d', documentPath: 'notes/d.md', relPath: 'notes/d.md' }),
        ],
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');

    expect(listedItems(list)).toEqual([
      ['group', 'conflict', '2'],
      ['row', 'conflict', 'notes/b.md'],
      ['row', 'conflict', 'notes/c.md'],
    ]);
    expect(
      within(folderRow(list, 'notes/')).getByTestId('cloud-folder-stuck-group-reason').textContent,
    ).toBe('You and the cloud both changed this file');
  });

  test('holds carried over from the move group by folder and cause apart from ordinary conflicts, and each names its cause, says it has been on hold since the move and offers Resolve', async () => {
    const carried = (
      name: string,
      cause: CloudConvertWaitingCause,
      shape: CloudFolderConflictShape = 'both-modified',
    ) =>
      stuckDoc({
        incidentId: `carried ${name}`,
        documentPath: `notes/${name}.md`,
        relPath: `notes/${name}.md`,
        shape,
        detail: carriedHoldDetail(cause),
      });
    const hardLinks = 'Files with a second hard link';
    const onHold =
      "On hold since this brain moved to the cloud. This file doesn't sync until you resolve it.";
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          carried('a', 'hard-link'),
          stuckDoc({ incidentId: 'ordinary', documentPath: 'notes/b.md', relPath: 'notes/b.md' }),
          carried('c', 'hard-link', 'delete-modify'),
          carried('d', 'outside-file'),
        ],
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');

    expect(listedItems(list)).toEqual([
      ['group', 'conflict', '2'],
      ['row', 'conflict', 'notes/b.md'],
      ['row', 'conflict', 'notes/d.md'],
    ]);
    const group = await expandFolderRow(list, 'notes/');
    expect(within(group).getByTestId('cloud-folder-stuck-group-reason').textContent).toBe(
      hardLinks,
    );
    const shown = (row: HTMLElement) => [
      within(row).getByTestId('cloud-folder-stuck-path').textContent,
      within(row).getByTestId('cloud-folder-stuck-reason').textContent,
      within(row).queryByTestId('cloud-folder-stuck-next-step')?.textContent ?? null,
      Array.from(row.querySelectorAll('a, button'), (control) => control.textContent),
    ];
    expect(within(group).getAllByTestId('cloud-folder-stuck-row').map(shown)).toEqual([
      ['notes/a.md', hardLinks, onHold, ['Resolve']],
      ['notes/c.md', hardLinks, onHold, ['Resolve']],
    ]);
    const rows = Array.from(
      list.querySelectorAll<HTMLElement>(':scope > [data-testid="cloud-folder-stuck-row"]'),
    );
    expect(rows.map(shown)).toEqual([
      ['notes/b.md', 'You and the cloud both changed this file', null, ['Resolve']],
      [
        'notes/d.md',
        "Files OpenKnowledge didn't write, at a new page's path or where a page is being renamed to",
        onHold,
        ['Resolve'],
      ],
    ]);
    expect(screen.getByRole('link', { name: 'Resolve notes/d.md' })).toBeVisible();
  });

  test('files the background process is still recovering keep their own rows, so each shows its own recovery state', async () => {
    installDesktop(
      folderState({
        phase: 'repairing',
        stuck: [
          machineDoc({ incidentId: 'retry-a', documentPath: 'notes/a.md', relPath: 'notes/a.md' }),
          machineDoc({ incidentId: 'retry-b', documentPath: 'notes/b.md', relPath: 'notes/b.md' }),
        ],
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');

    expect(listedItems(list)).toEqual([
      ['row', 'internal', 'notes/a.md'],
      ['row', 'internal', 'notes/b.md'],
    ]);
  });

  test('files at the top of the folder group under a label for the top level', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [linkDoc('AGENTS.md'), linkDoc('GEMINI.md')],
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');

    expect(listedItems(list)).toEqual([['group', 'symlink', '2']]);
    expect(folderRow(list, 'Top of the brain')).toBeDefined();
  });

  test('a folder name holding a bidi-override character shows escaped on its folder row instead of reordering the name', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [linkDoc('invoices/report\u202Efdp/a.md'), linkDoc('invoices/report\u202Efdp/b.md')],
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');

    expect(listedItems(list)).toEqual([['group', 'symlink', '2']]);
    const folder = within(list).getByTestId('cloud-folder-stuck-group-folder');
    expect(folder.textContent).toBe('invoices/report\\u202efdp/');
    expect(folder.getAttribute('title')).toBe('invoices/report\\u202efdp/');
  });

  test('a folder row holding a held file carries the attention a held row shows', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          heldFile(),
          heldFile({
            incidentId: 'incident-sibling',
            documentPath: 'media/a.png',
            relPath: 'media/a.png',
          }),
        ],
      }),
      { assetStatuses: [heldStatus()] },
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');

    await waitFor(() => {
      expect(folderRow(list, 'media/').dataset.attention).toBe('true');
    });
    const group = await expandFolderRow(list, 'media/');
    expect(
      within(group)
        .getAllByTestId('cloud-folder-stuck-row')
        .map((row) => [row.dataset.doc, row.dataset.attention]),
    ).toEqual([
      [HELD_PATH, 'true'],
      ['media/a.png', undefined],
    ]);
  });

  test('a folder row down to one file turns back into a row of its own, with focus on that file', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [linkDoc('docs/a.md'), linkDoc('docs/b.md'), linkDoc('notes/c.md')],
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');
    await expandFolderRow(list, 'docs/');

    await userEvent.click(screen.getByRole('button', { name: 'Dismiss docs/a.md' }));

    expect(listedItems(list)).toEqual([
      ['row', 'symlink', 'asset:docs/b.md'],
      ['row', 'symlink', 'asset:notes/c.md'],
    ]);
    expect([...dismissedCloudFolderIncidents(BRAIN_URL)]).toEqual(['incident docs/a.md']);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Show in folder docs/b.md' })).toHaveFocus();
    });
  });
});
