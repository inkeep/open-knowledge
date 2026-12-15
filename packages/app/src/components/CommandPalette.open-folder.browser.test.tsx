import { cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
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

afterEach(() => {
  cleanup();
});

test("the palette's Open Folder asks main, which picks the window as it does for the menu", async () => {
  const dispatched: unknown[] = [];
  installDesktopBridgeStandIn({
    windowKind: 'main',
    otherMembers: {
      platform: 'darwin',
      config: { ptyAvailable: false } as unknown as OkDesktopBridge['config'],
      menu: {
        dispatch: async (request) => {
          dispatched.push(request);
          return undefined;
        },
      } as OkDesktopBridge['menu'],
    },
  });
  renderWithI18n(
    <TooltipProvider>
      <CommandPalette bridge={window.okDesktop ?? null} open onOpenChange={() => {}} />
    </TooltipProvider>,
  );

  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'open folder' } });
  fireEvent.click(await screen.findByTestId('command-palette-open-folder'));

  await expect.poll(() => dispatched).toEqual([{ kind: 'command', command: 'open-folder-dialog' }]);
});
