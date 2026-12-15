import { act, cleanup, fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { ShellPage } from '@/cloud-web/ShellPage';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  SHELL_SIDEBAR_TRANSITION_MS,
  ShellSidebar,
  ShellSidebarInset,
  ShellSidebarProvider,
  ShellSidebarTrigger,
} from './shell-sidebar';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

test('a standalone page card has a gutter at both window edges', () => {
  renderWithI18n(<ShellPage />);
  const card = page.getByRole('main').element().getBoundingClientRect();
  expect([card.left, innerWidth - card.right]).toEqual([8, 8]);
});

test.each([true, false])(
  'the page card casts its shadow onto the dock with open=%s',
  async (open) => {
    renderWithI18n(
      <ShellSidebarProvider defaultOpen={open}>
        <ShellSidebar aria-label="Workspace" />
        <ShellSidebarInset>
          <ShellPage />
        </ShellSidebarInset>
      </ShellSidebarProvider>,
    );
    const dock = page.getByRole('navigation', { name: 'Workspace' });
    const card = page.getByRole('main').element();
    const captureDock = () => page.screenshot({ element: dock.element(), save: false });
    const withShadow = await captureDock();
    card.style.boxShadow = 'none';
    const withoutShadow = await captureDock();
    expect(withShadow === withoutShadow, 'the panel shadow is visible on the dock').toBe(false);
  },
);

test('a window-wide layer in the page covers the folded sidebar, and a peeking sidebar covers it until it has folded', async () => {
  renderWithI18n(
    <ShellSidebarProvider defaultOpen={false}>
      <ShellSidebar aria-label="Workspace">
        <a href="#brains">Brains</a>
      </ShellSidebar>
      <ShellSidebarInset className="flex-1">
        <div data-testid="window-layer" className="fixed inset-0 z-50" />
      </ShellSidebarInset>
    </ShellSidebarProvider>,
  );
  const sidebar = page.getByRole('navigation', { name: 'Workspace', exact: true });
  const layer = page.getByTestId('window-layer').element();
  const topAt = (x: number) => document.elementFromPoint(x, innerHeight / 2);
  await expect.element(sidebar).toHaveAttribute('data-state', 'collapsed');
  expect(topAt(24)).toBe(layer);

  await userEvent.keyboard('{Tab}');
  await expect.element(sidebar).toHaveAttribute('data-peek');
  expect(sidebar.element().contains(topAt(24))).toBe(true);

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  act(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(sidebar.element()).not.toHaveAttribute('data-peek');
  expect(sidebar.element().contains(topAt(24)), 'the sidebar while it folds').toBe(true);
  act(() => {
    vi.advanceTimersByTime(SHELL_SIDEBAR_TRANSITION_MS);
  });
  expect(topAt(24)).toBe(layer);
});

async function renderFullyPeekedDock() {
  renderWithI18n(
    <ShellSidebarProvider defaultOpen={false}>
      <ShellSidebar aria-label="Workspace">
        <a href="#brains">Brains</a>
      </ShellSidebar>
      <ShellSidebarInset data-testid="inset">
        <ShellSidebarTrigger />
        <div data-testid="window-layer" className="fixed inset-0 z-50" />
      </ShellSidebarInset>
    </ShellSidebarProvider>,
  );
  const sidebar = page.getByRole('navigation', { name: 'Workspace' });
  const dock = sidebar.element();
  const toggle = page.getByRole('button', { name: 'Workspace sidebar' }).element();
  const inset = page.getByTestId('inset').element();
  const layer = page.getByTestId('window-layer').element();
  await userEvent.keyboard('{Tab}');
  await expect.element(sidebar).toHaveAttribute('data-peek');
  await expect.poll(() => dock.getBoundingClientRect().width).toBe(240);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return { sidebar, dock, inset, layer, toggle: () => fireEvent.click(toggle) };
}

function widthTransitions(root: Document | Element) {
  return root
    .getAnimations()
    .filter(
      (animation) => animation instanceof CSSTransition && animation.transitionProperty === 'width',
    );
}

function advanceMotion(cssTime: number, timerDelta: number) {
  for (const transition of widthTransitions(document)) {
    transition.pause();
    transition.currentTime = cssTime;
  }
  act(() => {
    vi.advanceTimersByTime(timerDelta);
  });
}

const hitTest = (x: number) => document.elementFromPoint(x, innerHeight / 2);

test('an interrupted pin keeps the overlapping dock above the page throughout its new fold', async () => {
  const { dock, inset, layer, toggle } = await renderFullyPeekedDock();
  const half = SHELL_SIDEBAR_TRANSITION_MS / 2;
  expect(inset.getBoundingClientRect().left).toBe(48);

  toggle();
  advanceMotion(half, half);
  const pinnedEdge = inset.getBoundingClientRect().left;
  expect(pinnedEdge).toBeGreaterThan(48);
  expect(pinnedEdge).toBeLessThan(dock.getBoundingClientRect().right);

  toggle();
  const [fold] = widthTransitions(dock);
  const foldDuration = Number(fold?.effect?.getComputedTiming().activeDuration);
  expect(foldDuration).toBeGreaterThan(0);
  const duringFold = foldDuration * 0.75;
  advanceMotion(duringFold, duringFold);
  const pageEdge = inset.getBoundingClientRect().left;
  const dockEdge = dock.getBoundingClientRect().right;
  expect(pageEdge).toBeLessThan(pinnedEdge);
  expect(dockEdge).toBeLessThan(240);
  expect(dockEdge).toBeGreaterThan(pageEdge);
  const overlapX = (pageEdge + dockEdge) / 2;
  expect(dock.contains(hitTest(overlapX))).toBe(true);

  advanceMotion(foldDuration, foldDuration - duringFold);
  expect(dock.getBoundingClientRect().right).toBe(48);
  expect(hitTest(overlapX)).toBe(layer);
  expect(hitTest(24)).toBe(layer);
});

test('reduced motion restores the resting layers immediately when a peek is pinned and folded', async () => {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  const { dock, inset, layer, toggle } = await renderFullyPeekedDock();
  expect(dock.contains(hitTest(120))).toBe(true);
  toggle();
  expect(inset.getBoundingClientRect().left).toBe(240);
  expect(hitTest(120)).toBe(layer);
  toggle();
  expect(dock.getBoundingClientRect().right).toBe(48);
  expect(hitTest(24)).toBe(layer);
});

test('replacing a peeking dock with a drawer clears its raised layer before the dock remounts', async () => {
  const { sidebar, dock, layer } = await renderFullyPeekedDock();
  expect(dock.contains(hitTest(120))).toBe(true);
  await page.viewport(390, 800);
  await expect.element(sidebar).not.toBeInTheDocument();
  await page.viewport(1280, 800);
  await expect.element(sidebar).toHaveAttribute('data-state', 'collapsed');
  expect(hitTest(24)).toBe(layer);
});
