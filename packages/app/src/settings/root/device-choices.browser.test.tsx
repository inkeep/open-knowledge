import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import { toast } from '@/lib/toast';
import { BrowserDeviceSettingsHost, DeviceSettingsHost } from './DeviceSettingsHost';
import {
  BROWSER_CHOICE_KEYS,
  type DeviceChoiceName,
  moveBrowserChoicesToDevice,
  useDeviceChoice,
} from './device-choices';
import {
  deviceSettingsRequestMethods,
  failedDeviceSettingsReadResponse,
} from './device-settings-response.test-helper';
import { useSetting } from './use-setting';

const notice = { setting: 'Graph nodes', completionNotice: 'feature' } as const;
const dock = { setting: 'Skills Studio panel', completionNotice: 'feature' } as const;

beforeEach(() => localStorage.clear());
afterEach(() => {
  localStorage.clear();
  toast.clearAll();
});

function thisMac() {
  const endpoint = createLocalEndpointStandIn();
  const connections = createDesktopClients({
    cloudServer: CloudServerSchema.parse(location.origin),
    ...endpoint.inputs,
  });
  installClients(connections);
  return {
    endpoint,
    stored: connections.thisComputer.api.device.settings,
    client: connections.thisComputer.deviceSettings,
  };
}

function openWindow(Host: typeof DeviceSettingsHost = DeviceSettingsHost) {
  const queries = createQueryClient();
  const view = renderHook(
    () => ({
      docked: useDeviceChoice('graph.urlNodesDocked', notice),
      skills: useDeviceChoice('graph.skillNodesFullscreen', notice),
      expanded: useDeviceChoice('skills.dockExpanded', dock),
      height: useDeviceChoice('skills.dockHeight', dock),
      state: useSetting('skills.dockHeight').state,
      skillsState: useSetting('graph.skillNodesFullscreen').state,
    }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queries}>
          <I18nProvider i18n={i18n}>
            <Host>{children}</Host>
            <BaseToaster />
          </I18nProvider>
        </QueryClientProvider>
      ),
    },
  );
  const close = () => {
    view.unmount();
    queries.clear();
  };
  onTestFinished(close);
  const values = () => ({
    docked: view.result.current.docked[0],
    skills: view.result.current.skills[0],
    expanded: view.result.current.expanded[0],
    height: view.result.current.height[0],
  });
  const answered = () => vi.waitFor(() => expect(view.result.current.state).toBe('current'));
  return { view, values, answered, close };
}

async function storedChoices(stored: ReturnType<typeof thisMac>['stored']) {
  const { settings } = await stored.get();
  return Object.fromEntries(
    Object.keys(BROWSER_CHOICE_KEYS).map((name) => [
      name,
      settings[name as DeviceChoiceName]?.source === 'chosen'
        ? settings[name as DeviceChoiceName]?.value
        : 'default',
    ]),
  );
}

test('a choice made in one desktop window shows in another as soon as the host announces it', async () => {
  const { endpoint, stored } = thisMac();
  const first = openWindow();
  const second = openWindow();
  await first.answered();
  await second.answered();
  expect(second.values()).toEqual({ docked: false, skills: true, expanded: false, height: null });
  await vi.waitFor(() =>
    expect(endpoint.connections.some(({ state }) => state === 'open')).toBe(true),
  );

  act(() => {
    first.view.result.current.docked[1](true);
    first.view.result.current.skills[1](false);
    first.view.result.current.expanded[1](true);
    first.view.result.current.height[1](240);
  });
  await vi.waitFor(async () =>
    expect(await storedChoices(stored)).toEqual({
      'graph.urlNodesDocked': true,
      'graph.urlNodesFullscreen': 'default',
      'graph.skillNodesFullscreen': false,
      'skills.dockExpanded': true,
      'skills.dockHeight': 240,
    }),
  );
  endpoint.sendEvent('settings');

  await vi.waitFor(() =>
    expect(second.values()).toEqual({ docked: true, skills: false, expanded: true, height: 240 }),
  );
  expect(Object.values(BROWSER_CHOICE_KEYS).map((key) => localStorage.getItem(key))).toEqual([
    null,
    null,
    null,
    null,
    null,
  ]);
});

test('a window with its own empty browser storage, as after an address change or on Cloud, reads the choices kept on this Mac', async () => {
  const { stored } = thisMac();
  await stored.update({
    set: { 'graph.urlNodesDocked': true, 'skills.dockExpanded': true, 'skills.dockHeight': 300 },
  });

  const reopened = openWindow();

  await vi.waitFor(() =>
    expect(reopened.values()).toEqual({ docked: true, skills: true, expanded: true, height: 300 }),
  );
});

test('a desktop window moves browser-stored choices onto this Mac without replacing a choice already kept there, and stops keeping them in the browser', async () => {
  const { stored } = thisMac();
  await stored.update({ set: { 'skills.dockExpanded': false } });
  localStorage.setItem('ok-graph-docked-url-nodes-v1', 'true');
  localStorage.setItem('ok-graph-fullscreen-skill-nodes-v1', 'false');
  localStorage.setItem('ok-skills-dock-expanded-v1', 'true');
  localStorage.setItem('ok-skills-dock-height-v1', '240');
  localStorage.setItem('ok-graph-fullscreen-url-nodes-v1', 'not json');

  const first = openWindow();

  await vi.waitFor(() =>
    expect(first.values()).toEqual({ docked: true, skills: false, expanded: false, height: 240 }),
  );
  expect(await storedChoices(stored)).toEqual({
    'graph.urlNodesDocked': true,
    'graph.urlNodesFullscreen': 'default',
    'graph.skillNodesFullscreen': false,
    'skills.dockExpanded': false,
    'skills.dockHeight': 240,
  });
  expect(Object.values(BROWSER_CHOICE_KEYS).map((key) => localStorage.getItem(key))).toEqual([
    null,
    null,
    null,
    null,
    null,
  ]);
});

test('a blocked default stays in the browser while a writable choice moves to this computer', async () => {
  const { client, stored } = thisMac();
  localStorage.setItem(BROWSER_CHOICE_KEYS['graph.urlNodesDocked'], 'true');
  localStorage.setItem(BROWSER_CHOICE_KEYS['skills.dockExpanded'], 'true');
  const current = await client.read();
  const changed = await moveBrowserChoicesToDevice(client, {
    settings: {
      ...current.settings,
      'graph.urlNodesDocked': {
        value: false,
        source: 'default',
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        problem: { file: 'settings.yml', message: 'Write out the graph group', line: 2, column: 1 },
      },
    },
  });
  expect(changed).toBe(true);
  expect(await storedChoices(stored)).toMatchObject({
    'graph.urlNodesDocked': 'default',
    'skills.dockExpanded': true,
  });
  expect(localStorage.getItem(BROWSER_CHOICE_KEYS['graph.urlNodesDocked'])).toBe('true');
  expect(localStorage.getItem(BROWSER_CHOICE_KEYS['skills.dockExpanded'])).toBeNull();
});

test('a panel height the earlier app kept as a fraction reaches this Mac as the whole pixels it showed, and a browser window reads it the same way', async () => {
  const { stored } = thisMac();
  localStorage.setItem('ok-skills-dock-height-v1', '150.4');

  const desktop = openWindow();

  await vi.waitFor(() => expect(localStorage.getItem('ok-skills-dock-height-v1')).toBeNull());
  expect((await storedChoices(stored))['skills.dockHeight']).toBe(150);
  await vi.waitFor(() => expect(desktop.values().height).toBe(150));
  desktop.close();

  localStorage.setItem('ok-skills-dock-height-v1', '150.4');
  const browser = openWindow(BrowserDeviceSettingsHost);
  expect(browser.values().height).toBe(150);
});

test('a desktop window keeps the browser choices its host does not serve or cannot use, and a later window still reads them', async () => {
  const { endpoint } = thisMac();
  const olderHostAnswer = () => ({
    settings: {
      'graph.urlNodesDocked': {
        value: false,
        source: 'default' as const,
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      'skills.dockHeight': {
        value: null,
        source: 'unusable' as const,
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });
  const changes: unknown[] = [];
  endpoint.answerLocal('device.settings.get', olderHostAnswer);
  endpoint.answerLocal('device.settings.update', async (request) => {
    changes.push(await request.json());
    return olderHostAnswer();
  });
  localStorage.setItem('ok-graph-docked-url-nodes-v1', 'true');
  localStorage.setItem('ok-graph-fullscreen-skill-nodes-v1', 'false');
  localStorage.setItem('ok-skills-dock-expanded-v1', 'true');
  localStorage.setItem('ok-skills-dock-height-v1', '240');

  const first = openWindow();

  await vi.waitFor(() => expect(localStorage.getItem('ok-graph-docked-url-nodes-v1')).toBeNull());
  expect(changes).toEqual([{ set: { 'graph.urlNodesDocked': true } }]);
  expect({
    skills: localStorage.getItem('ok-graph-fullscreen-skill-nodes-v1'),
    expanded: localStorage.getItem('ok-skills-dock-expanded-v1'),
    height: localStorage.getItem('ok-skills-dock-height-v1'),
  }).toEqual({ skills: 'false', expanded: 'true', height: '240' });
  first.close();

  const later = openWindow();
  await vi.waitFor(() => expect(later.view.result.current.skillsState).toBe('not-served'));
  expect({
    skills: later.values().skills,
    expanded: later.values().expanded,
  }).toEqual({ skills: false, expanded: true });
});

test('a desktop window whose move onto this Mac failed moves the browser choices when the host next announces settings, even with the same answer', async () => {
  const { endpoint } = thisMac();
  let docked: { value: boolean; source: 'default' | 'chosen' } = {
    value: false,
    source: 'default',
  };
  const answer = () => ({
    settings: {
      'graph.urlNodesDocked': {
        ...docked,
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });
  const changes: unknown[] = [];
  endpoint.answerLocal('device.settings.get', answer);
  endpoint.answerLocal('device.settings.update', async (request) => {
    changes.push(await request.json());
    if (changes.length === 1) return failedDeviceSettingsReadResponse();
    docked = { value: true, source: 'chosen' };
    return answer();
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  localStorage.setItem('ok-graph-docked-url-nodes-v1', 'true');

  const first = openWindow();

  await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(1));
  expect(localStorage.getItem('ok-graph-docked-url-nodes-v1')).toBe('true');
  await vi.waitFor(() =>
    expect(endpoint.connections.some(({ state }) => state === 'open')).toBe(true),
  );

  endpoint.sendEvent('settings');

  await vi.waitFor(() => expect(localStorage.getItem('ok-graph-docked-url-nodes-v1')).toBeNull());
  await vi.waitFor(() => expect(first.values().docked).toBe(true));
  expect(changes).toEqual([
    { set: { 'graph.urlNodesDocked': true } },
    { set: { 'graph.urlNodesDocked': true } },
  ]);
  expect(warn).toHaveBeenCalledTimes(1);
});

test('a desktop window whose move onto this Mac fails after a fresh settings read landed mid-move moves the browser choices against that read without another announcement', async () => {
  const { endpoint } = thisMac();
  let docked: { value: boolean; source: 'default' | 'chosen' } = {
    value: false,
    source: 'default',
  };
  let announced = false;
  const answer = () => ({
    settings: {
      'graph.urlNodesDocked': {
        ...docked,
        capabilities: { change: { allowed: true, reasons: [] } },
      },
      ...(announced && {
        'graph.skillNodesFullscreen': {
          value: false,
          source: 'chosen' as const,
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      }),
    },
  });
  const changes: unknown[] = [];
  const firstChange = Promise.withResolvers<void>();
  endpoint.answerLocal('device.settings.get', answer);
  endpoint.answerLocal('device.settings.update', async (request) => {
    changes.push(await request.json());
    if (changes.length === 1) {
      await firstChange.promise;
      return failedDeviceSettingsReadResponse();
    }
    docked = { value: true, source: 'chosen' };
    return answer();
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  localStorage.setItem('ok-graph-docked-url-nodes-v1', 'true');

  const first = openWindow();

  await vi.waitFor(() => expect(changes).toHaveLength(1));
  await vi.waitFor(() =>
    expect(endpoint.connections.some(({ state }) => state === 'open')).toBe(true),
  );
  expect(first.values().skills).toBe(true);
  announced = true;
  endpoint.sendEvent('settings');
  await vi.waitFor(() => expect(first.values().skills).toBe(false));
  expect(warn).not.toHaveBeenCalled();

  firstChange.resolve();

  await vi.waitFor(() => expect(localStorage.getItem('ok-graph-docked-url-nodes-v1')).toBeNull());
  await vi.waitFor(() => expect(first.values().docked).toBe(true));
  expect(changes).toEqual([
    { set: { 'graph.urlNodesDocked': true } },
    { set: { 'graph.urlNodesDocked': true } },
  ]);
  expect(warn).toHaveBeenCalledTimes(1);
});

async function seeNotice(title: string, setting: string) {
  const shown = (await screen.findByText(title)).closest('[data-slot="notice-card"]');
  expect(shown?.textContent).toContain(setting);
}

test('a desktop window says which choice ran into a problem when this Mac fails the change', async () => {
  const { endpoint } = thisMac();
  endpoint.answerLocal('device.settings.update', () => failedDeviceSettingsReadResponse());
  const desktop = openWindow();
  await desktop.answered();

  act(() => desktop.view.result.current.docked[1](true));

  await seeNotice('There was a problem', 'Graph nodes');
  expect(deviceSettingsRequestMethods(endpoint)).toContain('PATCH');
});

test('a desktop window says which choice was not saved when this Mac cannot change it right now', async () => {
  const { endpoint } = thisMac();
  const answer = () => ({
    settings: {
      'skills.dockExpanded': {
        value: false,
        source: 'default' as const,
        capabilities: { change: { allowed: false, reasons: ['future_reason'] } },
      },
      'skills.dockHeight': {
        value: null,
        source: 'default' as const,
        capabilities: { change: { allowed: false, reasons: ['future_reason'] } },
      },
    },
  });
  endpoint.answerLocal('device.settings.get', answer);
  const desktop = openWindow();
  await desktop.answered();

  act(() => desktop.view.result.current.expanded[1](true));

  await seeNotice('Not saved', 'Skills Studio panel');
  expect(deviceSettingsRequestMethods(endpoint)).not.toContain('PATCH');
});

test('a browser window with no This Mac settings keeps its choices in browser storage', async () => {
  const { endpoint } = thisMac();
  localStorage.setItem('ok-graph-fullscreen-skill-nodes-v1', 'false');

  const browser = openWindow(BrowserDeviceSettingsHost);
  expect(browser.values()).toEqual({ docked: false, skills: false, expanded: false, height: null });

  act(() => {
    browser.view.result.current.docked[1](true);
    browser.view.result.current.skills[1](true);
    browser.view.result.current.height[1](200);
  });

  expect(browser.values()).toEqual({ docked: true, skills: true, expanded: false, height: 200 });
  expect({
    docked: localStorage.getItem('ok-graph-docked-url-nodes-v1'),
    skills: localStorage.getItem('ok-graph-fullscreen-skill-nodes-v1'),
    height: localStorage.getItem('ok-skills-dock-height-v1'),
  }).toEqual({ docked: 'true', skills: null, height: '200' });
  expect(deviceSettingsRequestMethods(endpoint)).toEqual([]);
});
