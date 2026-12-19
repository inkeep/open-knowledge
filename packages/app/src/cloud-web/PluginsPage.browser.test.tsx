import type {
  OkDesktopBridge,
  SlidevPluginStatus,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import {
  defaultScheduler,
  focusManager,
  notifyManager,
  onlineManager,
} from '@tanstack/react-query';
import { act, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  namespaceListingResponse,
  parseNamespaceRequest,
} from '@/components/file-tree-namespace.test-helper';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { resetPageAccountForTests } from '@/lib/page-account';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import { DEVICE_SETTINGS_KEY } from '@/settings/root/device-settings';
import {
  deviceSettingsRequestMethods,
  failedDeviceSettingsReadResponse,
  unreadableDeviceSettingsResponse,
} from '@/settings/root/device-settings-response.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { serveBrainToThePage } from './desktop-window/brain-server-stand-in.test-helper';
import {
  answerDesktopAccount,
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const path = '/~/account/plugins';

routeQueryFocusToReturns(focusManager);

afterEach(() => {
  cleanupCloudWeb();
  resetPageAccountForTests();
});

test.each([true, false])(
  'Plugins offers the device switch with signed-in state %s',
  async (signedIn) => {
    const opened = await act(() =>
      openDesktopWindow({
        windowKind: 'main',
        startAddress: '/~/account/hotkeys',
        members: { platform: 'darwin' },
        prepare: (endpoint) => answerDesktopAccount(endpoint, () => signedIn),
      }),
    );
    await page
      .getByRole('list', { name: 'This Mac' })
      .getByRole('link', { name: 'Plugins' })
      .click();
    await opened.shownAt(path);
    expect(await screen.findByRole('heading', { level: 1, name: 'Plugins' })).toBeVisible();
    const toggle = await screen.findByRole('switch', { name: /^Slidev/ });
    expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await vi.waitFor(() => expect(toggle).toBeChecked());
    await vi.waitFor(() =>
      expect(
        opened.endpoint.requests.filter(
          (r) => r.method === 'PATCH' && r.url.pathname === '/v1/local/device/settings',
        ),
      ).toHaveLength(1),
    );
  },
);

test('the Cloud web app redirects the device Plugins address to Appearance and editing', async () => {
  const opened = renderCloudWebAt(path, {});
  await opened.shownAt('/~/account');
  expect(await screen.findByRole('heading', { name: 'Appearance and editing' })).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Plugins' })).toBeNull();
});

test('a pending switch shows On until a refusal restores the answered Off', async () => {
  const held = Promise.withResolvers<Response>();
  const received = Promise.withResolvers<unknown>();
  const { endpoint } = await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      endpoint.answerLocal('device.settings.update', async (request) => {
        received.resolve(await request.json());
        return held.promise;
      });
    },
  });
  const toggle = await screen.findByRole('switch', { name: /^Slidev/ });
  await userEvent.click(toggle);
  expect(await received.promise).toEqual({ set: { 'slides.enabled': true } });
  expect(toggle).toBeChecked();
  held.resolve(unreadableDeviceSettingsResponse('Settings file cannot be read.'));
  await vi.waitFor(() => expect(toggle).not.toBeChecked());
  expect((await screen.findAllByText('Not saved')).some((el) => el.checkVisibility())).toBe(true);
  expect(deviceSettingsRequestMethods(endpoint).slice(-2)).toEqual(['PATCH', 'GET']);
});

test('an unreadable device file makes the Plugins row read-only and identifies the file', async () => {
  await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      endpoint.answerLocal('device.settings.get', () => ({
        settings: {
          'slides.enabled': {
            value: false,
            source: 'unreadable',
            capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          },
        },
        unreadable: { file: 'settings.yml', message: 'Invalid YAML', line: null, column: null },
      }));
    },
  });
  expect(await screen.findByText('settings.yml')).toBeVisible();
  expect(await screen.findByText('Off')).toBeVisible();
  expect(screen.queryByRole('switch', { name: /^Slidev/ })).toBeNull();
});

test('an unusable Slidev value shows the default and offers a reset', async () => {
  await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      endpoint.answerLocal('device.settings.get', () => ({
        settings: {
          'slides.enabled': {
            value: false,
            source: 'unusable',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      }));
    },
  });
  expect(await screen.findByRole('button', { name: 'Reset to default Slidev' })).toBeVisible();
  expect(screen.getByRole('switch', { name: /^Slidev/ })).not.toBeChecked();
  expect(screen.getByText(/The saved value can't be used/)).toBeVisible();
});

test('changing accounts preserves the checked switch and its pending device refresh', async () => {
  let signedIn = true;
  let id = 'first-account';
  let reads = 0;
  const held = Promise.withResolvers<Response>();
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => signedIn);
      endpoint.answerLocal('account.get', () =>
        signedIn
          ? {
              kind: 'signed_in',
              cloudOrigin: DESKTOP_CLOUD_SERVER,
              accountId: id,
              email: 'member@example.test',
              saved: true,
            }
          : { kind: 'signed_out', cloudOrigin: DESKTOP_CLOUD_SERVER },
      );
      endpoint.answerCloud('me.get', () => ({ ...SETTINGS_API_ACCOUNT, id }));
      endpoint.answerLocal('device.settings.get', () => {
        reads += 1;
        if (reads === 2) return held.promise;
        return {
          settings: {
            'slides.enabled': {
              value: true,
              source: 'chosen',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          },
        };
      });
    },
  });
  expect(await screen.findByRole('switch', { name: /^Slidev/ })).toBeChecked();
  const personalRead = () =>
    queryClient
      .getQueryCache()
      .findAll({ type: 'active' })
      .find((q) => q.meta?.personalSettingsPlace)?.meta?.personalSettingsPlace?.person;
  await vi.waitFor(() => expect(personalRead()).toMatchObject({ accountId: id }));
  await vi.waitFor(() =>
    expect(opened.endpoint.connections.some((connection) => connection.state === 'open')).toBe(
      true,
    ),
  );
  act(() => opened.endpoint.sendEvent('settings'));
  await vi.waitFor(() => expect(reads).toBe(2));
  signedIn = false;
  act(() => queryClient.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-out' }));
  await vi.waitFor(() => expect(personalRead()).toBe('device'));
  expect(await screen.findByRole('switch', { name: /^Slidev/ })).toBeChecked();
  id = 'other-account';
  signedIn = true;
  act(() =>
    queryClient.setQueryData(SIGNED_IN_SESSION_KEY, {
      status: 'signed-in',
      account: { server: DESKTOP_CLOUD_SERVER, accountId: id },
    }),
  );
  await vi.waitFor(() => expect(personalRead()).toMatchObject({ accountId: id }));
  expect(await screen.findByRole('switch', { name: /^Slidev/ })).toBeChecked();
  held.resolve(
    Response.json({
      settings: {
        'slides.enabled': {
          value: false,
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    }),
  );
  await vi.waitFor(() => expect(screen.getByRole('switch', { name: /^Slidev/ })).not.toBeChecked());
  expect(reads).toBe(2);
});

test('Try again restores the Slidev switch after a reachable device refresh fails', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => false),
  });
  expect(await screen.findByRole('switch', { name: /^Slidev/ })).not.toBeChecked();
  await vi.waitFor(() =>
    expect(opened.endpoint.connections.some((connection) => connection.state === 'open')).toBe(
      true,
    ),
  );
  opened.endpoint.answerLocal('device.settings.get', failedDeviceSettingsReadResponse);
  act(() => opened.endpoint.sendEvent('settings'));
  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(screen.getByRole('alert')).toHaveTextContent("This section couldn't be loaded.");
  opened.endpoint.answerLocal('device.settings.get', () => ({
    settings: {
      'slides.enabled': {
        value: true,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  }));
  await userEvent.click(retry);
  expect(await screen.findByRole('switch', { name: /^Slidev/ })).toBeChecked();
});

test('losing the endpoint replaces the Plugins switch with the loading section', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => false),
  });
  expect(await screen.findByRole('switch', { name: /^Slidev/ })).toBeVisible();
  act(() => opened.endpoint.becomeUnavailable());
  await vi.waitFor(() => expect(screen.queryByRole('switch', { name: /^Slidev/ })).toBeNull());
  expect(screen.getByRole('heading', { level: 1, name: 'Plugins' })).toBeVisible();
  expect(
    screen.getAllByText('Loading').some((element) => element.closest('[aria-busy="true"]')),
  ).toBe(true);
});

const size = { downloadMB: 120, installedMB: 540 };

function slideTools(overrides: Partial<OkDesktopBridge['slides']> = {}): OkDesktopBridge['slides'] {
  return {
    pluginStatus: async () => ({ status: { state: 'ready' }, size }),
    installPlugin: vi.fn(),
    openCloud: vi.fn(),
    preview: vi.fn(),
    ...overrides,
  };
}

function enableSlidev(endpoint: LocalEndpointStandIn) {
  endpoint.answerLocal('device.settings.get', () => ({
    settings: {
      'slides.enabled': {
        value: true,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  }));
}

function showPlugins(
  slides: OkDesktopBridge['slides'],
  { signedIn = false }: { signedIn?: boolean } = {},
) {
  return openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    members: { slides },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => signedIn);
      enableSlidev(endpoint);
    },
  });
}

test('Plugins reports the installed download in the Slidev status row', async () => {
  await showPlugins(slideTools());
  expect(await screen.findByRole('switch', { name: /^Slidev/ })).toBeChecked();
  const region = await screen.findByRole('status', { name: 'Slidev status' });
  expect(await within(region).findByText('Slidev status')).toBeVisible();
  expect(within(region).getByText('Slidev is installed on this device.')).toBeVisible();
});

function takeRendererOffline() {
  const previous = onlineManager.isOnline();
  onTestFinished(() => onlineManager.setOnline(previous));
  act(() => onlineManager.setOnline(false));
}

test('checking an unreadable download again while offline makes one new read and keeps focus on the status', async () => {
  const pluginStatus = vi
    .fn<OkDesktopBridge['slides']['pluginStatus']>()
    .mockRejectedValue(new Error('IPC unavailable'));
  await showPlugins(slideTools({ pluginStatus }));
  const check = await screen.findByRole('button', { name: 'Check again' });
  const region = check.closest('[aria-live]');
  expect(await screen.findByText("Couldn't check whether Slidev is installed.")).toBeVisible();
  takeRendererOffline();
  const reads = pluginStatus.mock.calls.length;
  await userEvent.click(check);
  expect(await screen.findByRole('button', { name: 'Check again' })).toBeVisible();
  expect(pluginStatus).toHaveBeenCalledTimes(reads + 1);
  expect(region).toHaveFocus();
});

test('the Slidev status announces downloading in the region present while the copy was absent', async () => {
  const install =
    Promise.withResolvers<Awaited<ReturnType<OkDesktopBridge['slides']['installPlugin']>>>();
  await showPlugins(
    { ...absentDownload(), installPlugin: () => install.promise },
    { signedIn: true },
  );
  expect(await screen.findByText(/Slidev downloads to this device/)).toBeVisible();
  const region = await screen.findByRole('status', { name: 'Slidev status' });
  expect(within(region).queryByText('Slidev status')).toBeNull();
  expect(region).toHaveAttribute('aria-live', 'polite');
  install.resolve({ status: { state: 'installing' }, size });
  expect(await within(region).findByText(/Downloading Slidev/)).toHaveTextContent(
    'Downloading Slidev (about 120 MB)',
  );
  expect(region.querySelector('[aria-live]')).toBeNull();
});

test('checking a failed status that now reports absent keeps focus in the Slidev status region', async () => {
  let reachable = false;
  const pluginStatus = vi.fn<OkDesktopBridge['slides']['pluginStatus']>(async () => {
    if (!reachable) throw new Error('IPC unavailable');
    return { status: { state: 'absent' }, size };
  });
  const install =
    Promise.withResolvers<Awaited<ReturnType<OkDesktopBridge['slides']['installPlugin']>>>();
  await showPlugins(slideTools({ pluginStatus, installPlugin: () => install.promise }));
  try {
    const check = await screen.findByRole('button', { name: 'Check again' });
    const region = check.closest('[aria-live]');
    expect(screen.getByText('Slidev status')).toBeVisible();
    reachable = true;
    await userEvent.click(check);
    await expect.poll(() => screen.queryByText('Slidev status')).toBeNull();
    expect(region).toHaveFocus();
  } finally {
    install.resolve({ status: { state: 'ready' }, size });
  }
});

test('Learn more opens the Slidev documentation from device Settings', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => false),
    answers: { openExternal: async () => {} },
  });
  const link = await screen.findByRole('link', { name: /Learn more.*Slidev/i });
  expect(link).toHaveTextContent('Learn more');
  await userEvent.click(link);
  expect(opened.bridge.requests.openExternal).toEqual([
    'https://openknowledge.com/docs/plugins/slidev',
  ]);
});

function absentDownload() {
  let status: SlidevPluginStatus = { state: 'absent' };
  return slideTools({
    pluginStatus: async () => ({ status, size }),
    installPlugin: vi.fn(async () => {
      status = { state: 'installing' };
      return { status, size };
    }),
  });
}

test.each([
  ['signed-in', true],
  ['signed-out', false],
])('a %s main window on Plugins starts the absent download once', async (_state, signedIn) => {
  const slides = absentDownload();
  await showPlugins(slides, { signedIn });
  expect(await screen.findByTestId('slidev-plugin-installing')).toHaveTextContent(
    'Downloading Slidev (about 120 MB)',
  );
  expect(slides.installPlugin).toHaveBeenCalledOnce();
});

test('an offline renderer sends the install as soon as On is answered and sends nothing on reconnect after Off', async () => {
  const slides = absentDownload();
  await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    members: { slides },
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => true),
  });
  const toggle = await screen.findByRole('switch', { name: /^Slidev/ });
  expect(toggle).not.toBeChecked();
  expect(await screen.findByText(/Slidev downloads to this device/)).toBeVisible();
  takeRendererOffline();
  await userEvent.click(toggle);
  expect(await screen.findByRole('status', { name: 'Slidev status' })).toBeInTheDocument();
  await expect.poll(() => slides.installPlugin.mock.calls.length).toBe(1);
  await userEvent.click(toggle);
  await expect.poll(() => screen.queryByRole('status', { name: 'Slidev status' })).toBeNull();
  expect(toggle).not.toBeChecked();
  await act(async () => onlineManager.setOnline(true));
  expect(slides.installPlugin).toHaveBeenCalledOnce();
});

test.each([
  ['network', "The Slidev download didn't finish. Check your internet connection, then retry."],
  ['verify', "The downloaded Slidev files didn't pass verification. Retry the download."],
  ['internal', "Slidev couldn't be installed on this device. Retry the download."],
  ['unsupported', "Slidev isn't available for this device's operating system or processor."],
] as const)(
  'Plugins shows the %s failure without starting another download',
  async (reason, sentence) => {
    const slides = slideTools({
      pluginStatus: async () => ({ status: { state: 'failed', reason }, size }),
    });
    await showPlugins(slides, { signedIn: true });
    expect(await screen.findByText(sentence)).toBeVisible();
    if (reason === 'unsupported')
      expect(screen.queryByRole('button', { name: 'Retry download' })).toBeNull();
    else expect(screen.getByRole('button', { name: 'Retry download' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
    expect(slides.installPlugin).not.toHaveBeenCalled();
  },
);

test('retrying on Plugins reports progress, then completion, and keeps focus in the row', async () => {
  let status: SlidevPluginStatus = { state: 'failed', reason: 'network' };
  const installPlugin = vi.fn(async () => {
    status = { state: 'installing' };
    return { status, size };
  });
  await showPlugins(slideTools({ pluginStatus: async () => ({ status, size }), installPlugin }));
  const retry = await screen.findByRole('button', { name: 'Retry download' });
  const region = retry.closest('[aria-live]');
  await userEvent.click(retry);
  expect(await screen.findByTestId('slidev-plugin-installing')).toHaveTextContent(
    'Downloading Slidev (about 120 MB)',
  );
  expect(installPlugin).toHaveBeenCalledOnce();
  expect(region).toHaveFocus();
  status = { state: 'ready' };
  expect(
    await screen.findByText('Slidev is installed on this device.', undefined, { timeout: 5000 }),
  ).toBeVisible();
  expect(region).toHaveFocus();
});

test('Plugins shows no Slidev status row until the first status read answers', async () => {
  const read =
    Promise.withResolvers<Awaited<ReturnType<OkDesktopBridge['slides']['pluginStatus']>>>();
  await showPlugins(slideTools({ pluginStatus: () => read.promise }));
  const region = await screen.findByRole('status', { name: 'Slidev status' });
  expect(within(region).queryByText('Slidev status')).toBeNull();
  read.resolve({ status: { state: 'ready' }, size });
  expect(await within(region).findByText('Slidev status')).toBeVisible();
  expect(within(region).getByText('Slidev is installed on this device.')).toBeVisible();
});

test('Plugins keeps the Slidev status hidden until the switch has an answer', async () => {
  const held = Promise.withResolvers<Response>();
  await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    members: { slides: slideTools() },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      endpoint.answerLocal('device.settings.get', () => held.promise);
    },
  });
  expect(await screen.findByRole('heading', { name: 'Plugins', level: 1 })).toBeVisible();
  expect(
    await screen.findByText('Loading', { selector: '[aria-busy="true"] .sr-only' }),
  ).toBeInTheDocument();
  expect(screen.queryByRole('status', { name: 'Slidev status' })).toBeNull();
  held.resolve(
    Response.json({
      settings: {
        'slides.enabled': {
          value: true,
          source: 'chosen',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    }),
  );
  expect(await screen.findByText('Slidev status')).toBeVisible();
});

test('switching Slidev off hides the Slidev status', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    members: { slides: slideTools() },
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => false),
  });
  const toggle = await screen.findByRole('switch', { name: /^Slidev/ });
  await userEvent.click(toggle);
  expect(await screen.findByText('Slidev status')).toBeVisible();
  await userEvent.click(toggle);
  await expect.poll(() => screen.queryByText('Slidev status')).toBeNull();
  expect(opened.router.state.location.pathname).toBe(path);
});

const brainId = '0195ca00-0000-7000-8000-000000000001';

function serveCloudDecks(endpoint: LocalEndpointStandIn) {
  const brain = {
    id: brainId,
    workspaceId: 'wsp_acme',
    name: 'Decks',
    alias: 'decks',
    description: '',
    audience: 'team',
    status: 'ready',
    origin: null,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    url: 'https://cloud.example/acme/decks/',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  };
  endpoint.answerCloud('workspaces.get', () => ({
    id: brain.workspaceId,
    name: 'Acme',
    alias: 'acme',
    description: '',
    role: 'member',
    kind: 'team',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    plan: TEAMS_PRO_PLAN,
    trial: null,
    billing: null,
    basePlanId: null,
    capabilities: {
      ...workspaceCapabilities(
        workspaceCapabilityInputs({
          permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
        }),
      ).capabilities,
      leave: { allowed: true, reasons: [] },
    },
  }));
  endpoint.answerCloud('workspaces.brains.get', () => Response.json(brain));
  endpoint.answerCloud('brains.get', () => Response.json(brain));
  endpoint.answerCloud('brains.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('me.brains.markOpened', () => ({
    brainId,
    lastOpenedAt: '2026-11-17T12:00:00Z',
  }));
  endpoint.answerCloud('brains.server.get', () => ({
    serverInstanceId: 'slide-brain',
    runtimeVersion: '0.0.0-unknown',
    protocolVersion: 1,
    serves: {
      history: false,
      comments: false,
      search: false,
      uploads: false,
      trash: false,
      deleteUndo: false,
      linkGraph: false,
      agentThreads: false,
      skillMoves: false,
    },
    uploadLimits: null,
    trashRetentionDays: null,
    collaborationKeepAlive: null,
    editorOpenByteLimit: null,
  }));
  endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
  endpoint.answerRelay((relay) => relay.join());
  endpoint.answerCloud('brains.settings.get', () => ({
    settings: {
      'validation.links': {
        value: 'on',
        source: 'default',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      'content.attachmentFolderPath': {
        value: './{{filename}}.assets',
        source: 'default',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  }));
}

function holdWindowSetting() {
  const answer = Promise.withResolvers<Response>();
  notifyManager.setScheduler(queueMicrotask);
  onTestFinished(() => notifyManager.setScheduler(defaultScheduler));
  return {
    serve(endpoint: LocalEndpointStandIn) {
      endpoint.answerLocal('device.settings.get', () => answer.promise);
    },
    async turnOn() {
      await act(async () => {
        answer.resolve(
          Response.json({
            settings: {
              'slides.enabled': {
                value: true,
                source: 'chosen',
                capabilities: { change: { allowed: true, reasons: [] } },
              },
            },
          }),
        );
        await queryClient.getQueryCache().find({ queryKey: DEVICE_SETTINGS_KEY })?.promise;
      });
      expect(queryClient.getQueryState(DEVICE_SETTINGS_KEY)?.status).toBe('success');
    },
  };
}

test.each(['main', 'note'] as const)(
  'a signed-in %s window on a Cloud brain asks once for its download',
  async (windowKind) => {
    const cloudId = parseCloudBrainId(brainId);
    if (cloudId === undefined) throw new Error('invalid Cloud fixture brain ID');
    const slides = absentDownload();
    const setting = holdWindowSetting();
    const held = Promise.withResolvers<Awaited<ReturnType<typeof slides.installPlugin>>>();
    const installPlugin = vi.fn(() => held.promise);
    const opened = await openDesktopWindow({
      windowKind,
      ...(windowKind === 'main'
        ? { startAddress: '/acme/decks/~/settings/preferences' }
        : {
            startTarget: {
              kind: 'brain' as const,
              brain: { host: 'cloud' as const, server: DESKTOP_CLOUD_SERVER, brainId: cloudId },
              destination: { kind: 'doc' as const, path: storedDocumentPath('deck.md') },
            },
          }),
      members: { slides: { ...slides, installPlugin } },
      prepare(endpoint) {
        answerDesktopAccount(endpoint, () => true);
        setting.serve(endpoint);
        serveCloudDecks(endpoint);
        for (const operation of ['me.invitations.list', 'me.joinableWorkspaces.list'] as const)
          endpoint.answerCloud(operation, () => ({ items: [], nextCursor: null }));
        endpoint.answerCloud('brains.skills.list', () => ({
          items: [],
          nextCursor: null,
          etag: null,
          hostAliases: {},
        }));
        endpoint.answerCloud('brains.files.list', (request) => {
          const listing = parseNamespaceRequest(request.url);
          if (listing === undefined) throw new Error('The brain asked for an unreadable listing.');
          return namespaceListingResponse(listing, []);
        });
      },
    });
    try {
      if (windowKind === 'main') {
        await opened.shownAt('/acme/decks/');
        expect(opened.router.state.location.searchStr).toBe('?settings=preferences');
        expect(await screen.findByRole('dialog', { name: 'Files and links' })).toBeVisible();
      } else {
        await opened.shownAt('/acme/decks/');
        expect(opened.router.state.location.hash).toBe('/deck.md');
        expect(
          await screen.findByRole('heading', { level: 1, name: /^decks$/i }),
        ).toBeInTheDocument();
      }
      await setting.turnOn();
      await expect.poll(() => installPlugin.mock.calls.length).toBeGreaterThan(0);
      expect(installPlugin).toHaveBeenCalledOnce();
    } finally {
      held.resolve({ status: { state: 'ready' }, size });
    }
  },
);

test('a signed-out note window on a local brain asks once for its download', async () => {
  const local = parseDeviceBrainId(brainId);
  if (local === undefined) throw new Error('invalid local fixture brain ID');
  const slides = absentDownload();
  const setting = holdWindowSetting();
  const held = Promise.withResolvers<Awaited<ReturnType<typeof slides.installPlugin>>>();
  const installPlugin = vi.fn(() => held.promise);
  const opened = await openDesktopWindow({
    windowKind: 'note',
    startTarget: { kind: 'brain', brain: { host: 'device', brainId: local } },
    answers: { open: () => new Promise(() => {}) },
    members: { slides: { ...slides, installPlugin } },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      setting.serve(endpoint);
    },
  });
  try {
    await opened.shownAt(`/this-device/${brainId}/`);
    await expect.poll(() => opened.bridge.requests.open.length).toBe(1);
    await setting.turnOn();
    await expect.poll(() => installPlugin.mock.calls.length).toBeGreaterThan(0);
    expect(installPlugin).toHaveBeenCalledOnce();
  } finally {
    held.resolve({ status: { state: 'ready' }, size });
  }
});

test('a signed-in lone-file window leaves the absent download alone', async () => {
  serveBrainToThePage();
  const slides = absentDownload();
  const setting = holdWindowSetting();
  const opened = await openDesktopWindow({
    windowKind: 'lone-file',
    loneFileSession: {
      origin: 'http://127.0.0.1:45123',
      documentName: 'deck',
      fileName: 'deck.md',
      path: '/Users/ada/deck.md',
    },
    members: { slides },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => true);
      setting.serve(endpoint);
    },
  });
  await opened.shownAt('/lone_file');
  expect(opened.router.state.location.hash).toBe('/deck.md');
  await setting.turnOn();
  expect(slides.installPlugin).not.toHaveBeenCalled();
});
