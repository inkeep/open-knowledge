import { localeDirection } from '@inkeep/openknowledge-core/i18n/direction';
import type { Messages } from '@lingui/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { BackgroundHostBadge } from '@/components/BackgroundHostBadge';
import { TooltipProvider } from '@/components/ui/tooltip';
import { i18n } from '@/lib/i18n';
import arabic from '@/locales/ar/messages.json';
import urdu from '@/locales/ur/messages.json';
import { BackgroundProcessSection } from '@/settings/sections/BackgroundProcessSection';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const logPath = '/synthetic/background-host.log';
const previousDirection = document.documentElement.dir;

afterEach(() => {
  cleanup();
  delete (window as unknown as { okDesktop?: unknown }).okDesktop;
  document.documentElement.dir = previousDirection;
  i18n.activate('en');
});

test.each([
  ['en', 'unverified'],
  ['en', 'shutdown-unconfirmed'],
  ['ar', 'unverified'],
  ['ar', 'shutdown-unconfirmed'],
  ['ur', 'unverified'],
  ['ur', 'shutdown-unconfirmed'],
] as const)(
  'the selectable log path reads left to right without extra bytes in %s for %s',
  async (locale, status) => {
    if (locale !== 'en')
      i18n.load(locale, (locale === 'ar' ? arabic : urdu).messages as unknown as Messages);
    i18n.activate(locale);
    document.documentElement.dir = localeDirection(locale);
    (window as unknown as { okDesktop: unknown }).okDesktop = {
      platform: 'darwin',
      cloud: {
        backgroundHost: {
          iconPlace: async () => 'menu-bar',
          status: async () => status,
          onStatus: () => () => undefined,
          addresses: async () => ({ localMcpUrl: null, cloudMcpUrl: null, logPath }),
        },
      },
    };
    await page.viewport(400, 900);
    renderWithI18n(
      <TooltipProvider>
        <section aria-label="Background host badge">
          <BackgroundHostBadge />
        </section>
        <QueryClientProvider client={new QueryClient()}>
          <BackgroundProcessSection open={() => {}} />
        </QueryClientProvider>
      </TooltipProvider>,
    );
    const section = screen.getByRole('group');
    const note = await within(section).findByRole('paragraph');
    await waitFor(() => expect(note.textContent).toContain(logPath));
    const selection = document.getSelection();
    const select = (element: Element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      selection?.removeAllRanges();
      selection?.addRange(range);
      return selection?.toString();
    };
    expect(select(note)).toBe(note.textContent);
    expect(select(note)).not.toMatch(/[\u2066\u2069]/);
    const path = within(note).getByText(logPath, { exact: true });
    expect(select(path)).toBe(logPath);
    const text = path.firstChild;
    if (!(text instanceof Text)) throw new Error('Expected the translated notice text');
    const start = text.data.indexOf(logPath);
    const rect = (offset: number) => {
      const range = document.createRange();
      range.setStart(text, offset);
      range.setEnd(text, offset + 1);
      return range.getBoundingClientRect();
    };
    const slash = rect(start);
    const next = rect(start + 1);
    expect(slash.top).toBe(next.top);
    expect(slash.left).toBeLessThan(next.left);
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Background host badge' }))
          .getAllByRole('status')
          .find((status) => status.hasAttribute('title'))
          ?.getAttribute('title'),
      ).toContain(`\u2066${logPath}\u2069`),
    );
  },
);
