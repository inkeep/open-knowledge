import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import type { ThemePreference } from '@/lib/use-apply-config-theme';
import {
  useMainOwnedThemeReport,
  useThemeBridge,
  useWindowOnlyThemeReport,
} from './use-theme-bridge';

const ASYNC_EFFECT_TIMEOUT_MS = 1000;

function makeStubBridge() {
  const signalThemeAppliedCalls: Parameters<OkDesktopBridge['signalThemeApplied']>[0][] = [];
  const setThemeSourceCalls: string[] = [];
  return {
    signalThemeApplied: (payload: Parameters<OkDesktopBridge['signalThemeApplied']>[0]) => {
      signalThemeAppliedCalls.push(payload);
    },
    setThemeSource: (source: string) => {
      setThemeSourceCalls.push(source);
      return Promise.resolve({ ok: true });
    },
    setThemeSourceCalls,
    signalThemeAppliedCalls,
  };
}

function HookProbe({
  bridge,
  themeValue,
  colorThemeKey,
}: {
  bridge: OkDesktopBridge | undefined;
  themeValue: ThemePreference | undefined;
  colorThemeKey?: string;
}) {
  useThemeBridge(bridge, themeValue, colorThemeKey);
  return null;
}

function MainOwnedProbe({ bridge }: { bridge: OkDesktopBridge | undefined }) {
  useMainOwnedThemeReport(bridge);
  return null;
}

function WindowOnlyProbe({ bridge }: { bridge: OkDesktopBridge | undefined }) {
  useWindowOnlyThemeReport(bridge);
  return null;
}

function installControllableMatchMedia(initialMatches: boolean) {
  const originalWindowMatchMedia = window.matchMedia;
  const originalGlobalMatchMedia = globalThis.matchMedia;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const queries: string[] = [];
  let matches = initialMatches;
  const mql = {
    get matches() {
      return matches;
    },
    media: '',
    onchange: null,
    addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
      if (type !== 'change') return;
      listeners.add(listener as (event: MediaQueryListEvent) => void);
    },
    removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
      if (type !== 'change') return;
      listeners.delete(listener as (event: MediaQueryListEvent) => void);
    },
    addListener: (listener: (event: MediaQueryListEvent) => void) => {
      listeners.add(listener);
    },
    removeListener: (listener: (event: MediaQueryListEvent) => void) => {
      listeners.delete(listener);
    },
    dispatchEvent: () => false,
  } as unknown as MediaQueryList;
  const matchMedia = (query: string) => {
    queries.push(query);
    (mql as { media: string }).media = query;
    return mql;
  };

  window.matchMedia = matchMedia;
  globalThis.matchMedia = matchMedia;

  return {
    queries,
    get listenerCount() {
      return listeners.size;
    },
    dispatchChange(nextMatches: boolean) {
      matches = nextMatches;
      const event = { matches: nextMatches, media: mql.media } as MediaQueryListEvent;
      for (const listener of listeners) listener(event);
    },
    restore() {
      window.matchMedia = originalWindowMatchMedia;
      globalThis.matchMedia = originalGlobalMatchMedia;
    },
  };
}

describe('desktop theme reports', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    for (const token of ['--sidebar', '--desk', '--sidebar-foreground'])
      document.documentElement.style.removeProperty(token);
  });

  test('waits for a bridge and an applied theme without sending a theme preference', () => {
    const stub = makeStubBridge();
    const bridge = stub as unknown as OkDesktopBridge;
    const view = render(<HookProbe bridge={undefined} themeValue="dark" />);
    expect(stub.signalThemeAppliedCalls).toEqual([]);
    view.rerender(<HookProbe bridge={bridge} themeValue={undefined} />);
    expect(stub.signalThemeAppliedCalls).toEqual([]);
    view.rerender(<HookProbe bridge={bridge} themeValue="dark" />);
    expect(stub.signalThemeAppliedCalls).toHaveLength(1);
    view.rerender(<HookProbe bridge={bridge} themeValue="light" />);
    expect(stub.signalThemeAppliedCalls).toHaveLength(2);
    expect(stub.setThemeSourceCalls).toEqual([]);
  });

  test('a window-only report signals readiness without reporting shared chrome colours', () => {
    const stub = makeStubBridge();
    render(<WindowOnlyProbe bridge={stub as unknown as OkDesktopBridge} />);
    expect(stub.signalThemeAppliedCalls).toEqual([{ reducedTransparency: false }]);
    expect(stub.setThemeSourceCalls).toEqual([]);
  });

  test('reports the desk, not the file list surface, as the hex window chrome colour', () => {
    document.documentElement.style.setProperty('--sidebar', 'rgb(250, 250, 250)');
    document.documentElement.style.setProperty('--desk', 'rgb(245, 245, 245)');
    document.documentElement.style.setProperty('--sidebar-foreground', 'rgb(10, 10, 10)');
    const stub = makeStubBridge();
    render(<MainOwnedProbe bridge={stub as unknown as OkDesktopBridge} />);
    expect(stub.signalThemeAppliedCalls[0]?.chrome).toEqual({ bg: '#f5f5f5', symbol: '#0a0a0a' });
  });

  test('a window whose theme source main owns reports the applied theme and never pushes a source', async () => {
    const stubBridge = makeStubBridge();
    const { rerender } = render(
      <MainOwnedProbe bridge={stubBridge as unknown as OkDesktopBridge} />,
    );

    await waitFor(
      () => {
        expect(stubBridge.signalThemeAppliedCalls.length).toBe(1);
      },
      { timeout: ASYNC_EFFECT_TIMEOUT_MS },
    );
    rerender(<MainOwnedProbe bridge={stubBridge as unknown as OkDesktopBridge} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(stubBridge.setThemeSourceCalls).toEqual([]);
    expect(stubBridge.signalThemeAppliedCalls).toMatchObject([{ reducedTransparency: false }]);
  });

  test('a same-mode palette switch re-reports chrome even though themeValue is unchanged', async () => {
    const stubBridge = makeStubBridge();
    const { rerender } = render(
      <HookProbe
        bridge={stubBridge as unknown as OkDesktopBridge}
        themeValue="dark"
        colorThemeKey="dracula:"
      />,
    );

    await waitFor(
      () => {
        expect(stubBridge.signalThemeAppliedCalls.length).toBe(1);
      },
      { timeout: ASYNC_EFFECT_TIMEOUT_MS },
    );

    rerender(
      <HookProbe
        bridge={stubBridge as unknown as OkDesktopBridge}
        themeValue="dark"
        colorThemeKey="monokai:"
      />,
    );

    await waitFor(
      () => {
        expect(stubBridge.signalThemeAppliedCalls.length).toBe(2);
      },
      { timeout: ASYNC_EFFECT_TIMEOUT_MS },
    );
    expect(stubBridge.setThemeSourceCalls).toEqual([]);
  });

  test('a readiness re-entry with an unchanged preference re-reports chrome without re-pushing the source', async () => {
    const stubBridge = makeStubBridge();
    const typedBridge = stubBridge as unknown as OkDesktopBridge;
    const { rerender } = render(<HookProbe bridge={undefined} themeValue={undefined} />);

    rerender(<HookProbe bridge={typedBridge} themeValue="system" />);
    await waitFor(
      () => {
        expect(stubBridge.signalThemeAppliedCalls.length).toBe(1);
      },
      { timeout: ASYNC_EFFECT_TIMEOUT_MS },
    );
    expect(stubBridge.setThemeSourceCalls).toEqual([]);

    rerender(<HookProbe bridge={undefined} themeValue={undefined} />);
    rerender(<HookProbe bridge={typedBridge} themeValue="system" />);

    await waitFor(
      () => {
        expect(stubBridge.signalThemeAppliedCalls.length).toBe(2);
      },
      { timeout: ASYNC_EFFECT_TIMEOUT_MS },
    );
    expect(stubBridge.setThemeSourceCalls).toEqual([]);
  });

  test('waits for the final transition sample without rerendering its owner', async () => {
    let active = true;
    let renders = 0;
    const getAnimations = document.documentElement.getAnimations;
    document.documentElement.getAnimations = () =>
      active ? ([{ transitionProperty: '--background' }] as unknown as Animation[]) : [];
    const stubBridge = makeStubBridge();
    function Owner() {
      renders += 1;
      useThemeBridge(stubBridge as unknown as OkDesktopBridge, 'dark');
      return null;
    }
    const view = render(<Owner />);
    try {
      await act(async () => {
        await Promise.resolve();
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      expect(stubBridge.signalThemeAppliedCalls).toHaveLength(0);
      const rendersBeforeSettlement = renders;
      active = false;
      await waitFor(() => expect(stubBridge.signalThemeAppliedCalls).toHaveLength(1));
      expect(renders).toBe(rendersBeforeSettlement);
      await act(async () => {
        document.head.appendChild(document.createElement('style')).remove();
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      expect(stubBridge.signalThemeAppliedCalls).toHaveLength(1);
    } finally {
      view.unmount();
      document.documentElement.getAnimations = getAnimations;
    }
  });

  test('reduced-transparency changes signal main and the listener is removed on unmount', async () => {
    const media = installControllableMatchMedia(false);
    try {
      const stubBridge = makeStubBridge();
      const { unmount } = render(
        <HookProbe bridge={stubBridge as unknown as OkDesktopBridge} themeValue="system" />,
      );

      await waitFor(
        () => {
          expect(stubBridge.signalThemeAppliedCalls.length).toBe(1);
        },
        { timeout: ASYNC_EFFECT_TIMEOUT_MS },
      );
      expect(media.queries).toContain('(prefers-reduced-transparency: reduce)');
      expect(media.listenerCount).toBe(1);

      media.dispatchChange(true);
      expect(stubBridge.signalThemeAppliedCalls.at(-1)).toMatchObject({
        reducedTransparency: true,
      });

      unmount();
      expect(media.listenerCount).toBe(0);
      media.dispatchChange(false);
      expect(stubBridge.signalThemeAppliedCalls).toHaveLength(2);
    } finally {
      media.restore();
    }
  });

  test('coalesces reduced-transparency changes until the theme fade settles', async () => {
    const media = installControllableMatchMedia(false);
    let active = false;
    const getAnimations = document.documentElement.getAnimations;
    document.documentElement.getAnimations = () =>
      active ? ([{ transitionProperty: '--background' }] as unknown as Animation[]) : [];
    const stubBridge = makeStubBridge();
    const view = render(
      <HookProbe bridge={stubBridge as unknown as OkDesktopBridge} themeValue="dark" />,
    );
    try {
      await waitFor(() => expect(stubBridge.signalThemeAppliedCalls).toHaveLength(1));
      await act(async () => {
        active = true;
        const event = new Event('transitionrun');
        Object.defineProperty(event, 'propertyName', { value: '--background' });
        document.documentElement.dispatchEvent(event);
        media.dispatchChange(true);
        media.dispatchChange(false);
        media.dispatchChange(true);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      expect(stubBridge.signalThemeAppliedCalls).toHaveLength(1);
      active = false;
      await waitFor(() => expect(stubBridge.signalThemeAppliedCalls).toHaveLength(2));
      expect(stubBridge.signalThemeAppliedCalls.at(-1)).toMatchObject({
        reducedTransparency: true,
      });
      media.dispatchChange(true);
      expect(stubBridge.signalThemeAppliedCalls).toHaveLength(2);
    } finally {
      view.unmount();
      document.documentElement.getAnimations = getAnimations;
      media.restore();
    }
  });
});
