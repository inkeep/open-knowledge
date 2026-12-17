import { msg } from '@lingui/core/macro';
import { act, screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import {
  installStaleTabReloadPrompt,
  type SavedWorkResult,
  type StaleTabNotice,
  staleTabReloadBodyMessage,
  staleTabReloadPrompt,
} from '@/lib/install-stale-tab-reload-prompt';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BannerToaster, closeBannerToasts } from './header-banner-toast.test-helper';
import { StaleTabReloadBanner } from './StaleTabReloadBanner';

let uninstall: (() => void) | undefined;

afterEach(async () => {
  staleTabReloadPrompt.getSnapshot()?.onDismiss();
  uninstall?.();
  uninstall = undefined;
  await closeBannerToasts();
});

function installPrompt(waitForSavedWork: () => Promise<SavedWorkResult>) {
  let emit: (notice: StaleTabNotice) => void = () => {};
  uninstall = installStaleTabReloadPrompt({
    bridge: undefined,
    notices: (listener) => {
      emit = listener;
      return () => {};
    },
    waitForSavedWork,
    watchForSavedWork: () => () => {},
    documentPathsToOpen: () => ['notes'],
    unsavedWorkReport: () => ({ sources: [], documentPaths: ['notes'] }),
    reload: () => {},
  });
  return (notice: StaleTabNotice) => emit(notice);
}

test('a withheld reload keeps focus on the banner action and says why in the same banner', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { promise: saving, resolve: finishSaving } = Promise.withResolvers<SavedWorkResult>();
  const waitForSavedWork = vi.fn(() => saving);
  const publish = installPrompt(waitForSavedWork);
  renderWithI18n(
    <>
      <BannerToaster />
      <StaleTabReloadBanner />
    </>,
  );
  publish({
    drifted: true,
    body: staleTabReloadBodyMessage({
      loaded: { runtimeVersion: '1.1.0', protocolVersion: 2 },
      current: { runtimeVersion: '1.2.0', protocolVersion: 2 },
    }),
  });
  const banner = await screen.findByTestId('stale-tab-reload-banner');
  const reload = within(banner).getByRole('button', { name: 'Reload' });
  expect(within(banner).getByRole('button', { name: 'Close toast' })).toBeTruthy();

  await userEvent.click(reload);
  expect(document.activeElement).toBe(reload);
  await vi.waitFor(() => expect(reload.getAttribute('aria-disabled')).toBe('true'));
  await vi.waitFor(() =>
    expect(within(banner).queryByRole('button', { name: 'Close toast' })).toBeNull(),
  );
  act(() => reload.click());
  expect(screen.getByTestId('stale-tab-reload-banner')).toBe(banner);
  expect(waitForSavedWork).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(reload);
  finishSaving('unsaved');

  await vi.waitFor(() =>
    expect(screen.getByTestId('stale-tab-reload-banner').textContent).toContain(
      "Some edits haven't reached the server yet",
    ),
  );
  const action = within(screen.getByTestId('stale-tab-reload-banner')).getByRole('button', {
    name: 'Reload',
  });
  expect(action.getAttribute('aria-disabled')).toBeNull();
  expect(document.activeElement).toBe(action);
  warn.mockRestore();
});

test('a banner that is showing switches language with the app', async () => {
  const publish = installPrompt(() => Promise.resolve('saved'));
  onTestFinished(() => dynamicActivate('en'));
  renderWithI18n(
    <>
      <BannerToaster />
      <StaleTabReloadBanner />
    </>,
  );
  publish({
    drifted: true,
    body: msg`OpenKnowledge has been updated, and this tab needs a reload to keep working.`,
  });
  const banner = await screen.findByTestId('stale-tab-reload-banner');
  expect(within(banner).getByRole('button', { name: 'Reload' })).toBeTruthy();

  await act(() => dynamicActivate('es'));

  await vi.waitFor(() =>
    expect(banner.textContent).toContain(
      'OpenKnowledge se ha actualizado y esta pestaña necesita recargarse para seguir funcionando.',
    ),
  );
  expect(within(banner).getByRole('button', { name: 'Recargar' })).toBeTruthy();
});
