import { screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { resetPageAccountForTests } from '@/lib/page-account';
import {
  deviceSettingsRequestMethods,
  unreadableDeviceSettingsResponse,
} from '@/settings/root/device-settings-response.test-helper';
import { readSettingValue } from '@/settings/root/setting-reader';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  answerDesktopAccount,
  openDesktopWindow,
} from './desktop-window/desktop-window.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

const path = '/~/account/local-diagnostics';
const label = 'Record diagnostics on this computer';

afterEach(() => {
  cleanupCloudWeb();
  resetPageAccountForTests();
});

test.each([true, false])(
  'a desktop user can change Diagnostics with signed-in state %s',
  async (signedIn) => {
    const opened = await openDesktopWindow({
      windowKind: 'main',
      startAddress: '/~/account/hotkeys',
      members: { platform: 'darwin' },
      prepare: (endpoint) => answerDesktopAccount(endpoint, () => signedIn),
    });
    await userEvent.click(
      page.getByRole('list', { name: 'This Mac' }).getByRole('link', { name: 'Diagnostics' }),
    );
    await opened.shownAt(path);
    const toggle = await screen.findByRole('switch', { name: label });
    expect(toggle).toBeChecked();
    await userEvent.click(toggle);
    await vi.waitFor(() => expect(toggle).not.toBeChecked());
    expect(await readSettingValue('diagnostics.record', null, new AbortController().signal)).toBe(
      false,
    );
  },
);

test('the browser redirects the desktop Diagnostics address', async () => {
  const opened = renderCloudWebAt(path, {});
  await opened.shownAt('/~/account');
  expect(await screen.findByRole('heading', { name: 'Appearance and editing' })).toBeVisible();
});

test('a refused Diagnostics change restores On and tells the person it was not saved', async () => {
  const { endpoint } = await openDesktopWindow({
    windowKind: 'main',
    startAddress: path,
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      endpoint.answerLocal('device.settings.update', () =>
        unreadableDeviceSettingsResponse('The diagnostics group is not a mapping.'),
      );
    },
  });
  const toggle = await screen.findByRole('switch', { name: label });
  await userEvent.click(toggle);
  await vi.waitFor(() => {
    expect(screen.getAllByText('Not saved').some((el) => el.checkVisibility())).toBe(true);
    expect(toggle).toBeChecked();
  });
  expect(deviceSettingsRequestMethods(endpoint).slice(-2)).toEqual(['PATCH', 'GET']);
});
