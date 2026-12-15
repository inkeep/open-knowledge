import { act, screen, within } from '@testing-library/react';
import { Activity, useRef } from 'react';
import { expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { Input } from '@/components/ui/input';
import { DocumentProvider } from '@/editor/DocumentContext';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ConnectingBanner } from './ConnectingBanner';
import { HeaderBannerArea } from './HeaderBanner';
import { BaseToaster } from './ui/base-toast';
import {
  dragFromBlankTitle,
  dragFromPadding,
  expectWordCopiesInPlace,
} from './ui/toast-mouse.test-helper';
import { expectNoticeSurvivesSwipes } from './ui/toast-swipe.test-helper';

function ConnectionPage({ visible, onEscape }: { visible: boolean; onEscape: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  return (
    <HeaderBannerArea onFocusLost={() => field.current?.focus()}>
      <section
        aria-label="Editor"
        onKeyDown={(event) => {
          if (event.key === 'Escape') onEscape();
        }}
      >
        <Input ref={field} aria-label="Page title" />
        <Activity mode={visible ? 'visible' : 'hidden'}>
          <ConnectingBanner />
        </Activity>
      </section>
    </HeaderBannerArea>
  );
}

test('a page-owned connection failure survives reading, Escape and swipes, and clears on retry', async ({
  onTestFinished,
}) => {
  const api = installSettingsApi();
  onTestFinished(() => api.uninstall());
  const fetchBefore = window.fetch;
  let requests = 0;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (input !== '/api/config') return fetchBefore(input, init);
    requests += 1;
    return Promise.resolve(new Response(null, { status: 503 }));
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const onEscape = vi.fn();
  function View({ visible }: { visible: boolean }) {
    return (
      <>
        <DocumentProvider>
          <ConnectionPage visible={visible} onEscape={onEscape} />
        </DocumentProvider>
        <BaseToaster />
      </>
    );
  }
  const view = renderWithI18n(<View visible />, { reactStrictMode: true });
  onTestFinished(() => view.unmount());
  const field = screen.getByRole('textbox', { name: 'Page title' });
  field.focus();
  await commands.parkPointerOutsideViewport();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  const card = screen.getByRole('dialog', { name: /Couldn't reach collab server.*503/ });
  expect(card.closest('[data-slot="toast-viewport"]')).toBeTruthy();
  const retry = within(card).getByRole('button', { name: 'Try again' });
  expect(within(card).queryByRole('button', { name: 'Close toast' })).toBeNull();
  expect(field).toHaveFocus();
  await act(async () => {
    toast.show({ title: 'Reading time control' });
  });
  expect(screen.getByRole('dialog', { name: 'Reading time control' })).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  await expect
    .element(page.getByRole('dialog', { name: 'Reading time control' }))
    .not.toBeInTheDocument();
  expect(card).toBeVisible();
  vi.useRealTimers();
  retry.focus();
  await userEvent.keyboard('{Escape}');
  expect(onEscape).toHaveBeenCalledOnce();
  expect(retry).toHaveFocus();
  const dismissNeighbor = vi.fn();
  await act(async () => {
    toast.show({
      title: 'Another notice',
      tone: 'warning',
      description: 'OpenKnowledge could not save the page',
      lifetime: { kind: 'until-closed' },
      onDismiss: dismissNeighbor,
    });
  });
  const neighbor = page.getByRole('dialog', { name: 'Another notice' });
  await expect.element(neighbor).toBeVisible();
  const body = neighbor.getByText('OpenKnowledge could not save the page');
  await expectWordCopiesInPlace(
    neighbor.element(),
    neighbor.getByRole('heading').element(),
    'Another',
  );
  await expectWordCopiesInPlace(neighbor.element(), body.element(), 'OpenKnowledge');
  expect(dismissNeighbor).not.toHaveBeenCalled();
  const command = within(card).getByText('openknowledge diagnose bundle');
  await expectWordCopiesInPlace(card, command, 'diagnose');
  const title = within(card).getByRole('heading');
  await dragFromBlankTitle(title);
  expect(card).not.toHaveAttribute('data-ending-style');
  await dragFromPadding(card);
  expect(card).not.toHaveAttribute('data-ending-style');
  await expectNoticeSurvivesSwipes(card);
  expect(dismissNeighbor).not.toHaveBeenCalled();
  await neighbor.getByRole('button', { name: 'Close toast' }).click();
  expect(dismissNeighbor).toHaveBeenCalledOnce();
  await expect.element(neighbor).not.toBeInTheDocument();

  field.focus();
  view.rerender(<View visible={false} />);
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  expect(field).toHaveFocus();
  view.rerender(<View visible />);
  const restored = await screen.findByRole('dialog', { name: /Couldn't reach collab server.*503/ });
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  const before = requests;
  field.blur();
  expect(document.activeElement).toBe(document.body);
  const action = within(restored).getByRole('button', { name: 'Try again' });
  action.focus();
  await userEvent.keyboard('{Enter}');
  await expect
    .element(page.getByRole('dialog', { name: /Couldn't reach collab server/ }))
    .not.toBeInTheDocument();
  expect(requests).toBeGreaterThan(before);
  expect(field).toHaveFocus();
});
