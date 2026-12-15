import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent as browserUser } from 'vitest/browser';
import { requestCloudFolderOpen } from '@/lib/cloud-folder-state';
import {
  activityRow,
  BRAIN_URL,
  FOLDER,
  folderState,
  inFolderSyncSettings,
  installDesktop,
  openBadge,
  renderBadge,
  stuckDoc,
  uninstallDesktop,
} from './CloudFolderBadge.test-helper';

const LONG_FOLDER =
  '/private/tmp/okqa.29bu/r2oPjyd/h/OpenKnowledge/Local Cloud/Local cloud project-a';

const NEEDS_ATTENTION = { phase: 'needs-attention', stuck: [stuckDoc()] } as const;

function withNotice(state: CloudFolderState): CloudFolderState {
  return {
    ...state,
    unseen: 1,
    activity: [activityRow({ id: 'kept', kind: 'info', reason: 'asset-kept-both', unseen: true })],
  };
}

function textBoxes(element: HTMLElement, from: number, to: number): DOMRect[] {
  const text = element.firstChild;
  if (text === null) throw new Error('the element has no text');
  const range = document.createRange();
  range.setStart(text, from);
  range.setEnd(text, to);
  return [...range.getClientRects()];
}

async function restingStyle(
  element: HTMLElement,
): Promise<{ borderColor: string; background: string }> {
  await browserUser.unhover(element, { position: { x: 0, y: 0 } });
  element.blur();
  await Promise.all(element.getAnimations().map((animation) => animation.finished));
  const style = getComputedStyle(element);
  return { borderColor: style.borderTopColor, background: style.backgroundColor };
}

afterEach(() => {
  vi.restoreAllMocks();
  uninstallDesktop();
});

describe('CloudFolderBadge file names on screen', () => {
  test("a long folder path keeps its last part, the folder's own name, on screen", async () => {
    installDesktop(folderState({ ...NEEDS_ATTENTION, folder: LONG_FOLDER }));
    renderBadge();
    await openBadge();

    const path = await screen.findByTestId('cloud-folder-path');
    expect(path.textContent).toBe(LONG_FOLDER);
    expect(path.getAttribute('title')).toBe(LONG_FOLDER);
    expect(path.scrollWidth).toBeLessThanOrEqual(path.clientWidth);
    const box = path.getBoundingClientRect();
    const name = textBoxes(path, LONG_FOLDER.lastIndexOf('/') + 1, LONG_FOLDER.length);
    expect(name.length).toBeGreaterThan(0);
    for (const glyphs of name) {
      expect(glyphs.width).toBeGreaterThan(0);
      expect(glyphs.left).toBeGreaterThanOrEqual(box.left - 0.5);
      expect(glyphs.right).toBeLessThanOrEqual(box.right + 0.5);
    }
  });
});

describe('CloudFolderBadge folder settings action', () => {
  test('the settings action is drawn like Open folder beside it', async () => {
    installDesktop(withNotice(folderState()));
    renderBadge();
    await openBadge();

    const settings = await screen.findByRole('link', { name: 'Folder settings' });
    const openFolder = screen.getByRole('button', { name: 'Open folder' });
    await browserUser.hover(openFolder);
    expect(openFolder.matches(':hover')).toBe(true);
    expect(await restingStyle(settings)).toEqual(await restingStyle(openFolder));
  });
});

describe('CloudFolderBadge asked to open from outside the window', () => {
  test('a folder sync request for this brain opens Folder sync settings, which lists every file not synced', async () => {
    installDesktop(folderState(NEEDS_ATTENTION));
    const { router } = renderBadge();
    await screen.findByTestId('cloud-folder-badge');
    expect(screen.queryByTestId('cloud-folder-stuck')).toBeNull();

    act(() => requestCloudFolderOpen(BRAIN_URL));

    await expect.poll(() => inFolderSyncSettings(router)).toBe(true);
    const rows = await within(await screen.findByTestId('cloud-folder-stuck')).findAllByTestId(
      'cloud-folder-stuck-row',
    );
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining('notes/plan.md')]);
    expect(screen.queryByTestId('cloud-folder-path')).toBeNull();
  });

  test('a request made before the window shows the badge is answered once, and not again after a remount', async () => {
    installDesktop(folderState(NEEDS_ATTENTION));
    act(() => requestCloudFolderOpen(BRAIN_URL));
    const view = renderBadge();

    await expect.poll(() => inFolderSyncSettings(view.router)).toBe(true);
    view.unmount();

    const again = renderBadge();
    await screen.findByRole('button', { name: 'Folder sync: Needs attention' });
    await act(async () => {});
    expect(inFolderSyncSettings(again.router)).toBe(false);
  });

  test('a request for a brain with no folder linked takes the person to Folder sync settings', async () => {
    installDesktop(null);
    const { router } = renderBadge();

    act(() => requestCloudFolderOpen(BRAIN_URL));

    await expect.poll(() => inFolderSyncSettings(router)).toBe(true);
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Choose folder' })).toBeVisible();
  });

  test('a request for a healthy folder with nothing in the header still takes the person to its settings', async () => {
    installDesktop(folderState());
    const { router } = renderBadge();

    act(() => requestCloudFolderOpen(BRAIN_URL));

    await expect.poll(() => inFolderSyncSettings(router)).toBe(true);
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
    expect((await screen.findByTestId('folder-sync-path')).getAttribute('title')).toBe(FOLDER);
  });
});
