import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

function installBridge(platform: 'win32' | 'linux', windowKind = 'lone-file') {
  const dispatch = vi.fn((request: { kind: string }) =>
    Promise.resolve(request.kind === 'query' ? null : undefined),
  );
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    platform,
    windowKind,
    config: { ptyAvailable: false },
    menu: { dispatch },
  };
  return dispatch;
}

async function openFileMenu(singleFile = true) {
  const { AppMenubar } = await import('./AppMenubar');
  const { SingleFileModeProvider } = await import('@/lib/single-file-mode');
  render(
    singleFile ? (
      <SingleFileModeProvider>
        <AppMenubar />
      </SingleFileModeProvider>
    ) : (
      <AppMenubar />
    ),
  );
  await userEvent.click(screen.getByRole('menuitem', { name: 'File' }));
  await screen.findByRole('menuitem', { name: /Settings/ });
}

describe('the drawn File menu in a lone-file window', () => {
  afterEach(() => {
    cleanup();
    (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  });

  test.each(['win32', 'linux'] as const)('on %s keeps Settings', async (platform) => {
    const dispatch = installBridge(platform);
    await openFileMenu();

    await userEvent.click(screen.getByRole('menuitem', { name: /Settings/ }));
    expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'open-settings' });
  });

  test.each(['win32', 'linux'] as const)('on %s offers no Move to Trash', async (platform) => {
    installBridge(platform);
    await openFileMenu();

    expect(screen.queryByRole('menuitem', { name: /Move to/ })).toBeNull();
  });
});

describe('the drawn File menu in a brain window', () => {
  afterEach(() => {
    cleanup();
    (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  });

  test.each(['win32', 'linux'] as const)('on %s says Move to Trash', async (platform) => {
    installBridge(platform, 'main');
    await openFileMenu(false);

    expect(screen.getByRole('menuitem', { name: /^Move to Trash/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Recycle Bin/ })).toBeNull();
  });
});
