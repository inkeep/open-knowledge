import { cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { DropdownMenu, DropdownMenuContent } from '@/components/ui/base-dropdown-menu';
import { KNOWN_TARGETS } from '@/lib/handoff/targets';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { OpenInAgentMenuItem } from './OpenInAgentMenuItem';

function target(id: (typeof KNOWN_TARGETS)[number]['id']) {
  const found = KNOWN_TARGETS.find((entry) => entry.id === id);
  if (!found) throw new Error(`missing target ${id}`);
  return found;
}

function renderMenuItem(children: ReactNode) {
  renderWithI18n(
    <DropdownMenu open>
      <DropdownMenuContent>{children}</DropdownMenuContent>
    </DropdownMenu>,
  );
}

describe('OpenInAgentMenuItem runtime behavior', () => {
  afterEach(() => {
    cleanup();
  });

  test('enabled row dispatches through onSelect with an accessible target label', async () => {
    const selected: string[] = [];
    renderMenuItem(
      <OpenInAgentMenuItem
        target={target('codex')}
        installState={{ installed: true, lastChecked: 1 }}
        isElectronHost
        onSelect={() => selected.push('codex')}
      />,
    );

    await userEvent.click(await screen.findByRole('menuitem', { name: 'Open with AI ChatGPT' }));

    expect(selected).toEqual(['codex']);
  });

  test('not-installed Claude row exposes the install affordance only (no claude.ai web fallback)', async () => {
    const openedUrls: string[] = [];
    renderMenuItem(
      <OpenInAgentMenuItem
        target={target('claude-code')}
        installState={{ installed: false, lastChecked: 1 }}
        isElectronHost
        onSelect={() => {
          throw new Error('disabled row should not dispatch');
        }}
        openExternal={async (url) => {
          openedUrls.push(url);
          return { ok: true };
        }}
      />,
    );

    const trigger = await screen.findByRole('menuitem', {
      name: 'Open with AI Claude, Not installed',
    });
    expect(trigger.getAttribute('data-row-disabled')).toBe('');

    await userEvent.hover(trigger);
    await waitFor(() => {
      expect(screen.getByTestId('open-in-agent-submenu-claude-code')).toBeTruthy();
    });

    expect(screen.getByTestId('open-in-agent-message-claude-code').textContent).toBe(
      'Requires Claude Desktop.',
    );
    expect(screen.queryByTestId('open-in-agent-web-fallback-claude-code')).toBeNull();

    await userEvent.click(screen.getByTestId('open-in-agent-install-claude-code'));

    expect(openedUrls).toEqual(['https://claude.com/download']);
  });
});
