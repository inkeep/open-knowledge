import { act, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { resetPageAccountForTests } from '@/lib/page-account';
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

const path = '/~/account/spelling';

afterEach(() => {
  cleanupCloudWeb();
  resetPageAccountForTests();
});

test.each([true, false])('Spelling opens on this Mac with signed-in state %s', async (signedIn) => {
  const opened = await act(() =>
    openDesktopWindow({
      windowKind: 'main',
      startAddress: '/~/account/hotkeys',
      members: { platform: 'darwin' },
      prepare: (endpoint) => answerDesktopAccount(endpoint, () => signedIn),
    }),
  );
  const device = await screen.findByRole('list', { name: 'This Mac' });
  await userEvent.click(within(device).getByRole('link', { name: 'Spelling' }));
  await opened.shownAt(path);
  expect(await screen.findByRole('switch', { name: 'Check spelling while typing' })).toBeChecked();
  expect(screen.queryByRole('combobox', { name: 'Spelling languages' })).toBeNull();
});

test('the web Spelling address returns to Appearance and editing', async () => {
  const opened = renderCloudWebAt(path, {});
  await opened.shownAt('/~/account');
  expect(await screen.findByRole('heading', { name: 'Appearance and editing' })).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Spelling' })).toBeNull();
});

test('a native Spelling request opens the device page', async () => {
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'settings', section: 'spelling' },
    prepare: (endpoint) => answerDesktopAccount(endpoint, () => false),
  });
  await opened.shownAt(path);
  expect(await screen.findByRole('heading', { level: 1, name: 'Spelling' })).toBeVisible();
});

async function openLanguagePicker(
  answer: Awaited<ReturnType<NonNullable<Window['okDesktop']>['spellcheck']['languages']>>,
  prepare?: Parameters<typeof openDesktopWindow>[0]['prepare'],
) {
  return openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    members: {
      platform: 'linux',
      spellcheck: {
        languages: async () => answer,
        onChanged: () => () => {},
        onChangeProblem: () => () => {},
        toggle: async () => {
          throw new Error('The page writes the named setting.');
        },
      },
    },
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      prepare?.(endpoint);
    },
  });
}

test('a second proofing language can be found by name and added without dropping the system language', async () => {
  const opened = await openLanguagePicker({
    kind: 'spelling-languages-query',
    ok: true,
    state: { available: ['en-US', 'vi'], defaults: ['en-US'] },
  });
  const input = await screen.findByRole('combobox', { name: 'Spelling languages' });
  await userEvent.click(input);
  await userEvent.fill(input, 'Vietnamese');
  await userEvent.click(await screen.findByRole('option', { name: /Vietnamese/ }));
  await expect
    .poll(
      () =>
        opened.endpoint.requests.filter(
          (r) => r.method === 'PATCH' && r.url.pathname === '/v1/local/device/settings',
        ).length,
    )
    .toBe(1);
  expect(await screen.findByRole('button', { name: 'Remove Vietnamese' })).toBeVisible();
  expect(
    screen.getByRole('button', { name: /Remove American English|Remove English/ }),
  ).toBeVisible();
});

test('reset removes the named language choice and leaves the system chip in the picker', async () => {
  const changes: unknown[] = [];
  const opened = await openLanguagePicker(
    {
      kind: 'spelling-languages-query',
      ok: true,
      state: { available: ['en-US', 'vi'], defaults: ['en-US'] },
    },
    (endpoint) => {
      const fetch = endpoint.inputs.fetch;
      vi.spyOn(endpoint.inputs, 'fetch').mockImplementation(async (url, init) => {
        if (init.method === 'PATCH' && new URL(url).pathname === '/v1/local/device/settings') {
          changes.push(await new Request(url, init).clone().json());
        }
        return fetch(url, init);
      });
    },
  );
  const input = await screen.findByRole('combobox', { name: 'Spelling languages' });
  await userEvent.click(input);
  await userEvent.click(await screen.findByRole('option', { name: /Vietnamese/ }));
  await userEvent.keyboard('{Escape}');
  const reset = await screen.findByRole('button', { name: 'Reset Spelling languages to default' });
  reset.focus();
  await userEvent.keyboard('{Enter}');
  const region = await screen.findByRole('region', { name: 'Spelling' });
  await expect
    .poll(() =>
      within(region)
        .getAllByText(/American English|English \(United States\)/)
        .some((chip) => chip.checkVisibility()),
    )
    .toBe(true);
  await expect
    .poll(() => within(region).queryAllByRole('button', { name: /^Remove / }).length)
    .toBe(0);
  await expect
    .poll(
      () =>
        opened.endpoint.requests.filter(
          (r) => r.method === 'PATCH' && r.url.pathname === '/v1/local/device/settings',
        ).length,
    )
    .toBe(2);
  expect(changes[1]).toEqual({ reset: ['spelling.languages'] });
  await expect.poll(() => reset.getAttribute('aria-disabled')).toBe('true');
  expect(reset).toHaveFocus();
});

test.each([
  [
    { kind: 'spelling-languages-query', ok: false, reason: 'engine-error' },
    "Couldn't read the spelling languages.",
  ],
  [
    { kind: 'spelling-languages-query', ok: true, state: { available: [], defaults: ['en-US'] } },
    'No spelling languages are available.',
  ],
] as const)(
  'native metadata reports %s independently of the device switch',
  async (answer, message) => {
    await openLanguagePicker(answer);
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByRole('switch', { name: 'Check spelling while typing' })).toBeEnabled();
  },
);

test('a refused checking change restores the confirmed choice and reports it on the row', async () => {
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
  const toggle = await screen.findByRole('switch', { name: 'Check spelling while typing' });
  await userEvent.click(toggle);
  expect(await received.promise).toEqual({ set: { 'spelling.checkWhileTyping': false } });
  expect(toggle).not.toBeChecked();
  held.resolve(unreadableDeviceSettingsResponse('Settings file cannot be read.'));
  await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('true');
  expect(
    (await screen.findAllByText('Not saved')).some((element) => element.checkVisibility()),
  ).toBe(true);
  expect(deviceSettingsRequestMethods(endpoint).slice(-2)).toEqual(['PATCH', 'GET']);
});

test('removing one chosen language keeps the other as the explicit device choice', async () => {
  const received = Promise.withResolvers<unknown>();
  const opened = await openLanguagePicker(
    {
      kind: 'spelling-languages-query',
      ok: true,
      state: { available: ['en-US', 'vi'], defaults: ['en-US'] },
    },
    (endpoint) => {
      const answer = (value: string[]) =>
        Response.json({
          settings: {
            'spelling.languages': {
              value,
              source: 'chosen',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          },
        });
      endpoint.answerLocal('device.settings.get', () => answer(['en-US', 'vi']));
      endpoint.answerLocal('device.settings.update', async (request) => {
        received.resolve(await request.json());
        return answer(['en-US']);
      });
    },
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Remove Vietnamese' }));
  expect(await received.promise).toEqual({ set: { 'spelling.languages': ['en-US'] } });
  await expect.poll(() => screen.queryByRole('button', { name: /^Remove / })).toBeNull();
  const input = screen.getByRole('combobox', { name: 'Spelling languages' });
  input.focus();
  await userEvent.keyboard('{Backspace}');
  expect(opened.endpoint.requests.filter((request) => request.method === 'PATCH')).toHaveLength(1);
});

test('a malformed spelling group explains the unused language value and reports a refused reset', async () => {
  const { endpoint } = await openLanguagePicker(
    {
      kind: 'spelling-languages-query',
      ok: true,
      state: { available: ['en-US'], defaults: ['en-US'] },
    },
    (endpoint) => {
      endpoint.answerLocal('device.settings.get', () =>
        Response.json({
          settings: {
            'spelling.checkWhileTyping': {
              value: true,
              source: 'unusable',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
            'spelling.languages': {
              value: [],
              source: 'unusable',
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          },
        }),
      );
      endpoint.answerLocal('device.settings.update', () =>
        unreadableDeviceSettingsResponse('Fix the spelling group in settings.yml.'),
      );
    },
  );
  const row = await screen.findByTestId('settings-spellcheck-languages-row');
  expect(
    await within(row).findByText("The saved value can't be used, so the default is in effect."),
  ).toBeVisible();
  expect(
    await within(row).findByRole('combobox', { name: 'Spelling languages' }),
  ).toHaveAccessibleDescription(/The saved value can't be used, so the default is in effect\./);
  await userEvent.click(
    await within(row).findByRole('button', { name: 'Reset Spelling languages to default' }),
  );
  expect(await within(row).findByText('Not saved')).toBeVisible();
  expect(within(row).getByRole('combobox', { name: 'Spelling languages' })).toBeVisible();
  expect(deviceSettingsRequestMethods(endpoint).slice(-2)).toEqual(['PATCH', 'GET']);
});

test('a failed first device read can be retried from Spelling', async () => {
  let readFails = true;
  await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      endpoint.answerLocal('device.settings.get', () =>
        readFails
          ? failedDeviceSettingsReadResponse()
          : Response.json({
              settings: {
                'spelling.checkWhileTyping': {
                  value: false,
                  source: 'chosen',
                  capabilities: { change: { allowed: true, reasons: [] } },
                },
              },
            }),
      );
    },
  });
  const retry = await screen.findByRole('button', { name: 'Try again' });
  expect(screen.queryByRole('switch')).toBeNull();
  readFails = false;
  await userEvent.click(retry);
  const toggle = await screen.findByRole('switch', { name: 'Check spelling while typing' });
  expect(toggle).not.toBeChecked();
  expect(toggle).toBeEnabled();
});

test('an unreadable device file names the file once and shows read-only spelling rows', async () => {
  await openLanguagePicker(
    {
      kind: 'spelling-languages-query',
      ok: true,
      state: { available: ['en-US'], defaults: ['en-US'] },
    },
    (endpoint) =>
      endpoint.answerLocal('device.settings.get', () =>
        Response.json({
          settings: {
            'spelling.checkWhileTyping': {
              value: true,
              source: 'unreadable',
              capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
            },
            'spelling.languages': {
              value: [],
              source: 'unreadable',
              capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
            },
          },
          unreadable: { file: 'settings.yml', message: 'Invalid YAML', line: 2, column: 3 },
        }),
      ),
  );
  const section = within(await screen.findByRole('region', { name: 'Spelling' }));
  expect(await section.findByText('settings.yml')).toBeVisible();
  expect(await section.findByText('On')).toBeVisible();
  expect(await section.findByText(/American English|English \(United States\)/)).toBeVisible();
  expect(section.queryByRole('combobox')).toBeNull();
  expect(section.queryByRole('switch')).toBeNull();
  expect(
    section.queryByText("The saved value can't be used, so the default is in effect."),
  ).toBeNull();
});

test('resetting an unusable spelling language from the keyboard focuses the languages input', async () => {
  const received = Promise.withResolvers<unknown>();
  let source: 'unusable' | 'default' = 'unusable';
  const answer = () =>
    Response.json({
      settings: {
        'spelling.languages': {
          value: [],
          source,
          capabilities: { change: { allowed: true, reasons: [] } },
        },
      },
    });
  await openLanguagePicker(
    {
      kind: 'spelling-languages-query',
      ok: true,
      state: { available: ['en-US'], defaults: ['en-US'] },
    },
    (endpoint) => {
      endpoint.answerLocal('device.settings.get', answer);
      endpoint.answerLocal('device.settings.update', async (request) => {
        received.resolve(await request.json());
        source = 'default';
        return answer();
      });
    },
  );
  await screen.findByRole('combobox', { name: 'Spelling languages' });
  const reset = screen.getByRole('button', { name: 'Reset to default Spelling languages' });
  reset.focus();
  expect(reset).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  expect(await received.promise).toEqual({ reset: ['spelling.languages'] });
  await expect.poll(() => reset.isConnected).toBe(false);
  expect(screen.getByRole('combobox', { name: 'Spelling languages' })).toHaveFocus();
});
