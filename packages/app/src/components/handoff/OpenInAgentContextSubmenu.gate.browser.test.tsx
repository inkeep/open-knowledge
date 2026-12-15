import type { HandoffTarget, InstallState } from '@inkeep/openknowledge-core';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { ApplyAgentConnectionsResult } from '@/lib/agent-connections';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { terminalAgentSnapshot } from '../terminal-agent-connections.test-helper';

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return {
    ...actual,
    useTheme: () => ({ resolvedTheme: 'light' }),
  };
});

const openExternal = vi.fn(async () => ({ ok: true as const }));
const dispatchHandoff = vi.fn(async () => ({ ok: true as const }));
vi.doMock('@/lib/handoff/open-external', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/open-external')>();
  return {
    ...actual,
    openExternal,
  };
});
const menuOverrides: { current: Readonly<Record<string, boolean>> } = { current: {} };
vi.doMock('@/lib/acp/enabled-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/enabled-agents')>();
  return {
    ...actual,
    useEnabledOverrides: () => menuOverrides.current,
    getEnabledOverrides: () => menuOverrides.current,
  };
});
vi.doMock('@/lib/handoff/dispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/dispatch')>();
  return {
    ...actual,
    dispatchHandoff,
  };
});
vi.doMock('@/lib/handoff/telemetry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff/telemetry')>();
  return {
    ...actual,
    recordHandoff: vi.fn(async () => undefined),
  };
});

const { desktopEnabledKey } = await import('@/lib/acp/enabled-agents');
const { ExternalHandoffGateProvider } = await import('./ExternalHandoffGate');
const { OpenInAgentContextSubmenu } = await import('./OpenInAgentContextSubmenu');
const { useHandoffDispatch } = await import('./useHandoffDispatch');

const input = {
  docContext: { relativePath: 'notes/today.md' },
  docPath: '/project/notes/today.md',
  projectDir: '/project',
};

function states(codexInstalled: boolean): Record<HandoffTarget, InstallState> {
  return {
    'claude-code': { installed: false, lastChecked: 1 },
    codex: { installed: codexInstalled, lastChecked: 1 },
    cursor: { installed: false, lastChecked: 1 },
  };
}

function FileTreeMenu({ codexInstalled }: { codexInstalled: boolean }) {
  const [open, setOpen] = useState(true);
  const { dispatch } = useHandoffDispatch();
  return (
    <>
      <Button>File row</Button>
      <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenuTrigger
          nativeButton={false}
          render={<span aria-hidden="true" tabIndex={-1} />}
        />
        <DropdownMenuContent>
          <OpenInAgentContextSubmenu
            input={input}
            installStates={states(codexInstalled)}
            isElectronHost
            dispatch={dispatch}
            onBeforeLaunch={() => setOpen(false)}
            restoreFocus={() =>
              screen.getByRole('button', { name: 'File row', hidden: true }).focus()
            }
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

function renderFileTreeMenu(
  codexInstalled: boolean,
  applyConnections: () => Promise<ApplyAgentConnectionsResult>,
) {
  return renderWithI18n(
    <TooltipProvider>
      <ExternalHandoffGateProvider applyConnections={applyConnections}>
        <FileTreeMenu codexInstalled={codexInstalled} />
      </ExternalHandoffGateProvider>
    </TooltipProvider>,
  );
}

async function selectCodex() {
  await userEvent.hover(await screen.findByRole('menuitem', { name: 'Open with AI' }));
  await waitFor(() => {
    expect(document.querySelector('[data-slot="dropdown-menu-sub-content"]')).toBeTruthy();
  });
  await userEvent.click(screen.getByRole('menuitem', { name: 'Open with AI ChatGPT Desktop' }));
}

describe('FileTree external handoff', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    menuOverrides.current = {};
  });

  test('an explicitly enabled app that is absent opens its installer without showing setup', async () => {
    menuOverrides.current = { [desktopEnabledKey('codex')]: true };
    const applyConnections = vi.fn(async () => ({
      ok: true,
      report: { actions: [], conflicts: [], withheld: [] },
      snapshot: terminalAgentSnapshot(),
    }));
    renderFileTreeMenu(false, applyConnections);

    await selectCodex();

    await waitFor(() => {
      expect(openExternal).toHaveBeenCalledWith('https://developers.openai.com/codex/app');
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(applyConnections).not.toHaveBeenCalled();
    expect(dispatchHandoff).not.toHaveBeenCalled();
  });

  test('canceling setup after the live submenu closes returns focus to the file row', async () => {
    const applyConnections = vi.fn(async () => ({
      ok: true,
      report: { actions: [], conflicts: [], withheld: [] },
      snapshot: terminalAgentSnapshot(),
    }));
    renderFileTreeMenu(true, applyConnections);

    await selectCodex();
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'File row', hidden: true }),
    );
    expect(dispatchHandoff).not.toHaveBeenCalled();
  });
});
