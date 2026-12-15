import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopBridge, OkMenuAction } from '@/lib/desktop-bridge-types';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';

let reportBugRenderFails = false;
vi.doMock('./ReportBugDialog', () => ({
  ReportBugDialog: ({ capture, systemWide }: { capture: unknown; systemWide?: boolean }) => {
    const open = capture !== null;
    if (open && reportBugRenderFails) throw new Error('report dialog failed to render');
    return open ? (
      <div role="dialog" aria-label="Report a bug" data-system-wide={String(systemWide === true)} />
    ) : null;
  },
}));
vi.doMock('./FeedbackFormDialog', () => ({
  FeedbackFormDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Send feedback" /> : null,
}));
vi.doMock('./CreateBrainDialog', () => ({
  CreateBrainDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="New project" /> : null,
}));

const { DesktopMenuDialogs } = await import('./DesktopMenuDialogs');

function bridge(mode: string, collabUrl = ''): OkDesktopBridge {
  return {
    config: { mode, collabUrl },
    onMenuAction: () => () => {},
  } as unknown as OkDesktopBridge;
}

function showLocalBrain(): void {
  const brainId = parseDeviceBrainId('0a0b0c0d-0000-4000-8000-000000000001');
  if (brainId === undefined) throw new Error('not a brain id');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:5200',
    name: 'Notes',
    folder: '/Users/someone/notes',
  });
}

function dispatch(action: OkMenuAction): void {
  act(() => emitLocalMenuAction(action));
}

describe('DesktopMenuDialogs', () => {
  afterEach(() => {
    cleanup();
    switchBrainScope({ brainPath: null });
    __resetLocalMenuActionBusForTests();
    reportBugRenderFails = false;
    vi.restoreAllMocks();
  });

  test.each([
    ['report-bug', 'Report a bug'],
    ['send-feedback', 'Send feedback'],
  ] as const)('%s opens its dialog with no project mounted in the window', async (action, name) => {
    render(<DesktopMenuDialogs bridge={bridge('editor')} />);

    dispatch(action);

    expect(await screen.findByRole('dialog', { name })).not.toBeNull();
  });

  test('a project window reports scoped to its project', async () => {
    showLocalBrain();
    render(<DesktopMenuDialogs bridge={bridge('editor')} />);

    dispatch('report-bug');

    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' });
    expect(dialog.dataset.systemWide).toBe('false');
  });

  test('a project-bound terminal window reports scoped to that project', async () => {
    showLocalBrain();
    render(<DesktopMenuDialogs bridge={bridge('terminal', 'ws://localhost:5200/collab')} />);

    dispatch('report-bug');

    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' });
    expect(dialog.dataset.systemWide).toBe('false');
  });
});
