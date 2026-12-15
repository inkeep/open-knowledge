import {
  CloudBrainIdentitySchema,
  DeviceBrainIdentitySchema,
} from '@inkeep/openknowledge-core/names';
import { expect, onTestFinished, test } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { endAccountSession } from '@/lib/data/resource';
import { installSettingsApi, SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { connectThroughSettingsFake } from '@/lib/data/settings-section-harness.test-helper';
import { brainSettingsReadOptions } from './brain-settings';
import type { BrainSettingsPlace } from './settings-root';

const CLOUD_BRAIN = {
  brain: CloudBrainIdentitySchema.parse({
    host: 'cloud',
    server: location.origin,
    brainId: '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c',
  }),
  accountId: SETTINGS_API_ACCOUNT.userId,
  connect: connectThroughSettingsFake,
} satisfies BrainSettingsPlace;

const DEVICE_BRAIN = {
  brain: DeviceBrainIdentitySchema.parse({
    host: 'device',
    brainId: '1a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c',
  }),
  connect: connectThroughSettingsFake,
} satisfies BrainSettingsPlace;

test('ending the account session drops a Cloud brain’s cached settings and keeps a device brain’s', async () => {
  const fake = installSettingsApi({
    brainSettings: {
      [CLOUD_BRAIN.brain.brainId]: { stored: { 'validation.links': 'on' } },
      local: { stored: { 'validation.links': 'off' } },
    },
  });
  onTestFinished(() => {
    queryClient.clear();
    fake.uninstall();
  });
  const cloud = brainSettingsReadOptions(CLOUD_BRAIN);
  const device = brainSettingsReadOptions(DEVICE_BRAIN);
  const cloudRead = await queryClient.query(cloud);
  const deviceRead = await queryClient.query(device);
  expect(queryClient.getQueryData(cloud.queryKey)).toBe(cloudRead);

  await endAccountSession();

  expect(queryClient.getQueryData(cloud.queryKey)).toBeUndefined();
  expect(queryClient.getQueryData(device.queryKey)).toBe(deviceRead);
});
