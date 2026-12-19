import { LOCAL_DEVICE_SETTINGS_PATH } from '@inkeep/openknowledge-core/local-api';
import { CloudServerSchema, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { defaultScheduler, notifyManager, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { shownLocalBrainServer, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { toast } from '@/lib/toast';
import { DeviceSettingsHost } from './DeviceSettingsHost';
import { DEVICE_SETTINGS_KEY } from './device-settings';
import { useSetting, useSettingsRead, useSettingValue } from './use-setting';

const notice = { setting: 'Slidev', location: 'Plugins', open: () => {} };
const name = 'slides.enabled';
const answered = (value: boolean) => ({
  settings: {
    [name]: { value, source: 'chosen', capabilities: { change: { allowed: true, reasons: [] } } },
  },
});

function setup(prepare: (endpoint: ReturnType<typeof createLocalEndpointStandIn>) => void) {
  const endpoint = createLocalEndpointStandIn();
  prepare(endpoint);
  installClients(
    createDesktopClients({
      cloudServer: CloudServerSchema.parse(location.origin),
      ...endpoint.inputs,
    }),
  );
  const queries = createQueryClient();
  const view = renderHook(
    () => ({
      handle: useSetting(name, notice),
      value: useSettingValue(name),
      section: useSettingsRead([name]),
    }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queries}>
          <DeviceSettingsHost>{children}</DeviceSettingsHost>
        </QueryClientProvider>
      ),
    },
  );
  onTestFinished(() => {
    view.unmount();
    queries.clear();
  });
  return {
    endpoint,
    queries,
    view,
    readyStream: () =>
      vi.waitFor(() =>
        expect(endpoint.connections.some((connection) => connection.state === 'open')).toBe(true),
      ),
  };
}

test.each(['settings', 'resync'] as const)(
  'the feature follows a fresh answer after %s',
  async (signal) => {
    let value = false;
    const { endpoint, view, readyStream } = setup((endpoint) =>
      endpoint.answerLocal('device.settings.get', () => answered(value)),
    );
    await vi.waitFor(() => expect(view.result.current.handle.state).toBe('current'));
    await readyStream();
    value = true;
    if (signal === 'settings') endpoint.sendEvent('settings');
    else endpoint.dropEvents();
    await vi.waitFor(() => expect(view.result.current.value).toBe(true));
  },
);

test('a settings signal replaces an unanswered read and keeps the newer value', async () => {
  notifyManager.setScheduler(queueMicrotask);
  onTestFinished(() => notifyManager.setScheduler(defaultScheduler));

  const staleReadStarted = Promise.withResolvers<void>();
  const staleAnswer = Promise.withResolvers<ReturnType<typeof answered>>();
  let changed = false;
  const { endpoint, queries, view } = setup((endpoint) =>
    endpoint.answerLocal('device.settings.get', () => {
      if (changed) return answered(true);
      staleReadStarted.resolve();
      return staleAnswer.promise;
    }),
  );

  await act(async () => {
    await staleReadStarted.promise;
  });
  expect(endpoint.connections.some(({ state }) => state === 'open')).toBe(true);
  const cache = queries.getQueryCache();
  const settingsRead = cache.find({ queryKey: DEVICE_SETTINGS_KEY });
  assert(settingsRead?.promise, 'Expected an unanswered device settings read');
  const staleReadSettled = Promise.allSettled([settingsRead.promise]);
  const freshAnswer = Promise.withResolvers<void>();
  onTestFinished(
    cache.subscribe(({ query }) => {
      if (query === settingsRead && query.state.status === 'success') freshAnswer.resolve();
    }),
  );

  await act(async () => {
    changed = true;
    endpoint.sendEvent('settings');
    await freshAnswer.promise;
  });
  expect(view.result.current.value).toBe(true);

  await act(async () => {
    staleAnswer.resolve(answered(false));
    await staleReadSettled;
  });
  expect(view.result.current.value).toBe(true);
});

test('an endpoint outage preserves the feature value, leaves the section loading, and says a change was not saved without sending it', async () => {
  const { endpoint, view } = setup((endpoint) =>
    endpoint.answerLocal('device.settings.get', () => answered(true)),
  );
  await vi.waitFor(() => expect(view.result.current.section.ready).toBe(true));
  act(() => endpoint.becomeUnavailable());
  await vi.waitFor(() => expect(view.result.current.handle.state).toBe('last-known'));
  expect(view.result.current.value).toBe(true);
  expect(view.result.current.section.ready).toBe(false);
  const failed = vi.spyOn(toast, 'show');
  onTestFinished(() => {
    failed.mockRestore();
    toast.clearAll();
  });
  const before = endpoint.requests.length;
  let taken = false;
  act(() => {
    taken = view.result.current.handle.set(false);
  });
  await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1));
  expect({
    taken,
    notice: [failed.mock.calls[0][0].title, failed.mock.calls[0][0].description],
    writes: endpoint.requests.slice(before).filter(({ method }) => method !== 'GET').length,
    value: view.result.current.value,
  }).toEqual({ taken: true, notice: ['Not saved', 'Slidev'], writes: 0, value: true });
});

test('a malformed wire entry is unserved, with no reset for a stored value', async () => {
  const { view } = setup((endpoint) =>
    endpoint.answerLocal('device.settings.get', () =>
      Response.json({
        settings: {
          [name]: {
            value: 'off',
            source: 'unusable',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      }),
    ),
  );
  await vi.waitFor(() => expect(view.result.current.handle.state).toBe('not-served'));
  expect(view.result.current.handle.answeredEntry).toBeUndefined();
  expect(view.result.current.value).toBe(false);
});

test('a closing-page change reaches the endpoint once with keepalive', async () => {
  const { view, endpoint } = setup(() => {});
  await vi.waitFor(() => expect(view.result.current.handle.canChange).toBe(true));
  act(() => {
    view.result.current.handle.set(true, { closingPage: true });
  });
  await vi.waitFor(() => expect(view.result.current.handle.answeredEntry?.value).toBe(true));
  expect(
    endpoint.requests
      .filter((request) => request.method === 'PATCH')
      .map((request) => request.keepalive),
  ).toEqual([true]);
});

test('a feature without a mounted device place reads Off and its handle is unserved', () => {
  const queries = createQueryClient();
  const view = renderHook(() => ({ value: useSettingValue(name), handle: useSetting(name) }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queries}>{children}</QueryClientProvider>
    ),
  });
  onTestFinished(() => {
    view.unmount();
    queries.clear();
  });
  expect(view.result.current.value).toBe(false);
  expect(view.result.current.handle.state).toBe('not-served');
  expect(view.result.current.handle.answeredEntry).toBeUndefined();
});

test('a SQLite brain window keeps Slidev on after its server moves to another port and the window reopens', async () => {
  const brainId = parseDeviceBrainId('0195ca00-0000-7000-8000-000000000012');
  assert(brainId !== undefined);
  const brain = { host: 'device', brainId } as const;
  const firstServer = 'http://127.0.0.1:41001';
  const movedServer = 'http://127.0.0.1:41002';
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CloudServerSchema.parse(location.origin),
      ...endpoint.inputs,
    }),
  );
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  const openWindow = () => {
    const queries = createQueryClient();
    const view = renderHook(() => useSetting(name, notice), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queries}>
          <DeviceSettingsHost>{children}</DeviceSettingsHost>
        </QueryClientProvider>
      ),
    });
    const close = () => {
      view.unmount();
      queries.clear();
    };
    onTestFinished(close);
    return { view, close };
  };
  const answer = (handle: ReturnType<typeof openWindow>['view']['result']['current']) => ({
    value: handle.answeredEntry?.value,
    source: handle.answeredEntry?.source,
  });

  enterListedBrain({ brain, server: firstServer, name: 'Decks', folder: null });
  const first = openWindow();
  await vi.waitFor(() => expect(first.view.result.current.state).toBe('current'));
  expect(answer(first.view.result.current)).toEqual({ value: false, source: 'default' });
  act(() => {
    first.view.result.current.set(true);
  });
  await vi.waitFor(() => expect(first.view.result.current.answeredEntry?.value).toBe(true));
  const onFirstPort = answer(first.view.result.current);

  enterListedBrain({ brain, server: movedServer, name: 'Decks', folder: null });
  first.view.rerender();
  expect(shownLocalBrainServer(brain)).toBe(movedServer);
  const afterMove = answer(first.view.result.current);

  first.close();
  const reopened = openWindow();
  await vi.waitFor(() => expect(reopened.view.result.current.state).toBe('current'));
  const afterReopen = answer(reopened.view.result.current);

  const on = { value: true, source: 'chosen' };
  expect({ onFirstPort, afterMove, afterReopen }).toEqual({
    onFirstPort: on,
    afterMove: on,
    afterReopen: on,
  });
  const endpointOrigin = endpoint.address?.origin;
  assert(endpointOrigin !== undefined);
  const sent = endpoint.requests.map((request) => ({
    method: request.method,
    origin: request.url.origin,
    path: request.url.pathname,
  }));
  expect(sent.map(({ method }) => method)).toContain('PATCH');
  expect(sent.map(({ method }) => method).lastIndexOf('GET')).toBeGreaterThan(
    sent.map(({ method }) => method).indexOf('PATCH'),
  );
  for (const request of sent)
    expect(request).toMatchObject({ origin: endpointOrigin, path: LOCAL_DEVICE_SETTINGS_PATH });
});
