import type { SlidevPluginStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { SlidevPluginInstallStatus } from '@/components/slidev-plugin';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const SIZE = { downloadMB: 164, installedMB: 531 };

afterEach(() => vi.unstubAllGlobals());

function stubDesktopSlides(statuses: { current: SlidevPluginStatus }) {
  const installPlugin = vi.fn(async () => {
    statuses.current = { state: 'installing' };
    return { status: statuses.current, size: SIZE };
  });
  vi.stubGlobal('okDesktop', {
    slides: {
      pluginStatus: async () => ({ status: statuses.current, size: SIZE }),
      installPlugin,
    },
  });
  return installPlugin;
}

function renderStatus() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  onTestFinished(() => client.clear());
  return renderWithI18n(
    <QueryClientProvider client={client}>
      <SlidevPluginInstallStatus />
    </QueryClientProvider>,
  );
}

const statusText = async (testId: string) =>
  (await screen.findByTestId(testId, undefined, { timeout: 5000 })).textContent;

test('shows the download size until the installed status arrives', async () => {
  const statuses: { current: SlidevPluginStatus } = {
    current: { state: 'installing' },
  };
  stubDesktopSlides(statuses);
  renderStatus();

  expect(await statusText('slidev-plugin-installing')).toBe('Downloading Slidev (about 164 MB)');
  statuses.current = { state: 'ready' };
  expect(await statusText('slidev-plugin-ready')).toBe('Slidev is installed on this device.');
});

test('a failed download says why and retries from a labelled button that keeps focus in the row', async () => {
  const statuses: { current: SlidevPluginStatus } = {
    current: { state: 'failed', reason: 'network' },
  };
  const installPlugin = stubDesktopSlides(statuses);
  renderStatus();

  expect(
    await screen.findByText(
      "The Slidev download didn't finish. Check your internet connection, then retry.",
    ),
  ).toBeTruthy();
  const retry = screen.getByRole('button', { name: 'Retry download' });
  const region = retry.closest('[aria-live]');
  await userEvent.click(retry);

  expect(installPlugin).toHaveBeenCalledOnce();
  expect(await statusText('slidev-plugin-installing')).toBe('Downloading Slidev (about 164 MB)');
  expect(document.activeElement).toBe(region);
});

test('an unsupported computer is told so without a retry that cannot help', async () => {
  stubDesktopSlides({
    current: { state: 'failed', reason: 'unsupported' },
  });
  renderStatus();

  expect(
    await screen.findByText(
      "Slidev isn't available for this device's operating system or processor.",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Retry download' })).toBeNull();
});

test('a status the desktop app cannot report is shown with a way to check again', async () => {
  const pluginStatus = vi
    .fn()
    .mockRejectedValueOnce(new Error('ipc closed'))
    .mockResolvedValue({ status: { state: 'ready' }, size: SIZE });
  vi.stubGlobal('okDesktop', {
    slides: { pluginStatus },
  });
  renderStatus();

  expect(await statusText('slidev-plugin-unreachable')).toBe(
    "Couldn't check whether Slidev is installed.Check again",
  );
  await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
  expect(await statusText('slidev-plugin-ready')).toBe('Slidev is installed on this device.');
});
