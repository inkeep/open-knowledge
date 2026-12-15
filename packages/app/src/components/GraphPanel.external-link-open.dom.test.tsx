import * as actualLinguiMacro from '@lingui/react/macro';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createQueryClient } from '@/lib/data/query-client';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

vi.doMock('@lingui/core/macro', () => ({
  ...actualLinguiMacro,
  t: renderLinguiTemplate,
  msg: renderLinguiTemplate,
}));

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Plural: ({ one }: { one: string }) => <>{one}</>,
  Trans: ({ children }: { children: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

vi.doMock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light' }),
}));

vi.doMock('@/components/PageListContext', () => ({
  usePageList: () =>
    pageListDouble({
      pages: new Set(['docs/Active']),
      pageTitles: new Map([['docs/Active', 'Active']]),
    }),
}));

type ExternalSelection = { kind: 'external'; id: string; label: string; url: string };

const graphHarness: { select?: (sel: ExternalSelection) => void } = {};

vi.doMock('@/components/GraphView', () => ({
  GraphView: ({
    isExpanded,
    onSelectNode,
  }: {
    isExpanded: boolean;
    onSelectNode?: (sel: ExternalSelection) => void;
  }) => {
    graphHarness.select = onSelectNode;
    return <div data-testid="graph-view" data-expanded={String(isExpanded)} />;
  },
}));

const EXTERNAL_URL = 'https://www.youtube.com/watch?v=abc123';

function setDesktopBridge(openExternal: (url: string) => Promise<void>) {
  (window as unknown as { okDesktop?: unknown }).okDesktop = { shell: { openExternal } };
}

describe('GraphPanel — external "Open link" routes to the OS browser', () => {
  let originalOpen: typeof window.open;

  beforeEach(() => {
    originalOpen = window.open;
  });

  afterEach(() => {
    cleanup();
    window.open = originalOpen;
    delete (window as unknown as { okDesktop?: unknown }).okDesktop;
    graphHarness.select = undefined;
  });

  async function expandAndSelectExternal() {
    const { GraphPanel } = await import('./GraphPanel');
    render(
      <QueryClientProvider client={createQueryClient()}>
        <TooltipProvider>
          <GraphPanel activeDocName="docs/Active" />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
    act(() => {
      graphHarness.select?.({
        kind: 'external',
        id: 'ext-1',
        label: 'Kayak Fishing PNW',
        url: EXTERNAL_URL,
      });
    });
  }

  test('Electron host: "Open link" calls okDesktop.shell.openExternal and never window.open', async () => {
    const openExternal = vi.fn(async () => {});
    setDesktopBridge(openExternal);
    const openSpy = vi.fn(() => null);
    window.open = openSpy as unknown as typeof window.open;

    await expandAndSelectExternal();
    await userEvent.click(screen.getByRole('button', { name: 'Open link' }));

    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith(EXTERNAL_URL, { newWindow: true });
    expect(openSpy).not.toHaveBeenCalled();
  });

  test('Web host (no bridge): "Open link" falls back to window.open in a new tab', async () => {
    const openSpy = vi.fn(() => null);
    window.open = openSpy as unknown as typeof window.open;

    await expandAndSelectExternal();
    await userEvent.click(screen.getByRole('button', { name: 'Open link' }));

    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(EXTERNAL_URL, '_blank', 'noopener,noreferrer');
  });
});

expectPageListDoublesToConform('usePageList');
