import { act, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { OkStateSnapshot } from '@/lib/desktop-bridge-types';
import {
  deviceSettingsRequestMethods,
  failedDeviceSettingsReadResponse,
  unreadableDeviceSettingsResponse,
} from '@/settings/root/device-settings-response.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  answerDesktopAccount,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

vi.mock('@inkeep/openknowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => null,
}));

const path = '/~/account/about';
const label = 'About & updates';
const about = {
  productName: 'OpenKnowledge Cloud',
  version: '0.89.7-cloud.14000',
  releaseNotesUrl: 'https://example.test/notes',
  updateChecks: 'available',
} as const;

afterEach(cleanupCloudWeb);

test.each([true, false])(
  'the device group opens About & updates with signed-in state %s',
  async (signedIn) => {
    const opened = await act(() =>
      openDesktopWindow({
        windowKind: 'main',
        startAddress: '/~/account/hotkeys',
        members: { platform: 'darwin' },
        prepare: (endpoint) => answerDesktopAccount(endpoint, () => signedIn),
        answers: { stateQuery: () => ({ schemaIncompatibility: null, about }) },
      }),
    );
    const group = await screen.findByRole('list', { name: 'This Mac' });
    await userEvent.click(within(group).getByRole('link', { name: label }));
    await opened.shownAt(path);
    expect(await screen.findByRole('heading', { level: 1, name: label })).toBeVisible();
    expect(await screen.findByText('v0.89.7-cloud.14000')).toBeVisible();
  },
);

const switchLabel = 'Download and install updates automatically';
type Options = Parameters<typeof openDesktopWindow>[0];
function openAbout(options: Partial<Options> = {}) {
  return openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    ...options,
    members: { appVersion: about.version, ...options.members },
    answers: {
      stateQuery: () => ({ schemaIncompatibility: null, about }),
      ...options.answers,
    },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      options.prepare?.(endpoint);
    },
  });
}
const toggle = () => screen.findByRole('switch', { name: switchLabel });
const check = () => screen.findByRole('button', { name: 'Check for updates' });

test('Cloud web redirects a direct device About address', async () => {
  const opened = renderCloudWebAt(path, {});
  await opened.shownAt('/~/account');
  expect(
    await screen.findByRole('heading', { level: 1, name: 'Appearance and editing' }),
  ).toBeVisible();
  expect(screen.queryByRole('link', { name: label })).toBeNull();
});

test('a main window receiving the native About address opens the routed page', async () => {
  const opened = await openAbout({ startTarget: { kind: 'settings', section: 'about' } });
  await opened.shownAt(path);
  expect(await screen.findByRole('heading', { name: label, level: 1 })).toBeVisible();
});

test('a signed-out main window can open About at its direct address', async () => {
  const opened = await openAbout();
  await opened.shownAt(path);
  expect(await toggle()).toBeChecked();
});

test.each([
  ['automatic', 'manual'],
  ['manual', 'automatic'],
] as const)('the switch sends the named device change from %s to %s', async (from, to) => {
  const received = Promise.withResolvers<unknown>();
  const opened = await openAbout({
    prepare(endpoint) {
      endpoint.answerLocal('device.settings.get', () => ({
        settings: {
          'updates.mode': {
            value: from,
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      }));
      endpoint.answerLocal('device.settings.update', async (request) => {
        received.resolve(await request.json());
        return {
          settings: {
            'updates.mode': {
              value: to,
              source: 'chosen',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          },
        };
      });
    },
  });
  await opened.shownAt(path);
  const control = await toggle();
  expect(control.getAttribute('aria-checked')).toBe(String(from === 'automatic'));
  control.focus();
  await userEvent.keyboard(' ');
  expect(await received.promise).toEqual({ set: { 'updates.mode': to } });
  await vi.waitFor(() =>
    expect(control.getAttribute('aria-checked')).toBe(String(to === 'automatic')),
  );
  expect(control).toHaveFocus();
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="settings-saved-check"][data-shown]')).not.toBeNull(),
  );
});

test('a refused device write restores the answered switch and shows Not saved', async () => {
  const held = Promise.withResolvers<Response>();
  const { endpoint } = await openAbout({
    prepare(endpoint) {
      endpoint.answerLocal('device.settings.update', () => held.promise);
    },
  });
  const control = await toggle();
  expect(control).toBeChecked();
  await userEvent.click(control);
  expect(control).not.toBeChecked();
  held.resolve(unreadableDeviceSettingsResponse('Settings file cannot be read.'));
  await vi.waitFor(() => expect(control).toBeChecked());
  expect((await screen.findAllByText('Not saved')).some((el) => el.checkVisibility())).toBe(true);
  expect(deviceSettingsRequestMethods(endpoint).slice(-2)).toEqual(['PATCH', 'GET']);
});

test('while About is pending the page shows the version fallback and withholds the switch', async () => {
  const held = Promise.withResolvers<OkStateSnapshot>();
  await openAbout({ answers: { stateQuery: () => held.promise } });
  expect(await screen.findByText(`v${about.version}`)).toBeVisible();
  expect(screen.queryByRole('switch', { name: switchLabel })).toBeNull();
  held.resolve({ schemaIncompatibility: null, about });
  expect(await toggle()).toBeChecked();
});

test('an unavailable updater says automatic updates are not available', async () => {
  await openAbout({
    answers: {
      stateQuery: () => ({
        schemaIncompatibility: null,
        about: { ...about, updateChecks: 'unavailable' },
      }),
    },
  });
  expect(await check()).toBeDisabled();
  expect(screen.getByText('Automatic updates are not available right now')).toBeVisible();
  expect(screen.queryByRole('switch', { name: switchLabel })).toBeNull();
});

test('an omitted device entry leaves Check available', async () => {
  await openAbout({
    prepare: (endpoint) => endpoint.answerLocal('device.settings.get', () => ({ settings: {} })),
  });
  expect(await check()).toBeEnabled();
  expect(screen.queryByRole('switch', { name: switchLabel })).toBeNull();
});

test('an unreadable device file explains the pause and allows Check', async () => {
  const opened = await openAbout({
    prepare: (endpoint) =>
      endpoint.answerLocal('device.settings.get', () => ({
        settings: {
          'updates.mode': {
            value: 'automatic',
            source: 'unreadable',
            capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
          },
        },
        unreadable: { file: 'settings.yml', message: 'Invalid YAML', line: null, column: null },
      })),
    answers: { checkNow: () => {} },
  });
  expect(await screen.findByText('settings.yml')).toBeVisible();
  const row = await screen.findByRole('group', { name: switchLabel });
  expect(within(row).getByText('On')).toBeVisible();
  expect(
    within(row).getByText(
      "Automatic updates are paused until this device's settings file can be read.",
    ),
  ).toBeVisible();
  const button = await check();
  await userEvent.click(button);
  expect(opened.bridge.requests.checkNow).toBe(1);
  expect(button).toBeEnabled();
});

test('a rejected invocation shows the error beside Check', async () => {
  await openAbout({
    answers: {
      checkNow: async () => {
        throw new Error('IPC channel closed');
      },
    },
  });
  const button = await check();
  await userEvent.click(button);
  const error = await screen.findByRole('alert');
  expect(error).toHaveTextContent('Something went wrong. Please try again.');
  expect(button).toHaveAccessibleDescription('Something went wrong. Please try again.');
});

test('only native phases mark Check busy and the button keeps focus through settlement', async () => {
  const opened = await openAbout({ answers: { checkNow: async () => {} } });
  const button = await check();
  await userEvent.click(button);
  expect(opened.bridge.requests.checkNow).toBe(1);
  expect(button).toHaveTextContent('Check for updates');
  expect(document.querySelector('[data-slot="settings-saved-check"][data-shown]')).toBeNull();
  act(() => opened.bridge.updateEvents.manualCheck({ phase: 'started' }));
  expect(button).toHaveAccessibleName('Checking for updates');
  expect(button).toHaveAttribute('aria-disabled', 'true');
  expect(button).toHaveFocus();
  act(() => opened.bridge.updateEvents.manualCheck({ phase: 'settled' }));
  expect(button).toHaveAccessibleName('Check for updates');
  expect(button).toHaveFocus();
});

test('Release notes opens the URL from the installed build', async () => {
  const opened = await openAbout({ answers: { openExternal: async () => {} } });
  await userEvent.click(await screen.findByRole('link', { name: 'Release notes' }));
  expect(opened.bridge.requests.openExternal).toEqual([about.releaseNotesUrl]);
});

test('a held settings read leaves Check and release notes usable', async () => {
  const received = Promise.withResolvers<Response>();
  await openAbout({
    prepare: (endpoint) => endpoint.answerLocal('device.settings.get', () => received.promise),
  });
  expect(await check()).toBeEnabled();
  expect(screen.getByRole('link', { name: 'Release notes' })).toBeVisible();
  expect(screen.queryByRole('switch', { name: switchLabel })).toBeNull();
  received.resolve(
    Response.json({
      settings: {
        'updates.mode': {
          value: 'automatic',
          source: 'default',
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    }),
  );
  expect(await toggle()).toBeChecked();
});

test('losing device contact keeps the received value and removes editing', async () => {
  const opened = await openAbout({
    prepare: (endpoint) =>
      endpoint.answerLocal('device.settings.get', () => ({
        settings: {
          'updates.mode': {
            value: 'manual',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      })),
  });
  expect(await toggle()).not.toBeChecked();
  act(() => opened.endpoint.becomeUnavailable());
  const row = await screen.findByRole('group', { name: switchLabel });
  expect(within(row).getByText('Off')).toBeVisible();
  expect(await check()).toBeEnabled();
});

test('the version shortcut in Help opens the real About page', async () => {
  const opened = await openAbout({ startAddress: '/~/account/hotkeys' });
  await userEvent.click(await screen.findByRole('button', { name: 'Resources' }));
  await userEvent.click(
    await screen.findByRole('button', { name: `v${about.version} About & updates` }),
  );
  await opened.shownAt(path);
  expect(await toggle()).toBeChecked();
});

test('retrying a failed first settings read restores editing without disabling Check', async () => {
  let readFails = true;
  await openAbout({
    prepare(endpoint) {
      endpoint.answerLocal('device.settings.get', () =>
        readFails
          ? failedDeviceSettingsReadResponse()
          : {
              settings: {
                'updates.mode': {
                  value: 'manual',
                  source: 'chosen',
                  capabilities: { change: { allowed: true, reasons: [] } },
                },
              },
            },
      );
    },
  });
  expect(await screen.findByText("This section couldn't be loaded.")).toBeVisible();
  expect(await check()).toBeEnabled();
  readFails = false;
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await toggle()).not.toBeChecked();
});

test('Try again restores the update switch after a reachable device refresh fails', async () => {
  const opened = await openAbout({
    prepare: (endpoint) =>
      endpoint.answerLocal('device.settings.get', () => ({
        settings: {
          'updates.mode': {
            value: 'manual',
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      })),
  });
  expect(await toggle()).not.toBeChecked();
  await vi.waitFor(() =>
    expect(opened.endpoint.connections.some((connection) => connection.state === 'open')).toBe(
      true,
    ),
  );
  opened.endpoint.answerLocal('device.settings.get', failedDeviceSettingsReadResponse);
  act(() => opened.endpoint.sendEvent('settings'));
  const row = await screen.findByRole('group', { name: switchLabel });
  expect(within(row).getByText('Off')).toBeVisible();
  expect(screen.queryByRole('switch', { name: switchLabel })).toBeNull();
  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(screen.getByRole('alert')).toHaveTextContent("This section couldn't be loaded.");
  expect(await check()).toBeEnabled();
  opened.endpoint.answerLocal('device.settings.get', () => ({
    settings: {
      'updates.mode': {
        value: 'automatic',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  }));
  await userEvent.click(retry);
  expect(await toggle()).toBeChecked();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

test('resetting an unusable update choice sends a named reset and keeps the default in effect', async () => {
  const received = Promise.withResolvers<unknown>();
  await openAbout({
    prepare(endpoint) {
      endpoint.answerLocal('device.settings.get', () => ({
        settings: {
          'updates.mode': {
            value: 'automatic',
            source: 'unusable',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      }));
      endpoint.answerLocal('device.settings.update', async (request) => {
        received.resolve(await request.json());
        return {
          settings: {
            'updates.mode': {
              value: 'automatic',
              source: 'default',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          },
        };
      });
    },
  });
  const control = await toggle();
  expect(control).toBeChecked();
  const reset = await screen.findByRole('button', { name: 'Reset to default ' + switchLabel });
  await userEvent.click(reset);
  expect(await received.promise).toEqual({ reset: ['updates.mode'] });
  await vi.waitFor(() => expect(reset).not.toBeInTheDocument());
  expect(control).toBeChecked();
});
