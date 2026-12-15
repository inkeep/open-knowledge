import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/button';
import { useSettingsPageOpener } from './settings-page-opener';

const previousBridge = window.okDesktop;

afterEach(() => {
  cleanup();
  window.okDesktop = previousBridge;
});

function AgentSetupLink() {
  const openPage = useSettingsPageOpener();
  return (
    <Button type="button" onClick={() => void openPage?.('agent-connections')}>
      Agent setup
    </Button>
  );
}

test.each(['note', 'lone-file'] as const)(
  'agent setup in a Cloud %s window asks a main window for the Agent connections page',
  async (windowKind) => {
    const dispatch = vi.fn(async () => undefined);
    window.okDesktop = {
      windowKind,
      config: { mcpLauncher: 'cloud' },
      menu: { dispatch },
    } as unknown as OkDesktopBridge;
    render(<AgentSetupLink />);
    await page.getByRole('button', { name: 'Agent setup' }).click();
    expect(dispatch).toHaveBeenCalledWith({
      kind: 'command',
      command: 'open-settings',
      section: 'agent-connections',
    });
  },
);
