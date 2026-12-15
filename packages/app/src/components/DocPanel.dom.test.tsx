import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';
import {
  expectVisualClassTokens,
  expectVisualClassTokensAbsent,
} from '@/test-utils/visual-contract';

type WindowGlobals = { NodeFilter?: typeof NodeFilter };
type GlobalWithDomShims = typeof globalThis &
  WindowGlobals & { window?: WindowGlobals; ResizeObserver?: unknown };
const g = globalThis as GlobalWithDomShims;
if (g.NodeFilter === undefined && g.window?.NodeFilter !== undefined) {
  g.NodeFilter = g.window.NodeFilter;
}
if (g.ResizeObserver === undefined) {
  class NoopResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  g.ResizeObserver = NoopResizeObserver;
}

import * as actualLinguiMacro from '@lingui/react/macro';

vi.doMock('@lingui/core/macro', () => ({
  ...actualLinguiMacro,
  t: renderLinguiTemplate,
  msg: renderLinguiTemplate,
}));
vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children: ReactNode }) => children,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

let singleFileValue = false;
vi.doMock('@/lib/single-file-mode', () => ({ useSingleFileMode: () => singleFileValue }));

let commentsAvailableValue = false;
vi.doMock('@/comments/provider', () => ({ useCommentsAvailable: () => commentsAvailableValue }));

vi.doMock('@/components/OutlinePanel', () => ({
  OutlinePanel: () => <div data-testid="outline-panel" />,
}));
vi.doMock('@/components/LinksPanel', () => ({
  LinksPanel: () => <div data-testid="links-panel" />,
}));
vi.doMock('@/components/TimelinePanel', () => ({
  TimelineContent: () => <div data-testid="timeline-panel" />,
}));

const { DocPanel } = await import('./DocPanel');
const { __resetServerCapabilitiesStoreForTests, setAdvertisedServerCapabilities } = await import(
  '@/lib/server-capabilities-store'
);

type Tab = 'outline' | 'links' | 'graph' | 'timeline' | 'comments';

function renderPanel(activeTab: Tab) {
  return render(
    <TooltipProvider>
      <DocPanel
        docName="notes"
        isSourceMode={false}
        activeTab={activeTab}
        onActiveTabChange={() => {}}
      />
    </TooltipProvider>,
  );
}

afterEach(() => {
  cleanup();
  singleFileValue = false;
  commentsAvailableValue = false;
  __resetServerCapabilitiesStoreForTests();
});

describe('DocPanel — tab gating', () => {
  test('a project without server comments drops the Comments tab', () => {
    renderPanel('outline');
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(screen.queryByRole('tab', { name: /comments/i })).toBeNull();
  });

  test('a server that advertises no link graph drops Links and Graph', () => {
    setAdvertisedServerCapabilities({ linkGraph: false });
    renderPanel('graph');
    expect(screen.queryByRole('tab', { name: /links/i })).toBeNull();
    expect(screen.queryByRole('tab', { name: /graph/i })).toBeNull();
    expect(screen.getByTestId('outline-panel')).toBeTruthy();
  });
});

describe('DocPanel — card top bar', () => {
  test('the icon row is a 44px top bar with no hairline under it', () => {
    renderPanel('outline');
    const header = document.querySelector('[data-doc-panel-header]');
    expectVisualClassTokens(header?.getAttribute('class'), ['h-11', 'shrink-0']);
    expectVisualClassTokensAbsent(header?.getAttribute('class'), [
      'pe-9',
      '[-webkit-app-region:drag]',
      'shadow-[inset_0_-1px_0_var(--border)]',
    ]);
    expect(header?.contains(screen.getByRole('tab', { name: 'Outline' }))).toBe(true);
  });
});
