import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { setBrowserBrainEntryAccess, VIEW_ONLY_ACCESS } from '@/lib/brain-capabilities';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

function installBridge(platform: 'win32' | 'linux') {
  const dispatch = vi.fn((request: { kind: string }) =>
    Promise.resolve(request.kind === 'query' ? null : undefined),
  );
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    platform,
    windowKind: 'main',
    config: { ptyAvailable: false },
    menu: { dispatch },
  };
  return dispatch;
}

async function openFileMenu() {
  const { AppMenubar } = await import('./AppMenubar');
  render(<AppMenubar />);
  await userEvent.click(screen.getByRole('menuitem', { name: 'File' }));
  return screen.findByRole('menuitem', { name: /^New window/ });
}

describe('New window in the drawn File menu', () => {
  afterEach(() => {
    cleanup();
    (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  });

  test.each(['win32', 'linux'] as const)(
    'on %s it shows its key and asks main for a new window',
    async (platform) => {
      const dispatch = installBridge(platform);
      const newWindow = await openFileMenu();

      expect(newWindow.textContent).toContain('Ctrl+Shift+N');
      await userEvent.click(newWindow);
      expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'new-window' });
    },
  );

  test('a window on a brain the person can only view still offers it', async () => {
    onTestFinished(() => setBrowserBrainEntryAccess(null));
    setBrowserBrainEntryAccess(VIEW_ONLY_ACCESS);
    const dispatch = installBridge('linux');
    const newWindow = await openFileMenu();

    expect(screen.queryByRole('menuitem', { name: /^New file/ })).toBeNull();
    await userEvent.click(newWindow);
    expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'new-window' });
  });
});
