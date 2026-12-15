import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  brainAnswerFor,
  brainPrincipalFor,
  brainPrincipalOverStorageLimit,
} from '@/lib/brain-role-principal.test-helper';
import { toast, toastId } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/components/PageListContext', () => ({ usePageList: () => pageListDouble() }));
vi.mock('@/components/NewItemDialog', () => ({
  NewItemDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="New file" /> : null,
}));

const { FolderOverview } = await import('./FolderOverview');

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
});

function renderFolderAs(role: 'viewer' | 'editor') {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  renderWithI18n(<FolderOverview folderPath="guides" />);
}

describe('New on a folder page, for each brain role', () => {
  test('a Brain Viewer who clicks it is told they can view but not change the brain, and no dialog opens', async () => {
    const refused = vi.spyOn(toast, 'show');
    renderFolderAs('viewer');

    await userEvent.click(await screen.findByRole('button', { name: 'New' }));

    expect(refused).toHaveBeenCalledExactlyOnceWith({
      title:
        'You can view this brain but not change it. Ask a brain Owner or Editor for edit access.',
      tone: 'error',
      id: toastId('edit-access-refused'),
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('a Brain Editor whose workspace is out of storage for documents is told so, and no dialog opens', async () => {
    const brainId = '11111111-2222-4333-8444-555555555555';
    const pageBefore = location.href;
    history.replaceState(history.state, '', `/projects/${brainId}/`);
    onTestFinished(() => history.replaceState(history.state, '', pageBefore));
    renderWithI18n(<BaseToaster />);
    const principal = brainPrincipalOverStorageLimit('editor', 'documentStorage');
    const reread = vi.fn(async (_input: RequestInfo | URL) =>
      Response.json(brainAnswerFor(brainId, principal)),
    );
    vi.stubGlobal('fetch', reread);
    setBrowserBrainId(brainId);
    bindBrowserBrainPrincipal(principal);
    renderWithI18n(<FolderOverview folderPath="guides" />);

    await userEvent.click(await screen.findByRole('button', { name: 'New' }));
    await vi.waitFor(() => expect(reread).toHaveBeenCalledOnce());
    const [asked] = reread.mock.calls[0] ?? [];
    expect(new URL(asked instanceof Request ? asked.url : String(asked), location.href).href).toBe(
      `${location.origin}/v1/brains/${brainId}`,
    );

    expect(shownNotices()).toEqual([
      {
        type: 'error',
        title: 'This workspace is out of storage',
        description:
          "New documents can't be added until there's room for them. Delete documents you no longer need, or upgrade the workspace plan.",
      },
    ]);
    expect(screen.getAllByRole('dialog')).toEqual([
      screen.getByRole('dialog', { name: 'This workspace is out of storage' }),
    ]);
  });

  test('a Brain Editor who clicks it is asked for the new file', async () => {
    const refused = vi.spyOn(toast, 'show');
    renderFolderAs('editor');

    await userEvent.click(await screen.findByRole('button', { name: 'New' }));

    expect(screen.queryByRole('dialog', { name: 'New file' })).not.toBeNull();
    expect(refused).not.toHaveBeenCalled();
  });
});
