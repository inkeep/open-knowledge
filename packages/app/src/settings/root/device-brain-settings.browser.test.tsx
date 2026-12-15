import { CloudServerSchema, DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { personalSettingsClient } from '@/lib/data/clients/personal-settings-client';
import { createQueryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { fakeSettingsPlace } from '@/lib/data/settings-section-harness.test-helper';
import { DeviceBrainSettingsHost } from './DeviceBrainSettingsHost';
import { DeviceSettingsHost } from './DeviceSettingsHost';
import { SettingsRoot } from './settings-root';
import { useSetting } from './use-setting';

const brain = {
  host: 'device',
  brainId: DeviceBrainIdSchema.parse('brn_01jcx3r7m8e9fq2v5w6yz0abcd'),
} as const;
const notice = {
  setting: 'Hidden files',
  location: 'Files',
  open: () => {},
  completionNotice: 'failure-only',
} as const;

function mount() {
  const endpoint = createLocalEndpointStandIn();
  const clients = createDesktopClients({
    cloudServer: CloudServerSchema.parse(location.origin),
    ...endpoint.inputs,
  });
  installClients(clients);
  const queries = createQueryClient();
  const view = renderHook(() => useSetting('files.showHidden', notice), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queries}>
        <DeviceBrainSettingsHost brain={brain}>{children}</DeviceBrainSettingsHost>
      </QueryClientProvider>
    ),
  });
  onTestFinished(() => {
    view.unmount();
    queries.clear();
  });
  return { endpoint, view, writer: clients.thisComputer.deviceBrainSettings(brain) };
}

test.each(['settings', 'resync'] as const)(
  'a brain window reads its new hidden-files choice after %s',
  async (signal) => {
    const { endpoint, view, writer } = mount();
    await vi.waitFor(() => expect(view.result.current.canChange).toBe(true));
    await vi.waitFor(() =>
      expect(endpoint.connections.some((connection) => connection.state === 'open')).toBe(true),
    );
    await writer.change({ set: { 'files.showHidden': true } }, false);
    expect(view.result.current.value).toBe(false);
    if (signal === 'settings') endpoint.sendEvent('settings');
    else endpoint.dropEvents();
    await vi.waitFor(() => expect(view.result.current.value).toBe(true));
  },
);

test('a background process that could not start leaves the answered hidden-files choice visible and disables changes', async () => {
  const { endpoint, view } = mount();
  expect(view.result.current.canChange).toBe(false);
  await vi.waitFor(() => expect(view.result.current.canChange).toBe(true));
  act(() => {
    view.result.current.set(true);
  });
  await vi.waitFor(() => expect(view.result.current.answeredEntry?.value).toBe(true));
  act(() => {
    endpoint.holdNoneYet();
    endpoint.setBackgroundHostStatus('could-not-start');
  });
  await vi.waitFor(() =>
    expect(view.result.current).toMatchObject({
      value: true,
      state: 'last-known',
      canChange: false,
    }),
  );
});

test('account, device and shared brain settings still work when the brain-specific device place leaves', async () => {
  const api = installSettingsApi({ brainSettings: { local: {} } });
  onTestFinished(() => api.uninstall());
  const endpoint = createLocalEndpointStandIn();
  const connections = createDesktopClients({
    cloudServer: CloudServerSchema.parse(location.origin),
    ...endpoint.inputs,
  });
  installClients(connections);
  const person = personalSettingsClient(connections, null, () => {});
  assert(person);
  const shared = fakeSettingsPlace(brain);
  const queries = createQueryClient();
  function Places({ withFiles, children }: { withFiles: boolean; children: ReactNode }) {
    return (
      <QueryClientProvider client={queries}>
        <SettingsRoot place={{ person: 'device', client: person }}>
          <DeviceSettingsHost>
            <SettingsRoot place={shared}>
              {withFiles ? (
                <DeviceBrainSettingsHost brain={brain}>{children}</DeviceBrainSettingsHost>
              ) : (
                children
              )}
            </SettingsRoot>
          </DeviceSettingsHost>
        </SettingsRoot>
      </QueryClientProvider>
    );
  }
  function ReadPlaces() {
    const files = useSetting('files.showHidden');
    const account = useSetting('editor.wordWrap');
    const device = useSetting('slides.enabled');
    const sharedBrain = useSetting('validation.links');
    return (
      <output>
        {[account.state, device.state, sharedBrain.state, files.state, files.value].join(' ')}
      </output>
    );
  }
  const view = render(
    <Places withFiles>
      <ReadPlaces />
    </Places>,
  );
  onTestFinished(() => {
    view.unmount();
    queries.clear();
  });
  await vi.waitFor(() =>
    expect(view.container.textContent).toBe('current current current current false'),
  );
  view.rerender(
    <Places withFiles={false}>
      <ReadPlaces />
    </Places>,
  );
  await vi.waitFor(() =>
    expect(view.container.textContent).toBe('current current current not-served false'),
  );
});
