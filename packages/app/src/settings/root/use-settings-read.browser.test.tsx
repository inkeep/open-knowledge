import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { personalSettingsClient } from '@/lib/data/clients/personal-settings-client';
import { createQueryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import {
  deviceBrainIdentity,
  fakeSettingsPlace,
} from '@/lib/data/settings-section-harness.test-helper';
import type { SettingName } from './setting-names';
import { SettingsRoot } from './settings-root';
import { useSettingsRead } from './use-setting';

test('a section retries its failed read and receives the unreadable files for the names it shows', async () => {
  const brainFile = {
    file: '.openknowledge/config.yml',
    message: 'Invalid YAML',
    line: null,
    column: null,
  };
  const deviceFile = { file: 'settings.yml', message: 'Invalid YAML', line: null, column: null };
  const fake = installSettingsApi({ brainSettings: { local: { unreadable: brainFile } } });
  onTestFinished(() => fake.uninstall());
  fake.failNext('brains.settings.get', { status: 403 });
  const endpoint = createLocalEndpointStandIn();
  endpoint.personalSettings.setUnreadable(deviceFile);
  const connections = createDesktopClients({
    cloudServer: CloudServerSchema.parse(location.origin),
    ...endpoint.inputs,
  });
  const accountClient = personalSettingsClient(connections, null, () => {});
  if (accountClient === null)
    throw new Error('The desktop serves personal settings when signed out.');
  const brain = fakeSettingsPlace(deviceBrainIdentity('1a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c'));
  const queries = createQueryClient();
  const { result, unmount, rerender } = renderHook(
    ({ names }: { names: readonly SettingName[] }) => useSettingsRead(names),
    {
      initialProps: {
        names: ['editor.wordWrap', 'validation.links', 'content.attachmentFolderPath'],
      },
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queries}>
          <SettingsRoot place={{ person: 'device', client: accountClient }}>
            <SettingsRoot place={brain}>{children}</SettingsRoot>
          </SettingsRoot>
        </QueryClientProvider>
      ),
    },
  );
  onTestFinished(() => {
    unmount();
    queries.clear();
  });
  await vi.waitFor(() => {
    expect(result.current.failed).toBe(true);
    expect(result.current.unreadable.map((problem) => problem.file)).toEqual([deviceFile.file]);
  });
  await act(() => result.current.retry());
  await vi.waitFor(() => {
    expect(result.current.ready).toBe(true);
    expect(result.current.failed).toBe(false);
    expect(result.current.unreadable).toEqual([
      { ...deviceFile, per: 'account' },
      { ...brainFile, per: 'brain' },
    ]);
  });
  rerender({ names: ['validation.links'] });
  expect(result.current.unreadable).toEqual([{ ...brainFile, per: 'brain' }]);
});
