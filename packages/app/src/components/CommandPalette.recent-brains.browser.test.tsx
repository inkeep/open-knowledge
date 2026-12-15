import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { RecentBrainEntry } from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    usePageList: () => pageListDouble({ pages: new Set<string>() }),
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useOpenBlobRunner: () => null,
    useDocumentContext: () => ({ activeDocName: null, activeTarget: null }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return {
    ...actual,
    useHandoffDispatch: () => ({ dispatch: async () => {} }),
  };
});

vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return {
    ...actual,
    NewItemDialog: () => null,
  };
});
vi.doMock('@/components/CreateBrainDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/CreateBrainDialog')>();
  return {
    ...actual,
    CreateBrainDialog: () => null,
  };
});
vi.doMock('@/components/ReportBugDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ReportBugDialog')>();
  return {
    ...actual,
    ReportBugDialog: () => null,
  };
});
vi.doMock('@/components/FeedbackFormDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/FeedbackFormDialog')>();
  return {
    ...actual,
    FeedbackFormDialog: () => null,
  };
});

const { CommandPalette } = await import('./CommandPalette');

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const SHOWN = {
  host: 'device',
  brainId: issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
} as const;
const FIELD_NOTES = {
  host: 'device',
  brainId: issued(parseDeviceBrainId('6fa459ea-ee8a-4ca4-894e-db77e160355e')),
} as const;
const TEAM_PLANS = {
  host: 'cloud',
  server: issued(parseCloudServer('https://cloud.example')),
  brainId: issued(parseCloudBrainId('0195ca00-0000-7000-8000-000000000001')),
} as const;
const RECENT_BRAINS: readonly RecentBrainEntry[] = [
  { brain: SHOWN, name: 'This one', folder: '/Users/ada/this-one' },
  { brain: FIELD_NOTES, name: 'Field notes', folder: '/Users/ada/Documents/field-notes' },
  { brain: TEAM_PLANS, name: 'Team plans', folder: null },
];

function openPalette() {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: { recentBrains: () => RECENT_BRAINS },
    otherMembers: {
      platform: 'darwin',
      config: { ptyAvailable: false } as unknown as OkDesktopBridge['config'],
    },
  });
  enterListedBrain({
    brain: SHOWN,
    server: 'http://127.0.0.1:52011',
    name: 'This one',
    folder: '/Users/ada/this-one',
  });
  renderWithI18n(
    <TooltipProvider>
      <CommandPalette bridge={window.okDesktop ?? null} open onOpenChange={() => {}} />
    </TooltipProvider>,
  );
  return bridge;
}

function recentRows(): string[] {
  return screen
    .queryAllByTestId(/^command-palette-recent-(?!remove-|context-)/)
    .map((row) => row.textContent ?? '');
}

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
});

test('the recent brains list what main answers, Cloud brains included, without the brain this window shows', async () => {
  openPalette();

  await expect
    .poll(recentRows)
    .toEqual(['Field notes/Users/ada/Documents/field-notes', 'Team plans']);
});

test('picking a recent brain asks main to land it by the window rule', async () => {
  const bridge = openPalette();

  await userEvent.click(await screen.findByText('Team plans'));

  await expect.poll(() => bridge.requests.land).toEqual([{ kind: 'brain', brain: TEAM_PLANS }]);
});

test('removing a recent brain forgets it in main and removes its row', async () => {
  const bridge = openPalette();
  await screen.findByText('Field notes');

  await userEvent.click(screen.getByText('Field notes'), { button: 'right' });
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove from recent brains' }));

  await expect.poll(() => bridge.requests.forgetRecent).toEqual([{ brain: FIELD_NOTES }]);
  await expect.poll(recentRows).toEqual(['Team plans']);
});

test("a query spanning a recent brain's name and folder finds it", async () => {
  openPalette();
  await screen.findByText('Field notes');

  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'field documents' } });

  await expect.poll(recentRows).toEqual(['Field notes/Users/ada/Documents/field-notes']);
});

test('recent brains found only by their keywords follow a command group that matches by label', async () => {
  openPalette();
  await screen.findByText('Field notes');

  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'open' } });

  const openFolder = await screen.findByText('Open folder');
  const firstRecent = await screen.findByText('Field notes');
  expect(
    openFolder.compareDocumentPosition(firstRecent) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});
