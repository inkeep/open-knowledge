import { DeviceBrainIdentitySchema } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import {
  answerDesktopAccount,
  openDesktopWindow,
} from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { openShell } from '@/cloud-web/shell-data.settings-session.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { brainSettingsReadOptions } from './brain-settings';
import { heldSettingEntry, readSettingValue } from './setting-reader';

afterEach(() => {
  cleanup();
  startPageSessionAfresh();
});

test('an imperative reader uses the mounted account for both its held entry and a fresh answer', async () => {
  const { fake, mountRoot } = openShell(null);
  const name = 'appearance.theme';
  await fake.changeAccountSettings({ [name]: 'light' });
  mountRoot();
  await vi.waitFor(() =>
    expect(heldSettingEntry(name, null)).toEqual({
      value: 'light',
      source: 'chosen',
      capabilities: { change: { allowed: true, reasons: [] } },
    }),
  );
  await fake.changeAccountSettings({ [name]: 'dark' });
  const readCount = () =>
    fake.requests.filter(({ operation }) => operation === 'me.settings.get').length;
  expect(readCount()).toBe(1);
  await expect(readSettingValue(name, null, new AbortController().signal)).resolves.toBe('dark');
  expect(readCount()).toBe(2);
});

test('a fresh account read with no mounted place rejects instead of returning the default', async () => {
  startPageSessionAfresh();
  await expect(
    readSettingValue('appearance.theme', null, new AbortController().signal),
  ).rejects.toThrow('appearance.theme');
});

test('a fresh brain read without a brain reports the unavailable setting', async () => {
  await expect(
    readSettingValue('validation.links', null, new AbortController().signal),
  ).rejects.toThrow('validation.links');
});

test('an imperative reader finds the entry the root holds for the local brain it was given', () => {
  const brain = DeviceBrainIdentitySchema.parse({
    host: 'device',
    brainId: '0195ca00-0000-7000-8000-0000000000d1',
  });
  const name = 'validation.links';
  const entry = {
    value: 'off',
    source: 'chosen',
    capabilities: { change: { allowed: true, reasons: [] } },
  } as const;
  const key = brainSettingsReadOptions({
    brain,
    connect: () => Promise.reject(new Error('The held reader opened a connection.')),
  }).queryKey;
  queryClient.setQueryData(key, { settings: { [name]: entry } });
  expect(heldSettingEntry(name, { kind: 'local', brain, server: location.origin })).toEqual(entry);
});

test('the desktop root holds the device answer and an imperative fresh read requests it once', async () => {
  const name = 'slides.enabled';
  let value = true;
  let reads = 0;
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: '/~/account/hotkeys',
    prepare(endpoint) {
      answerDesktopAccount(endpoint, () => false);
      endpoint.answerLocal('device.settings.get', () => {
        reads += 1;
        return {
          settings: {
            [name]: {
              source: 'chosen',
              value,
              capabilities: { change: { allowed: true, reasons: [] } },
            },
          },
        };
      });
    },
  });
  await opened.shownAt('/~/account/hotkeys');
  await vi.waitFor(() => expect(heldSettingEntry(name, null)?.value).toBe(true));
  expect(reads).toBe(1);
  value = false;
  await expect(readSettingValue(name, null, new AbortController().signal)).resolves.toBe(false);
  expect(reads).toBe(2);
});

test('a fresh device read rejects when this window has no mounted device place', async () => {
  await expect(
    readSettingValue('slides.enabled', null, new AbortController().signal),
  ).rejects.toThrow('No place in this window serves slides.enabled.');
});
