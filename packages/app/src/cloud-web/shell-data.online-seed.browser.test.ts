import { afterEach, expect, test, vi } from 'vitest';
import { installSettingsApi, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { answerPageFetchFromTestRealm, openPage } from '@/test-utils/page-realm.test-helper';

let installed: SettingsApiFake | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

async function loadShellReadingOffline() {
  const page = await openPage('/');
  vi.spyOn(page.window.navigator, 'onLine', 'get').mockReturnValue(false);
  const settings = installSettingsApi();
  installed = settings;
  answerPageFetchFromTestRealm(page);
  const view = await page.load<typeof import('./shell-list-status-page.test-helper')>(
    '/src/cloud-web/shell-list-status-page.test-helper.tsx',
  );
  view.installClientFetchWrapper();
  view.shell.installShellClients();
  view.shell.followCloudConnectionInQueries();
  view.renderShellListStatus();
  return { ...view, settings };
}

test('a page that loaded reading offline drops the Offline marker once the server answers', async () => {
  const { act, onlineManager, screen, shell } = await loadShellReadingOffline();
  expect(screen.getByText('Offline')).toBeTruthy();

  await act(() => shell.readSignedInAccount());

  expect(screen.queryByText('Offline')).toBeNull();
  expect(onlineManager.isOnline()).toBe(true);
});

test('a page that loaded offline and cannot reach the server stays marked offline', async () => {
  const { act, onlineManager, screen, settings, shell } = await loadShellReadingOffline();
  settings.failNext('me.get', { answer: 'none', applied: false });

  await act(() => expect(shell.readSignedInAccount()).rejects.toThrow('Failed to fetch'));

  expect(screen.getByText('Offline')).toBeTruthy();
  expect(onlineManager.isOnline()).toBe(false);
});
