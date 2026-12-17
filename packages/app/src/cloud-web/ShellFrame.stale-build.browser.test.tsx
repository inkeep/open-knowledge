import { msg } from '@lingui/core/macro';
import { act, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { BannerToaster } from '@/components/header-banner-toast.test-helper';
import {
  installStaleTabReloadPrompt,
  type StaleTabNotice,
  staleTabReloadPrompt,
} from '@/lib/install-stale-tab-reload-prompt';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const RELOAD_NEEDED =
  'OpenKnowledge has been updated, and this tab needs a reload to keep working.';

let uninstall: (() => void) | undefined;

afterEach(() => {
  staleTabReloadPrompt.getSnapshot()?.onDismiss();
  uninstall?.();
  uninstall = undefined;
  cleanupCloudWeb();
  vi.restoreAllMocks();
  localStorage.clear();
});

function installCloudPrompt(): (notice: StaleTabNotice) => void {
  let emit: (notice: StaleTabNotice) => void = () => {};
  uninstall = installStaleTabReloadPrompt({
    bridge: undefined,
    notices: (listener) => {
      emit = listener;
      return () => {};
    },
    waitForSavedWork: () => Promise.resolve('saved'),
    watchForSavedWork: () => () => {},
    documentPathsToOpen: () => [],
    unsavedWorkReport: () => ({ sources: [], documentPaths: [] }),
    reload: () => {},
  });
  return (notice) => emit(notice);
}

test('a page outside any workspace still offers the reload a stale cloud tab needs', async () => {
  const publish = installCloudPrompt();
  renderWithI18n(<BannerToaster />);
  renderCloudWebAt('/~/no-such-page', { workspaces: [], brains: [] });
  await screen.findByRole('heading', { level: 1 });
  expect(screen.queryByRole('button', { name: 'Skip to content' })).toBeNull();

  act(() =>
    publish({
      drifted: true,
      body: msg`OpenKnowledge has been updated, and this tab needs a reload to keep working.`,
    }),
  );

  const banner = await screen.findByTestId('stale-tab-reload-banner');
  expect(banner.textContent).toContain(RELOAD_NEEDED);
  expect(within(banner).getByRole('button', { name: 'Reload' })).toBeTruthy();
});
