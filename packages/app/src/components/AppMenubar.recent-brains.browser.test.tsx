import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { RecentBrainEntry } from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const FIELD_NOTES: RecentBrainEntry = {
  brain: {
    host: 'device',
    brainId: issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
  },
  name: 'Field notes',
  folder: '/home/ada/field-notes',
};

function installBridge(recent: readonly RecentBrainEntry[]) {
  const dispatch = vi.fn((request: { kind: string }) =>
    Promise.resolve(request.kind === 'query' ? null : undefined),
  );
  const land = vi.fn(async () => {});
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    platform: 'linux',
    config: { ptyAvailable: false, singleFile: false },
    menu: { dispatch },
    landing: { recentBrains: async () => recent, land },
  };
  return { dispatch, land };
}

async function openRecentBrainMenu() {
  const { AppMenubar } = await import('./AppMenubar');
  render(<AppMenubar />);
  await userEvent.click(screen.getByRole('menuitem', { name: 'File' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Recent brain' }));
}

describe('Recent brain in the drawn File menu', () => {
  afterEach(() => {
    cleanup();
    (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  });

  test("lists main's recent brains and asks main to land the one picked", async () => {
    const { land } = installBridge([FIELD_NOTES]);
    await openRecentBrainMenu();

    await userEvent.click(await screen.findByRole('menuitem', { name: 'Field notes' }));

    expect(land).toHaveBeenCalledWith({ kind: 'brain', brain: FIELD_NOTES.brain });
  });

  test('Clear menu still asks main to clear its recent brains', async () => {
    const { dispatch } = installBridge([FIELD_NOTES]);
    await openRecentBrainMenu();

    await userEvent.click(await screen.findByRole('menuitem', { name: 'Clear menu' }));

    expect(dispatch).toHaveBeenCalledWith({ kind: 'command', command: 'clear-recent-projects' });
  });

  test('with no recent brains it says so', async () => {
    installBridge([]);
    await openRecentBrainMenu();

    expect(await screen.findByRole('menuitem', { name: 'No recent brains' })).toBeTruthy();
  });
});
