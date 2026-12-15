import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { APP_HEADER_HEIGHT, AppHeader } from '@/components/AppHeader';
import { TooltipProvider } from '@/components/ui/tooltip';
import { queryClient } from '@/lib/data/query-client';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibility,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import {
  expectVisualClassTokens,
  expectVisualClassTokensAbsent,
} from '@/test-utils/visual-contract';

const searchRender = vi.hoisted(() => ({ throws: false }));
const shell = vi.hoisted(() => ({
  singleFile: false,
  activeDocName: 'docs/notes' as string | null,
  activeTarget: { kind: 'doc' } as unknown,
}));

vi.mock('@/lib/single-file-mode', () => ({
  useSingleFileMode: () => shell.singleFile,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeDocName: shell.activeDocName,
    activeTarget: shell.activeTarget,
    activeProvider: null,
  }),
}));

vi.mock('@/presence/PresenceBar', () => ({
  PresenceBar: () => <div data-testid="presence-bar" />,
}));

vi.mock('@/components/HelpPopover', () => ({
  HelpPopover: () => <button type="button">Resources</button>,
}));

vi.mock('@/components/HeaderSearchBar', async () => {
  const actual = await vi.importActual<typeof import('@/components/HeaderSearchBar')>(
    '@/components/HeaderSearchBar',
  );
  return {
    ...actual,
    HeaderSearchBar: (props: ComponentProps<typeof actual.HeaderSearchBar>) => {
      if (searchRender.throws) throw new Error('search button render failed');
      return <actual.HeaderSearchBar {...props} />;
    },
  };
});

interface DesktopHostOptions {
  platform?: string;
  instanceLabel?: string;
  menu?: { dispatch: (request: { kind: string }) => Promise<unknown> };
}

function setElectronHost(
  enabled: boolean,
  { platform, instanceLabel, menu }: DesktopHostOptions = {},
) {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: enabled
      ? {
          platform,
          instanceLabel,
          menu,
          config: {
            mode: 'editor',
            projectName: 'Field Notes',
            projectPath: '/projects/field-notes',
            capabilities: { localFs: true },
          },
          state: { query: () => Promise.resolve({}) },
          project: { listRecent: () => Promise.resolve([]) },
        }
      : undefined,
  });
}

const onOpenSearch = vi.fn(() => {});

function HeaderProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>{children}</TooltipProvider>
    </QueryClientProvider>
  );
}

function renderHeader() {
  return render(<AppHeader onOpenSearch={onOpenSearch} />, { wrapper: HeaderProviders });
}

function leadingGroup(): HTMLElement {
  return screen.getByRole('banner').querySelector('[data-app-header-leading]') as HTMLElement;
}

function trailingGroup(): HTMLElement {
  return screen.getByRole('banner').querySelector('[data-app-header-trailing]') as HTMLElement;
}

interface HeaderMetrics {
  header: number;
  leading: number;
  compactBadgeLeading?: number;
  badgeLabel?: number;
  badges?: { instance?: number };
  trailing: number;
  collapsedTrailing?: number;
  paneButton?: number;
}

function mockHeaderMetrics(source: HeaderMetrics | (() => HeaderMetrics)) {
  const read = typeof source === 'function' ? source : () => source;
  const scrollWidth = vi
    .spyOn(Element.prototype, 'scrollWidth', 'get')
    .mockImplementation(function (this: Element) {
      const metrics = read();
      return this.hasAttribute('data-instance-badge-label') ? (metrics.badgeLabel ?? 0) : 0;
    });
  const offsetWidth = vi
    .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
    .mockImplementation(function (this: HTMLElement) {
      const metrics = read();
      if (this.hasAttribute('data-app-header')) return metrics.header;
      if (this.hasAttribute('data-app-header-leading')) {
        const badgeCompact = this.querySelector('[data-instance-badge-label].sr-only') !== null;
        const width =
          badgeCompact && metrics.compactBadgeLeading !== undefined
            ? metrics.compactBadgeLeading
            : metrics.leading;
        let foldedAway = 0;
        if (this.querySelector('[data-testid="instance-badge"]') === null) {
          foldedAway += metrics.badges?.instance ?? 0;
        }
        return width - foldedAway;
      }
      if (this.hasAttribute('data-app-header-badges')) {
        let width = 0;
        if (this.querySelector('[data-testid="instance-badge"]') !== null) {
          const compact = this.querySelector('[data-instance-badge-label].sr-only') !== null;
          width += (metrics.badges?.instance ?? 0) - (compact ? (metrics.badgeLabel ?? 0) : 0);
        }
        return width;
      }
      if (this.hasAttribute('data-app-header-trailing')) {
        const collapsed =
          this.querySelector('[data-testid="header-overflow-actions-trigger"]') !== null;
        const paneRow =
          this.querySelectorAll('[data-testid^="header-pane-button-"]').length *
          (metrics.paneButton ?? 0);
        return (
          (collapsed && metrics.collapsedTrailing !== undefined
            ? metrics.collapsedTrailing
            : metrics.trailing) + paneRow
        );
      }
      return 0;
    });
  return () => {
    offsetWidth.mockRestore();
    scrollWidth.mockRestore();
  };
}

function captureResizeObserver() {
  const observers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
  const original = globalThis.ResizeObserver;
  class CapturingResizeObserver {
    private readonly entry: { callback: ResizeObserverCallback; targets: Set<Element> };
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: new Set<Element>() };
      observers.push(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.add(target);
    }
    unobserve(target: Element) {
      this.entry.targets.delete(target);
    }
    disconnect() {
      this.entry.targets.clear();
    }
  }
  globalThis.ResizeObserver = CapturingResizeObserver as unknown as typeof ResizeObserver;
  return {
    flush(target?: Element) {
      for (const { callback, targets } of observers) {
        if (target !== undefined && !targets.has(target)) continue;
        act(() => {
          callback([], {} as ResizeObserver);
        });
      }
    },
    restore() {
      globalThis.ResizeObserver = original;
    },
  };
}

function overflowTrigger(): HTMLElement | null {
  return screen.queryByTestId('header-overflow-actions-trigger');
}

async function openOverflowPanel(): Promise<HTMLElement> {
  await userEvent.click(screen.getByTestId('header-overflow-actions-trigger'));
  return await waitFor(() => {
    const panel = document.querySelector('[data-header-overflow-actions]');
    expect(panel, 'the overflow trigger must open a panel').not.toBeNull();
    return panel as HTMLElement;
  });
}

const TRAILING_ACTION_QUERIES = [
  () => screen.queryByTestId('presence-bar'),
  () => screen.queryByRole('button', { name: 'Settings' }),
  () => screen.queryByRole('button', { name: 'Resources' }),
] as const;

const FOLDING_BADGES = '[data-testid="instance-badge"]';

const PANE_HIDDEN: PaneVisibility = { open: false, onScreen: false };

function publishPanes({ terminal = true }: { terminal?: boolean } = {}) {
  act(() => {
    paneVisibilityStore.publish({
      editor: null,
      agents: PANE_HIDDEN,
      terminal: terminal ? PANE_HIDDEN : null,
    });
  });
}

const CRAMPED: HeaderMetrics = { header: 600, leading: 220, trailing: 420, collapsedTrailing: 44 };
const ROOMY: HeaderMetrics = { header: 1_280, leading: 220, trailing: 420 };
const BADGES_FOLD: HeaderMetrics = {
  header: 600,
  leading: 300,
  compactBadgeLeading: 200,
  badgeLabel: 100,
  badges: { instance: 190 },
  trailing: 480,
  collapsedTrailing: 44,
};
const BADGE_CRAMPED: HeaderMetrics = {
  header: 700,
  leading: 300,
  compactBadgeLeading: 200,
  badgeLabel: 100,
  trailing: 420,
};

function follows(earlier: Element, later: Element): boolean {
  return (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

afterEach(() => {
  queryClient.clear();
  cleanup();
  setElectronHost(false);
  onOpenSearch.mockClear();
  searchRender.throws = false;
  shell.activeDocName = 'docs/notes';
  shell.activeTarget = { kind: 'doc' };
  shell.singleFile = false;
  __resetPaneVisibilityStoreForTests();
  vi.unstubAllGlobals();
});

describe('AppHeader', () => {
  test('a narrow single-file header folds secondary actions while keeping the selector visible', async () => {
    shell.singleFile = true;
    setElectronHost(true, { platform: 'win32' });
    publishPanes();
    const restoreMetrics = mockHeaderMetrics(CRAMPED);
    try {
      renderHeader();
      const trailing = trailingGroup();
      const trigger = screen.getByTestId('header-overflow-actions-trigger');
      const selector = screen.getByRole('group', { name: 'Panels' });
      expect(trailing.contains(selector)).toBe(true);
      expect(follows(trigger, selector)).toBe(true);
      const panel = await openOverflowPanel();
      expect(panel.contains(screen.getByRole('button', { name: 'Resources' }))).toBe(true);
      expect(panel.querySelector('[data-testid="presence-bar"]')).not.toBeNull();
      expect(panel.contains(selector)).toBe(false);
    } finally {
      restoreMetrics();
    }
  });

  test('exposes a single banner landmark with an accessible name', () => {
    renderHeader();

    const banners = screen.getAllByRole('banner');
    expect(banners).toHaveLength(1);
    expect(screen.getByRole('banner', { name: 'Application' })).toBe(banners[0]);
  });

  test('lays out a leading, centre and trailing group in reading order', () => {
    renderHeader();

    const header = screen.getByRole('banner');
    const groups = Array.from(header.children).map((child) =>
      child.getAttributeNames().find((name) => name.startsWith('data-app-header-')),
    );

    expect(groups).toEqual([
      'data-app-header-leading',
      'data-app-header-center',
      'data-app-header-trailing',
    ]);
  });

  test('takes its height from the app-header height property the shell publishes', () => {
    renderHeader();

    expectVisualClassTokens(screen.getByRole('banner').className, [
      `h-[var(--ok-app-header-height,${APP_HEADER_HEIGHT})]`,
    ]);
  });

  test('paints the shell chrome surface with no rule under it', () => {
    renderHeader();

    const header = screen.getByRole('banner');
    expectVisualClassTokens(header.className, ['bg-desk']);
    expectVisualClassTokensAbsent(header.className, [
      'bg-background',
      'shadow-[inset_0_-1px_0_var(--border)]',
    ]);
  });

  test('reserves the macOS window buttons plus a 10px gap at its leading edge', () => {
    renderHeader();

    expectVisualClassTokens(leadingGroup().className, [
      'ps-[calc(var(--ok-titlebar-reserve-left,0px)+0.625rem)]',
    ]);
  });

  test('is a window-drag region on Electron and opts its controls out of dragging', () => {
    setElectronHost(true);
    renderHeader();

    const header = screen.getByRole('banner');
    expect(header.getAttribute('data-electron-drag')).toBe('');
    expectVisualClassTokens(header.className, [
      '[-webkit-app-region:drag]',
      '[&_button]:[-webkit-app-region:no-drag]',
      '[&_a]:[-webkit-app-region:no-drag]',
    ]);
  });

  test('reserves the Windows caption-button inset at its trailing edge on Electron', () => {
    setElectronHost(true, { platform: 'win32' });
    renderHeader();

    const trailing = screen.getByRole('banner').querySelector('[data-app-header-trailing]');
    expectVisualClassTokens(trailing?.className, ['me-[var(--ok-titlebar-reserve-right,0px)]']);
  });

  test('claims no drag region on a web host', () => {
    renderHeader();

    const header = screen.getByRole('banner');
    expect(header.getAttribute('data-electron-drag')).toBeNull();
    expectVisualClassTokensAbsent(header.className, ['[-webkit-app-region:drag]']);
    expectVisualClassTokensAbsent(header.querySelector('[data-app-header-trailing]')?.className, [
      'me-[var(--ok-titlebar-reserve-right,0px)]',
    ]);
  });

  describe('collapse', () => {
    test('the panel behind "More actions" is a dialog announced by that name', async () => {
      const restoreMetrics = mockHeaderMetrics(CRAMPED);
      try {
        renderHeader();

        const panel = await openOverflowPanel();
        expect(screen.getByRole('dialog', { name: 'More actions' })).toBe(panel);
      } finally {
        restoreMetrics();
      }
    });

    test.each([
      { path: 'straight from a roomy header', widths: [600] },
      { path: 'after the instance badge shrank to its icon', widths: [680, 600] },
    ])(
      'with the badges folded out of the leading group $path, the fold holds though the leading group got narrower',
      async ({ widths }) => {
        setElectronHost(true, { platform: 'win32', instanceLabel: 'wt-header' });
        const observer = captureResizeObserver();
        let headerWidth = 1_280;
        const restoreMetrics = mockHeaderMetrics(() => ({
          ...BADGES_FOLD,
          header: headerWidth,
          trailing: 420,
        }));
        try {
          renderHeader();
          await waitFor(() =>
            expect(leadingGroup().contains(screen.queryByTestId('instance-badge'))).toBe(true),
          );
          observer.flush();
          expect(overflowTrigger()).toBeNull();

          for (const width of widths) {
            headerWidth = width;
            observer.flush();
          }
          expect(overflowTrigger()).not.toBeNull();
          expect(leadingGroup().querySelector(FOLDING_BADGES)).toBeNull();

          for (const pass of [1, 2, 3]) {
            observer.flush();
            expect(
              overflowTrigger(),
              `re-measurement pass ${pass} unfolded the header because the folded badges no longer counted against the room`,
            ).not.toBeNull();
          }
        } finally {
          restoreMetrics();
          observer.restore();
        }
      },
    );

    test('when room returns the five come back out and the trigger goes', () => {
      const observer = captureResizeObserver();
      let restoreMetrics = mockHeaderMetrics(CRAMPED);
      try {
        renderHeader();
        expect(overflowTrigger()).not.toBeNull();

        restoreMetrics();
        restoreMetrics = mockHeaderMetrics(ROOMY);
        observer.flush();

        expect(overflowTrigger()).toBeNull();
        for (const query of TRAILING_ACTION_QUERIES) {
          expect(trailingGroup().contains(query())).toBe(true);
        }
      } finally {
        restoreMetrics();
        observer.restore();
      }
    });

    test('keeps the trailing group inline when it fits', () => {
      const restoreMetrics = mockHeaderMetrics(ROOMY);
      try {
        renderHeader();

        expect(overflowTrigger()).toBeNull();
        expect(trailingGroup().contains(screen.getByRole('button', { name: 'Settings' }))).toBe(
          true,
        );
      } finally {
        restoreMetrics();
      }
    });

    test('never collapses while the header is unmeasured', () => {
      const restoreMetrics = mockHeaderMetrics({ ...CRAMPED, header: 0 });
      try {
        renderHeader();

        expect(overflowTrigger()).toBeNull();
      } finally {
        restoreMetrics();
      }
    });

    test('counts the Windows caption-button inset against the room', () => {
      setElectronHost(true, { platform: 'win32' });
      const realGetComputedStyle = window.getComputedStyle.bind(window);
      const computedStyle = vi
        .spyOn(window, 'getComputedStyle')
        .mockImplementation((element: Element, pseudo?: string | null) => {
          const style = realGetComputedStyle(element, pseudo);
          if (element instanceof HTMLElement && element.hasAttribute('data-app-header-trailing')) {
            return new Proxy(style, {
              get: (target, property) =>
                property === 'marginInlineEnd' ? '138px' : Reflect.get(target, property),
            }) as CSSStyleDeclaration;
          }
          return style;
        });
      const restoreMetrics = mockHeaderMetrics({ header: 760, leading: 220, trailing: 420 });
      try {
        renderHeader();

        expect(
          overflowTrigger(),
          '420px of controls plus a 138px caption-button inset does not fit in 540px',
        ).not.toBeNull();
      } finally {
        restoreMetrics();
        computedStyle.mockRestore();
      }
    });

    test('an Electron host keeps the build label hoverable inside the draggable header', () => {
      setElectronHost(true, { instanceLabel: 'wt-header' });
      renderHeader();
      const header = screen.getByRole('banner');
      const badge = screen.getByTestId('instance-badge');

      expect(header.contains(badge)).toBe(true);
      expectVisualClassTokens(header.className, ['[-webkit-app-region:drag]']);
      expectVisualClassTokens(badge.className, ['[-webkit-app-region:no-drag]']);
    });

    test('when only the instance badge does not fit, it shrinks to its icon and the trailing group stays inline', () => {
      setElectronHost(true, { instanceLabel: 'wt-header' });
      const observer = captureResizeObserver();
      const restoreMetrics = mockHeaderMetrics(BADGE_CRAMPED);
      try {
        renderHeader();
        const badge = screen.getByTestId('instance-badge');

        for (const pass of [1, 2, 3]) {
          observer.flush();
          expectVisualClassTokens(badge.querySelector('[data-instance-badge-label]')?.className, [
            'sr-only',
          ]);
          expect(
            overflowTrigger(),
            `re-measurement pass ${pass} folded the trailing group though the compact badge left room for it`,
          ).toBeNull();
        }
        expect(within(badge).getByText('App instance: wt-header').classList).toContain('sr-only');
      } finally {
        restoreMetrics();
        observer.restore();
      }
    });

    test('the pass that shrinks the instance badge already counts the room it frees', () => {
      setElectronHost(true, { instanceLabel: 'wt-header' });
      const observer = captureResizeObserver();
      const restoreMetrics = mockHeaderMetrics(BADGE_CRAMPED);
      try {
        renderHeader();

        expectVisualClassTokens(
          screen.getByTestId('instance-badge').querySelector('[data-instance-badge-label]')
            ?.className,
          ['sr-only'],
        );
        expect(
          overflowTrigger(),
          'the first paint folded the trailing group at a width where the compact badge leaves room for it',
        ).toBeNull();
      } finally {
        restoreMetrics();
        observer.restore();
      }
    });

    test('the instance badge keeps its name while the header has room for it', () => {
      setElectronHost(true, { instanceLabel: 'wt-header' });
      const observer = captureResizeObserver();
      const restoreMetrics = mockHeaderMetrics({ ...BADGE_CRAMPED, header: 1_280 });
      try {
        renderHeader();
        observer.flush();

        expectVisualClassTokensAbsent(
          screen.getByTestId('instance-badge').querySelector('[data-instance-badge-label]')
            ?.className,
          ['sr-only'],
        );
        expect(overflowTrigger()).toBeNull();
      } finally {
        restoreMetrics();
        observer.restore();
      }
    });

    test('a collapsed group stays collapsed when its own collapsed width is re-measured', () => {
      const observer = captureResizeObserver();
      const restoreMetrics = mockHeaderMetrics(CRAMPED);
      try {
        renderHeader();
        expect(overflowTrigger()).not.toBeNull();

        for (const pass of [1, 2, 3]) {
          observer.flush();
          expect(
            overflowTrigger(),
            `re-measurement pass ${pass} re-expanded the group though the room never changed`,
          ).not.toBeNull();
        }
      } finally {
        restoreMetrics();
        observer.restore();
      }
    });

    test('re-measures the remembered width when the trailing content changes', async () => {
      const observer = captureResizeObserver();
      let restoreMetrics = mockHeaderMetrics(CRAMPED);
      try {
        const view = renderHeader();
        expect(overflowTrigger()).not.toBeNull();

        restoreMetrics();
        restoreMetrics = mockHeaderMetrics({ ...CRAMPED, trailing: 200 });
        shell.activeDocName = '__skill__/project/demo';
        shell.activeTarget = { kind: 'doc' };
        view.rerender(<AppHeader onOpenSearch={onOpenSearch} />);

        await waitFor(() => expect(overflowTrigger()).toBeNull());
        observer.flush();
        expect(overflowTrigger()).toBeNull();
      } finally {
        restoreMetrics();
        observer.restore();
      }
    });

    test('a pane button that goes while folded resets the remembered width, and the header unfolds and stays unfolded', () => {
      const observer = captureResizeObserver();
      publishPanes();
      const restoreMetrics = mockHeaderMetrics({
        header: 600,
        leading: 220,
        trailing: 300,
        collapsedTrailing: 44,
        paneButton: 40,
      });
      try {
        renderHeader();
        expect(
          overflowTrigger(),
          '300px of controls and two 40px pane buttons do not fit in 380px',
        ).not.toBeNull();

        publishPanes({ terminal: false });

        expect(
          overflowTrigger(),
          'the header kept the width it remembered with the Terminal button though the button is gone',
        ).toBeNull();
        for (const pass of [1, 2, 3]) {
          observer.flush();
          expect(
            overflowTrigger(),
            `re-measurement pass ${pass} folded the header again`,
          ).toBeNull();
        }
      } finally {
        restoreMetrics();
        observer.restore();
      }
    });

    test('a pane button that appears re-measures at once, and the header folds and stays folded', () => {
      const observer = captureResizeObserver();
      publishPanes({ terminal: false });
      const restoreMetrics = mockHeaderMetrics({
        header: 600,
        leading: 220,
        trailing: 300,
        collapsedTrailing: 44,
        paneButton: 40,
      });
      try {
        renderHeader();
        expect(overflowTrigger()).toBeNull();

        publishPanes();

        expect(
          overflowTrigger(),
          'the Terminal button appeared and the header kept a verdict measured without it',
        ).not.toBeNull();
        for (const pass of [1, 2, 3]) {
          observer.flush();
          expect(
            overflowTrigger(),
            `re-measurement pass ${pass} unfolded the header though the room never changed`,
          ).not.toBeNull();
        }
      } finally {
        restoreMetrics();
        observer.restore();
      }
    });

    test('a collapsed group leaves the trigger unadorned', () => {
      const restoreMetrics = mockHeaderMetrics(CRAMPED);
      try {
        renderHeader();

        const trigger = overflowTrigger() as HTMLElement;
        expect(trigger.getAttribute('aria-label')).toBe('More actions');
        expect(
          trigger.querySelector('[data-testid="header-overflow-actions-sync-indicator"]'),
        ).toBeNull();
      } finally {
        restoreMetrics();
      }
    });
  });
});
