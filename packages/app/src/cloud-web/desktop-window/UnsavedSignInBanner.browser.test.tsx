import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  BannerToaster,
  closeBannerToasts,
  closeToastButton,
  settleBannerToasts,
} from '@/components/header-banner-toast.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { UnsavedSignInBanner } from './UnsavedSignInBanner';

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;
const KEYCHAIN_NOTICE =
  'Your sign-in is not saved yet. Unlock the Keychain and OpenKnowledge will try saving it again. If OpenKnowledge stops before saving it, you may need to sign in at the next launch.';

function openMainWindow(saved: () => boolean) {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { platform: 'darwin' },
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs }));
  endpoint.answerLocal('account.get', async () => {
    return {
      kind: 'signed_in',
      cloudOrigin: CLOUD_SERVER,
      accountId: 'usr_ada',
      email: null,
      saved: saved(),
    };
  });
  const queries = createQueryClient();
  onTestFinished(() => queries.clear());
  const mainWindow = (mode: 'visible' | 'hidden') => (
    <QueryClientProvider client={queries}>
      <BannerToaster />
      <Activity mode={mode}>
        <UnsavedSignInBanner />
      </Activity>
    </QueryClientProvider>
  );
  const { rerender } = renderWithI18n(mainWindow('visible'));
  return {
    endpoint,
    hideAndShowAgain: async () => {
      rerender(mainWindow('hidden'));
      rerender(mainWindow('visible'));
      await settleBannerToasts();
    },
  };
}

afterEach(async () => {
  await closeBannerToasts();
  Reflect.deleteProperty(window, 'okDesktop');
});

test('a sign-in this computer could not save shows the Keychain notice as a warning toast that stays until it is closed', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
  const { hideAndShowAgain } = openMainWindow(() => false);

  const banner = await vi.waitFor(async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    return screen.getByTestId('unsaved-sign-in-banner');
  });
  expect(banner.dataset.type).toBe('warning');
  expect(banner.textContent).toBe(KEYCHAIN_NOTICE);

  vi.advanceTimersByTime(60_000);
  expect(screen.getByTestId('unsaved-sign-in-banner').textContent).toBe(KEYCHAIN_NOTICE);

  vi.useRealTimers();
  await userEvent.click(closeToastButton(banner));

  await waitFor(() => expect(screen.queryByTestId('unsaved-sign-in-banner')).toBeNull());
  await hideAndShowAgain();
  expect(screen.queryByTestId('unsaved-sign-in-banner')).toBeNull();
});

test('a sign-in saved later takes the notice away when this computer says its account changed', async () => {
  let saved = false;
  const { endpoint } = openMainWindow(() => saved);
  await expect.poll(() => screen.queryByText(KEYCHAIN_NOTICE)).not.toBeNull();
  await expect.poll(() => endpoint.connections.map(({ state }) => state)).toEqual(['open']);

  saved = true;
  endpoint.sendEvent('account');

  await expect.poll(() => screen.queryByText(KEYCHAIN_NOTICE)).toBeNull();
});
