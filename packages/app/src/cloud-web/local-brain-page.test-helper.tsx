import { localeDirection } from '@inkeep/openknowledge-core/i18n/direction';
import type { Messages } from '@lingui/core';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup } from '@testing-library/react';
import { createContext, type ReactNode, use } from 'react';
import { expect, onTestFinished } from 'vitest';
import { page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { i18n } from '@/lib/i18n';
import { toast } from '@/lib/toast';
import arabic from '@/locales/ar/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

export const REFLOW_WIDTH = 320;

const ShownContent = createContext<ReactNode>(null);

function BrainRouteContent() {
  return use(ShownContent);
}

export function showOnBrainRoute(content: ReactNode): { show: (next: ReactNode) => void } {
  const root = createRootRoute({ component: Outlet });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain',
        component: BrainRouteContent,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/this-device/brain-1/'] }),
    trailingSlash: 'preserve',
  });
  const frame = (shown: ReactNode) => (
    <ShownContent value={shown}>
      <RouterProvider router={router} />
      <BaseToaster />
    </ShownContent>
  );
  onTestFinished(() => {
    cleanup();
    toast.clearAll();
  });
  const view = renderWithI18n(frame(content));
  return { show: (next) => view.rerender(frame(next)) };
}

export function readIn(locale: 'en' | 'ar'): void {
  const direction = document.documentElement.dir;
  onTestFinished(() => {
    i18n.activate('en');
    document.documentElement.dir = direction;
  });
  if (locale === 'ar') i18n.load('ar', arabic.messages as unknown as Messages);
  i18n.activate(locale);
  document.documentElement.dir = localeDirection(locale);
}

export async function narrowWindow(width: number): Promise<void> {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(width, innerHeight);
  expect(window.innerWidth).toBe(width);
}

export function shownPage(): HTMLElement {
  const shown = document.querySelector<HTMLElement>('[data-slot="shell-page"]');
  if (shown === null) throw new Error('no shell page is shown');
  return shown;
}

export function expectNothingOutsidePage(shownParts: readonly HTMLElement[]): void {
  const shown = shownPage();
  const bounds = shown.getBoundingClientRect();
  expect(shown.scrollWidth).toBeLessThanOrEqual(shown.clientWidth);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth,
  );
  for (const part of shownParts)
    expect(part.getBoundingClientRect().width, part.textContent ?? '').toBeGreaterThan(0);
  for (const element of shown.querySelectorAll<HTMLElement>('*')) {
    const box = element.getBoundingClientRect();
    if (box.width === 0 || getComputedStyle(element).position === 'fixed') continue;
    const named = `<${element.localName} data-slot="${element.dataset.slot ?? ''}"> ${element.textContent ?? ''}`;
    expect(box.left, named).toBeGreaterThanOrEqual(bounds.left);
    expect(box.right, named).toBeLessThanOrEqual(bounds.right);
  }
}
