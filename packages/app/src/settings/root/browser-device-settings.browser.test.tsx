import { storageName } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { createQueryClient, queryClient } from '@/lib/data/query-client';
import { installLocalDiagnosticRecorder } from '@/lib/local-diagnostics/install-recorder';
import {
  flushLocalDiagnostics,
  LOCAL_DIAGNOSTIC_BOUNDS,
  LOCAL_DIAGNOSTIC_RECORDING_BASE,
  localDiagnosticRecording,
  recordLocalDiagnostic,
} from '@/lib/local-diagnostics/recorder';
import { appendToRecording, sizedEntry } from '@/lib/local-diagnostics/recording-store';
import {
  leaveSignedInCloudPage,
  SIGNED_IN_ACCOUNT,
  showSignedInCloudPage,
} from '@/lib/local-diagnostics/signed-in-cloud-page.test-helper';
import { accountStorageScope } from '@/lib/storage-scope';
import { SettingSwitchRow } from '@/settings/kit/setting-rows';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { createBrowserDeviceSettings } from './browser-device-settings';
import { peerSaves, refuseProfileReads } from './browser-device-settings.test-helper';
import { BrowserDeviceSettingsHost } from './DeviceSettingsHost';
import { DEVICE_SETTINGS_KEY } from './device-settings';
import { SettingsRoot } from './settings-root';
import { useSetting } from './use-setting';

const name = 'diagnostics.record';

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
  localStorage.clear();
});

function mountProfile(
  profile: ReturnType<typeof createBrowserDeviceSettings>,
  client: ReturnType<typeof createQueryClient>,
) {
  const handle = renderHook(() => useSetting(name), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <SettingsRoot place={profile.place}>{children}</SettingsRoot>
      </QueryClientProvider>
    ),
  });
  onTestFinished(() => {
    handle.unmount();
    client.clear();
  });
  return {
    handle,
    refresh: () => act(() => client.refetchQueries({ queryKey: DEVICE_SETTINGS_KEY })),
  };
}

test('a refused first read leaves the setting unanswered and records new events without deleting earlier ones', async () => {
  showSignedInCloudPage();
  const earlier = createBrowserDeviceSettings(createQueryClient());
  const stop = installLocalDiagnosticRecorder(earlier.follow);
  recordLocalDiagnostic({ at: Date.now(), kind: 'page', route: '/before' });
  expect(
    (await localDiagnosticRecording.preview(5)).some(
      (e) => e.kind === 'page' && e.route === '/before',
    ),
  ).toBe(true);
  stop();
  await refuseProfileReads();
  const client = createQueryClient();
  const fresh = createBrowserDeviceSettings(client);
  const { handle } = mountProfile(fresh, client);
  onTestFinished(installLocalDiagnosticRecorder(fresh.follow));
  await expect.poll(() => handle.result.current.state).toBe('refused');
  expect(handle.result.current.answeredEntry).toBeUndefined();
  expect(handle.result.current.value).toBe(true);
  recordLocalDiagnostic({ at: Date.now(), kind: 'page', route: '/after' });
  const entries = await localDiagnosticRecording.preview(10);
  expect(entries).toEqual(
    expect.arrayContaining(
      ['/before', '/after'].map((route) => expect.objectContaining({ kind: 'page', route })),
    ),
  );
});

test('a refused reread holds the answered Off without starting another deletion', async () => {
  showSignedInCloudPage();
  const client = createQueryClient();
  const profile = createBrowserDeviceSettings(client);
  await profile.place.client.change({ set: { [name]: false } }, false);
  const { handle, refresh } = mountProfile(profile, client);
  const stop = installLocalDiagnosticRecorder(profile.follow);
  onTestFinished(stop);
  await expect.poll(() => handle.result.current.state).toBe('current');
  await localDiagnosticRecording.summary();
  const database = storageName(
    LOCAL_DIAGNOSTIC_RECORDING_BASE,
    accountStorageScope(SIGNED_IN_ACCOUNT.accountId),
  );
  if (!database) throw new Error('Missing recording database name');
  const at = Date.now();
  await appendToRecording(
    database,
    [sizedEntry({ at, kind: 'page', route: '/other-tab' })],
    LOCAL_DIAGNOSTIC_BOUNDS,
    at,
  );
  expect(await localDiagnosticRecording.preview(10)).toContainEqual(
    expect.objectContaining({ kind: 'page', route: '/other-tab' }),
  );
  await refuseProfileReads();
  await peerSaves('true');
  await flushLocalDiagnostics();
  await refresh();
  expect(handle.result.current.state).toBe('last-known');
  expect(handle.result.current.answeredEntry?.value).toBe(false);
  expect(profile.effective()?.settings[name].value).toBe(false);
  recordLocalDiagnostic({ at: Date.now(), kind: 'page', route: '/suppressed' });
  const entries = await localDiagnosticRecording.preview(10);
  expect(entries).toContainEqual(expect.objectContaining({ kind: 'page', route: '/other-tab' }));
  expect(entries).not.toContainEqual(
    expect.objectContaining({ kind: 'page', route: '/suppressed' }),
  );
});

test('a tab that could not save Off keeps it through a peer On until its own next save lands', async () => {
  const profile = createBrowserDeviceSettings(createQueryClient());
  const followed: (boolean | undefined)[] = [];
  onTestFinished(profile.follow(name, (entry) => followed.push(entry?.value)));
  const store = Storage.prototype.setItem;
  let refused = false;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === 'ok-device-setting-diagnostics.record' && !refused) {
      refused = true;
      throw new DOMException('Storage is full', 'QuotaExceededError');
    }
    store.call(this, key, value);
  });

  await expect(profile.place.client.change({ set: { [name]: false } }, false)).rejects.toThrow(
    'Browser storage refused the device setting change.',
  );
  expect(refused).toBe(true);
  expect(localStorage.getItem('ok-device-setting-diagnostics.record')).toBeNull();
  expect(followed.at(-1)).toBe(false);

  await peerSaves('true');
  expect(followed.at(-1)).toBe(false);

  await profile.place.client.change({ set: { [name]: false } }, false);
  expect(localStorage.getItem('ok-device-setting-diagnostics.record')).toBe('false');
  await peerSaves('true');
  expect(followed.at(-1)).toBe(true);
});

test('an answered browser place shows the recording row and omits the unserved Slidev row', async () => {
  function Rows() {
    const slides = useSetting('slides.enabled');
    return (
      <SettingsSectionForm
        entry="localDiagnostics.section"
        location="Settings"
        open={() => {}}
        values={{ record: true, slides: false }}
      >
        <output aria-label="Slidev read">{slides.state}</output>
        <SettingSwitchRow
          setting="diagnostics.record"
          name="record"
          entry="localDiagnostics.record"
        />
        <SettingSwitchRow setting="slides.enabled" name="slides" entry="plugins.slidev" />
      </SettingsSectionForm>
    );
  }
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <BrowserDeviceSettingsHost>
        <Rows />
      </BrowserDeviceSettingsHost>
    </QueryClientProvider>,
  );
  onTestFinished(() => queryClient.clear());
  expect(
    await screen.findByRole('switch', { name: 'Record diagnostics on this computer' }),
  ).toBeVisible();
  expect(screen.getByRole('status', { name: 'Slidev read' })).toHaveTextContent('not-served');
  expect(screen.queryByRole('switch', { name: 'Slidev' })).toBeNull();
});
