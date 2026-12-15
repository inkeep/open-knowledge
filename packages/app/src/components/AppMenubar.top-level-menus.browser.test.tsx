import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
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
}

describe('the drawn app menu bar top-level menus', () => {
  afterEach(() => {
    cleanup();
    (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  });

  test.each(['win32', 'linux'] as const)(
    'on %s it does not add a standalone Go menu',
    async (platform) => {
      installBridge(platform);
      const { AppMenubar } = await import('./AppMenubar');
      render(<AppMenubar />);

      const labels = within(screen.getByTestId('app-menubar'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent);
      expect(labels).toEqual(['File', 'Edit', 'View', 'Terminal', 'Window', 'Help']);
    },
  );
});
