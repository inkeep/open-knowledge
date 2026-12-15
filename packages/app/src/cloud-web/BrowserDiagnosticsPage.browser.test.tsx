import { screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page as browserPage, userEvent } from 'vitest/browser';
import { createQueryClient } from '@/lib/data/query-client';
import { createBrowserDeviceSettings } from '@/settings/root/browser-device-settings';
import { heldSettingEntry, readSettingValue } from '@/settings/root/setting-reader';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

afterEach(cleanupCloudWeb);

test('turning off recording on the browser Diagnostics page saves the named device choice', async () => {
  const path = '/~/account/diagnostics';
  const page = renderCloudWebAt(path, {});
  await page.shownAt(path);
  const toggle = await screen.findByRole('switch', { name: 'Record detailed diagnostics' });
  expect(toggle).toBeChecked();
  await browserPage.getByRole('switch', { name: 'Record detailed diagnostics' }).click();
  await expect
    .poll(() => heldSettingEntry('diagnostics.record', null))
    .toMatchObject({
      value: false,
      source: 'chosen',
    });
  await expect(
    readSettingValue('diagnostics.record', null, new AbortController().signal),
  ).resolves.toBe(false);
});

test('an explicit On survives another visit as a choice', async () => {
  const path = '/~/account/diagnostics';
  const opened = renderCloudWebAt(path, {});
  await opened.shownAt(path);
  await screen.findByRole('switch', { name: 'Record detailed diagnostics' });
  expect(heldSettingEntry('diagnostics.record', null)?.source).toBe('default');
  await browserPage.getByRole('switch', { name: 'Record detailed diagnostics' }).click();
  await expect.poll(() => heldSettingEntry('diagnostics.record', null)?.value).toBe(false);
  await browserPage.getByRole('switch', { name: 'Record detailed diagnostics' }).click();
  await expect
    .poll(() => heldSettingEntry('diagnostics.record', null))
    .toMatchObject({ value: true, source: 'chosen' });
  const newPage = createBrowserDeviceSettings(createQueryClient());
  expect((await newPage.place.client.read()).settings['diagnostics.record']).toMatchObject({
    value: true,
    source: 'chosen',
  });
});

test('reset repairs an unusable browser choice and leaves other device names unserved', async () => {
  const key = 'ok-device-setting-diagnostics.record';
  localStorage.setItem(key, '"no"');
  const path = '/~/account/diagnostics';
  const opened = renderCloudWebAt(path, {});
  await opened.shownAt(path);
  expect(await screen.findByRole('switch', { name: 'Record detailed diagnostics' })).toBeChecked();
  expect(heldSettingEntry('slides.enabled', null)).toBeUndefined();
  expect(heldSettingEntry('diagnostics.record', null)?.source).toBe('unusable');
  expect(localStorage.getItem(key)).toBe('"no"');
  const reset = await screen.findByRole('button', {
    name: 'Reset to default Record detailed diagnostics',
  });
  reset.focus();
  expect(reset).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => heldSettingEntry('diagnostics.record', null)?.source).toBe('default');
  expect(localStorage.getItem(key)).toBeNull();
  await expect.poll(() => reset.isConnected).toBe(false);
  expect(screen.getByRole('switch', { name: 'Record detailed diagnostics' })).toHaveFocus();
});
