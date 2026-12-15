import { getParseHealth, resetParseHealth } from '@inkeep/openknowledge-core';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { AppHeader } from '@/components/AppHeader';
import { TooltipProvider } from '@/components/ui/tooltip';
import { switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { setFolderSync } from '@/lib/folder-sync-store';
import { i18n } from '@/lib/i18n';
import {
  __resetPaneVisibilityStoreForTests,
  type PaneVisibility,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { BrainSettingsOpenerContext } from '@/settings/open-brain-settings';
import { expectVisualClassTokensAbsent } from '@/test-utils/visual-contract';

const SEARCH_NAME = /^Search(\s|$)/;

const searchRender = vi.hoisted(() => ({ throws: false }));
const singleFileMode = vi.hoisted(() => ({ on: false }));
const shell = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let activeDocName = 'docs/notes';
  return {
    activeDocName: () => activeDocName,
    open(docName: string) {
      activeDocName = docName;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
});

vi.mock('@/lib/single-file-mode', () => ({
  useSingleFileMode: () => singleFileMode.on,
}));

vi.mock('@/editor/DocumentContext', async () => {
  const { useSyncExternalStore } = await vi.importActual<typeof import('react')>('react');
  return {
    useDocumentContext: () => ({
      activeDocName: useSyncExternalStore(shell.subscribe, shell.activeDocName),
      activeTarget: { kind: 'doc' },
      activeProvider: null,
    }),
  };
});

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

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

interface DesktopHostOptions {
  platform?: string;
  instanceLabel?: string;
  menu?: { dispatch: (request: { kind: string }) => Promise<unknown> };
}

function showDesktopLocalBrain({ platform, instanceLabel, menu }: DesktopHostOptions = {}) {
  const brainId = parseDeviceBrainId(BRAIN_ID);
  if (brainId === undefined) throw new Error('the brain id parses');
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:52011',
    name: 'Field Notes',
    folder: '/projects/field-notes',
  });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      platform,
      windowKind: 'main',
      instanceLabel,
      menu,
      config: { capabilities: { localFs: true } },
      state: { query: () => Promise.resolve({}) },
      project: { listRecent: () => Promise.resolve([]) },
      cloud: { convertStatus: () => Promise.resolve(null) },
    },
  });
}

function HeaderProviders({ children }: { children: ReactNode }) {
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>{children}</TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
}

const onOpenSearch = vi.fn(() => {});

function renderHeader() {
  return render(<AppHeader onOpenSearch={onOpenSearch} />, { wrapper: HeaderProviders });
}

function centreGroup(): HTMLElement {
  return screen.getByRole('banner').querySelector('[data-app-header-center]') as HTMLElement;
}

function leadingGroup(): HTMLElement {
  return screen.getByRole('banner').querySelector('[data-app-header-leading]') as HTMLElement;
}

function trailingGroup(): HTMLElement {
  return screen.getByRole('banner').querySelector('[data-app-header-trailing]') as HTMLElement;
}

function follows(earlier: Element, later: Element): boolean {
  return (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

interface HeaderMetrics {
  header: number;
  leading: number;
  compactBadgeLeading?: number;
  badgeLabel?: number;
  badges?: { instance?: number };
  trailing: number;
  collapsedTrailing?: number;
}

function mockHeaderMetrics(metrics: HeaderMetrics) {
  const scrollWidth = vi
    .spyOn(Element.prototype, 'scrollWidth', 'get')
    .mockImplementation(function (this: Element) {
      return this.hasAttribute('data-instance-badge-label') ? (metrics.badgeLabel ?? 0) : 0;
    });
  const offsetWidth = vi
    .spyOn(HTMLElement.prototype, 'offsetWidth', 'get')
    .mockImplementation(function (this: HTMLElement) {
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
        return collapsed && metrics.collapsedTrailing !== undefined
          ? metrics.collapsedTrailing
          : metrics.trailing;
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
    flush() {
      for (const { callback } of observers) {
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
  () => screen.queryByRole('button', { name: 'Move to cloud' }),
] as const;

const FOLDING_BADGES = '[data-testid="instance-badge"]';

const PANE_HIDDEN: PaneVisibility = { open: false, onScreen: false };

function publishPanes() {
  act(() => {
    paneVisibilityStore.publish({
      editor: null,
      agents: PANE_HIDDEN,
      terminal: PANE_HIDDEN,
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

afterEach(() => {
  queryClient.clear();
  cleanup();
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: undefined });
  switchBrainScope({ brainPath: null });
  onOpenSearch.mockClear();
  searchRender.throws = false;
  singleFileMode.on = false;
  shell.open('docs/notes');
  __resetPaneVisibilityStoreForTests();
  vi.restoreAllMocks();
});

describe('AppHeader', () => {
  describe('leading group', () => {
    test('puts back then forward in the leading group and search in the centre, on desktop', async () => {
      showDesktopLocalBrain();
      renderHeader();

      const leading = leadingGroup();
      const back = screen.getByRole('button', { name: 'Back' });
      const forward = screen.getByRole('button', { name: 'Forward' });
      const search = await screen.findByRole('button', { name: SEARCH_NAME });

      expect(leading.contains(back)).toBe(true);
      expect(leading.contains(forward)).toBe(true);
      expect(follows(back, forward)).toBe(true);
      expect(leading.contains(search)).toBe(false);
      expect(centreGroup().contains(search)).toBe(true);
    });

    test.each([
      { instanceLabel: undefined, expected: [] },
      { instanceLabel: 'wt-header', expected: ['instance-badge'] },
    ] as const)(
      'instance label $instanceLabel shows $expected at the end of the leading group',
      async ({ instanceLabel, expected }) => {
        showDesktopLocalBrain({ instanceLabel });
        renderHeader();

        const forward = screen.getByRole('button', { name: 'Forward' });
        await waitFor(() => {
          const badges = Array.from(leadingGroup().querySelectorAll('[data-testid$="-badge"]'));
          expect(badges.map((badge) => badge.getAttribute('data-testid'))).toEqual(expected);
        });
        const badgeGroup = leadingGroup().lastElementChild;
        expect(badgeGroup?.contains(forward), 'the badge group must follow navigation').toBe(false);
        expect(badgeGroup !== null && follows(forward, badgeGroup)).toBe(true);
        expect(
          Array.from(badgeGroup?.children ?? []).map((badge) => badge.getAttribute('data-testid')),
        ).toEqual(expected);
      },
    );

    test('on Windows the app menu leads the header, before search and the badges, and opens from it', async () => {
      const dispatch = vi.fn((request: { kind: string }) =>
        Promise.resolve(request.kind === 'query' ? null : undefined),
      );
      showDesktopLocalBrain({
        platform: 'win32',
        instanceLabel: 'wt-header',
        menu: { dispatch },
      });
      mockHeaderMetrics(ROOMY);
      renderHeader();

      const menubar = await screen.findByTestId('app-menubar');
      expect(leadingGroup().firstElementChild).toBe(menubar);
      expect(follows(menubar, await screen.findByRole('button', { name: SEARCH_NAME }))).toBe(true);
      expect(follows(menubar, screen.getByTestId('instance-badge'))).toBe(true);

      await userEvent.click(screen.getByRole('menuitem', { name: 'File' }));
      expect(await screen.findByRole('menuitem', { name: /^New file/ })).toBeTruthy();
      expect(dispatch).toHaveBeenCalledWith({ kind: 'query' });
    });

    test('macOS leaves the app menu to the native menu bar', async () => {
      showDesktopLocalBrain({
        platform: 'darwin',
        menu: { dispatch: () => Promise.resolve(null) },
      });
      renderHeader();

      await screen.findByRole('button', { name: SEARCH_NAME });
      expect(screen.queryByTestId('app-menubar')).toBeNull();
    });

    test('a search button render failure is counted and leaves the rest of the header standing', () => {
      resetParseHealth();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      searchRender.throws = true;
      showDesktopLocalBrain();
      renderHeader();

      expect(screen.queryByRole('button', { name: SEARCH_NAME })).toBeNull();
      expect(screen.getByRole('button', { name: 'Back' })).toBeTruthy();
      expect(screen.getByRole('banner', { name: 'Application' })).toBeTruthy();
      expect(getParseHealth().jsxRenderFailure.headerSearchPill).toBe(1);
    });

    test('the search button comes back once the open document changes', () => {
      resetParseHealth();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      searchRender.throws = true;
      showDesktopLocalBrain();
      renderHeader();
      expect(screen.queryByRole('button', { name: SEARCH_NAME })).toBeNull();

      searchRender.throws = false;
      act(() => shell.open('docs/other'));

      expect(
        screen.queryByRole('button', { name: SEARCH_NAME }),
        'one render failure removed the search button for the life of the window',
      ).not.toBeNull();
    });
  });

  describe('collapse', () => {
    test('when the trailing group does not fit, its five controls go behind "More actions" and the leading group keeps everything but the instance badge', async () => {
      showDesktopLocalBrain({
        platform: 'win32',
        instanceLabel: 'wt-header',
        menu: { dispatch: () => Promise.resolve(null) },
      });
      mockHeaderMetrics(CRAMPED);
      renderHeader();

      const trigger = overflowTrigger();
      expect(trigger).not.toBeNull();
      expect(trailingGroup().contains(trigger)).toBe(true);
      for (const query of TRAILING_ACTION_QUERIES) expect(query()).toBeNull();
      const staying = [
        await screen.findByTestId('app-menubar'),
        ...['Back', 'Forward'].map((name) => screen.getByRole('button', { name })),
      ];
      for (const control of staying) expect(leadingGroup().contains(control)).toBe(true);
      const search = screen.getByRole('button', { name: SEARCH_NAME });
      expect(centreGroup().contains(search)).toBe(true);

      const panel = await openOverflowPanel();
      for (const query of TRAILING_ACTION_QUERIES) {
        expect(panel.contains(query())).toBe(true);
      }
      expect(panel.contains(screen.getByTestId('instance-badge'))).toBe(true);
      for (const control of staying) {
        expect(panel.contains(control)).toBe(false);
        expect(leadingGroup().contains(control)).toBe(true);
      }
      expect(panel.contains(search)).toBe(false);
    });

    test('a paused folder keeps its indicator in the header, outside "More actions", when the trailing group collapses', async () => {
      showDesktopLocalBrain({ platform: 'darwin' });
      setFolderSync({
        kind: 'paused',
        repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
        pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
        action: 'switch',
      });
      try {
        mockHeaderMetrics(CRAMPED);
        render(
          <BrainSettingsOpenerContext value={() => {}}>
            <AppHeader onOpenSearch={onOpenSearch} />
          </BrainSettingsOpenerContext>,
          { wrapper: HeaderProviders },
        );

        expect(overflowTrigger()).not.toBeNull();
        expect(screen.queryByTestId('presence-bar')).toBeNull();
        const indicator = await screen.findByRole('button', { name: 'Folder sync paused' });
        expect(indicator).toBeVisible();
        expect(trailingGroup().contains(indicator)).toBe(true);
      } finally {
        setFolderSync(undefined);
      }
    });

    test.each(['win32', 'linux'] as const)(
      'on %s a folded header moves the instance badge into "More actions", and it returns to the leading group when room returns',
      async (platform) => {
        showDesktopLocalBrain({ platform, instanceLabel: 'wt-header' });
        const observer = captureResizeObserver();
        try {
          let restoreMetrics = mockHeaderMetrics(BADGES_FOLD);
          renderHeader();

          expect(overflowTrigger()).not.toBeNull();
          expect(leadingGroup().querySelector(FOLDING_BADGES)).toBeNull();
          const panel = await openOverflowPanel();
          const folded = screen.getByTestId('instance-badge');
          expect(panel.contains(folded)).toBe(true);
          expectVisualClassTokensAbsent(
            folded.querySelector('[data-instance-badge-label]')?.className,
            ['sr-only'],
          );

          restoreMetrics();
          restoreMetrics = mockHeaderMetrics({ ...BADGES_FOLD, header: 1_280 });
          observer.flush();

          expect(overflowTrigger()).toBeNull();
          const instance = screen.getByTestId('instance-badge');
          expect(leadingGroup().contains(instance)).toBe(true);
          expect(follows(screen.getByRole('button', { name: 'Forward' }), instance)).toBe(true);
        } finally {
          observer.restore();
        }
      },
    );

    test('on macOS a folded header keeps the instance badge in the leading group', async () => {
      showDesktopLocalBrain({ platform: 'darwin', instanceLabel: 'wt-header' });
      mockHeaderMetrics(CRAMPED);
      renderHeader();

      expect(overflowTrigger()).not.toBeNull();
      expect(leadingGroup().contains(screen.getByTestId('instance-badge'))).toBe(true);
      const panel = await openOverflowPanel();
      expect(panel.querySelector(FOLDING_BADGES)).toBeNull();
    });

    test('on macOS a folded single-file header moves the instance badge into its overflow', async () => {
      singleFileMode.on = true;
      showDesktopLocalBrain({ platform: 'darwin', instanceLabel: 'wt-header' });
      publishPanes();
      mockHeaderMetrics(CRAMPED);
      renderHeader();

      expect(overflowTrigger()).not.toBeNull();
      const panel = await openOverflowPanel();
      expect(panel.contains(screen.getByTestId('instance-badge'))).toBe(true);
      expect(leadingGroup().querySelector(FOLDING_BADGES)).toBeNull();
    });
  });
});
