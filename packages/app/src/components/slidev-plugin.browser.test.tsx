import type {
  SlidevPluginReport,
  SlidevPluginStatus,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { DeviceSettingsHost } from '@/settings/root/DeviceSettingsHost';
import { useSetting } from '@/settings/root/use-setting';
import { SlidevPluginAutoInstall, useSlidevPluginStatus } from './slidev-plugin';

const notice = { setting: 'Slidev', location: 'Plugins', open: () => {} };
const disposers: (() => void)[] = [];
const SIZE = { downloadMB: 164, installedMB: 531 };
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
  resetPageAccountForTests();
});

function StatusProbe() {
  return <output data-testid="plugin-status">{useSlidevPluginStatus()?.state ?? 'pending'}</output>;
}

const answer = (value: boolean) => ({
  settings: {
    'slides.enabled': {
      value,
      source: 'chosen' as const,
      capabilities: { change: { allowed: true, reasons: [] } },
    },
  },
});

function launch(
  slidesEnabled: boolean | Promise<ReturnType<typeof answer>>,
  status: SlidevPluginStatus,
  account: string | null = 'ada',
) {
  const pluginStatus = vi.fn(async (): Promise<SlidevPluginReport> => ({ status, size: SIZE }));
  const installPlugin = vi.fn(
    async (): Promise<SlidevPluginReport> => ({ status: { state: 'installing' }, size: SIZE }),
  );
  vi.stubGlobal('okDesktop', {
    windowKind: 'main',
    config: {},
    slides: { pluginStatus, installPlugin },
  });
  if (account !== null) bindPageAccount(account);
  const endpoint = createLocalEndpointStandIn();
  endpoint.answerLocal('device.settings.get', () =>
    typeof slidesEnabled === 'boolean' ? answer(slidesEnabled) : slidesEnabled,
  );
  installClients(
    createDesktopClients({
      cloudServer: CloudServerSchema.parse(location.origin),
      ...endpoint.inputs,
    }),
  );
  const client = createQueryClient();
  let setting: ReturnType<typeof useSetting<'slides.enabled'>>;
  function SettingProbe() {
    setting = useSetting('slides.enabled', notice);
    return (
      <output data-testid="setting-read">
        {setting.state}/{String(setting.value)}
      </output>
    );
  }
  disposers.push(() => client.clear());
  render(
    <QueryClientProvider client={client}>
      <DeviceSettingsHost>
        <SettingProbe />
        <SlidevPluginAutoInstall />
        <StatusProbe />
      </DeviceSettingsHost>
    </QueryClientProvider>,
  );
  return { pluginStatus, installPlugin, endpoint, client, setOn: () => setting.set(true) };
}

test.each([
  ['signed-in', 'ada'],
  ['signed-out', null],
] as const)(
  'a %s window with the plugin on and its current lock not installed starts installing',
  async (_state, account) => {
    const { installPlugin } = launch(true, { state: 'absent' }, account);
    await vi.waitFor(() => expect(installPlugin).toHaveBeenCalledOnce());
  },
);

test.each([
  ['a disabled plugin', false, { state: 'absent' }],
  ['an installed plugin', true, { state: 'ready' }],
  [
    'a failed install, including one from an earlier launch',
    true,
    { state: 'failed', reason: 'network' },
  ],
] as const)('%s does not start an install on launch', async (_case, enabled, status) => {
  const { installPlugin } = launch(enabled, status);
  await vi.waitFor(() =>
    expect(screen.getByTestId('plugin-status').textContent).toBe(status.state),
  );
  await vi.waitFor(() =>
    expect(screen.getByTestId('setting-read').textContent).toBe(`current/${enabled}`),
  );
  expect(installPlugin).not.toHaveBeenCalled();
});

test('a window waits for the first settings answer before downloading', async () => {
  const reading = Promise.withResolvers<ReturnType<typeof answer>>();
  const { installPlugin } = launch(reading.promise, { state: 'absent' });
  await vi.waitFor(() => expect(screen.getByTestId('plugin-status').textContent).toBe('absent'));
  expect(screen.getByTestId('setting-read').textContent).toBe('loading/false');
  expect(installPlugin).not.toHaveBeenCalled();
  reading.resolve(answer(true));
  await vi.waitFor(() => expect(installPlugin).toHaveBeenCalledOnce());
});

test('a window waits for an On change to be confirmed before downloading', async () => {
  const changing = Promise.withResolvers<ReturnType<typeof answer>>();
  const { installPlugin, endpoint, setOn } = launch(false, { state: 'absent' });
  endpoint.answerLocal('device.settings.update', () => changing.promise);
  await vi.waitFor(() =>
    expect(screen.getByTestId('setting-read').textContent).toBe('current/false'),
  );
  act(() => {
    expect(setOn()).toBe(true);
  });
  await vi.waitFor(() =>
    expect(screen.getByTestId('setting-read').textContent).toBe('current/true'),
  );
  expect(installPlugin).not.toHaveBeenCalled();
  changing.resolve(answer(true));
  await vi.waitFor(() => expect(installPlugin).toHaveBeenCalledOnce());
});

test('a held On answer still starts the download when the tool becomes absent during an outage', async () => {
  const { endpoint, client, pluginStatus, installPlugin } = launch(true, { state: 'ready' });
  await vi.waitFor(() =>
    expect(screen.getByTestId('setting-read').textContent).toBe('current/true'),
  );
  await vi.waitFor(() => expect(screen.getByTestId('plugin-status').textContent).toBe('ready'));
  act(() => endpoint.becomeUnavailable());
  await vi.waitFor(() =>
    expect(screen.getByTestId('setting-read').textContent).toBe('last-known/true'),
  );
  pluginStatus.mockResolvedValue({ status: { state: 'absent' }, size: SIZE });
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['slidev-plugin-status'] });
  });
  await vi.waitFor(() => expect(installPlugin).toHaveBeenCalledOnce());
});
