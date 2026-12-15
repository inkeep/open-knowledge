import {
  LOCAL_DEVICE_BRAIN_SETTINGS_PATH,
  LOCAL_DEVICE_SETTINGS_PATH,
} from '@inkeep/openknowledge-core/local-api';
import { defineSetting } from '@inkeep/openknowledge-core/settings';
import { z } from 'zod';
import type { PageSession } from './page-stand-in.test-helper.ts';

export const DEVICE_SETTING = defineSetting({
  name: 'appearance.deviceContrast',
  per: ['device'],
  schema: z.boolean(),
  default: false,
  description: 'A device setting in the same group as personal appearance settings.',
});

export async function deviceRequest(page: PageSession, change?: unknown) {
  const answer = await page.request({
    path: LOCAL_DEVICE_SETTINGS_PATH,
    ...(change === undefined ? {} : { method: 'PATCH', body: JSON.stringify(change) }),
  });
  return { status: answer.status, json: JSON.parse(answer.body) as unknown };
}

export const BRAIN_SETTING = defineSetting({
  name: 'example.enabled',
  per: ['device', 'brain'],
  schema: z.boolean(),
  default: false,
  description: 'Whether the example is enabled for this brain on this computer.',
});

export const LOCAL_KEY = 'local/brn_01jcx3r7m8e9fq2v5w6yz0abcd';
export const CLOUD_KEY = 'https%3A%2F%2Fapp.example/b/brn_01jcx3r7m8e9fq2v5w6yz0abcd';

export async function brainSettingsRequest(page: PageSession, key: string, change?: unknown) {
  const answer = await page.request({
    path: LOCAL_DEVICE_BRAIN_SETTINGS_PATH.replace('{brainKey}', encodeURIComponent(key)),
    ...(change === undefined ? {} : { method: 'PATCH', body: JSON.stringify(change) }),
  });
  return { status: answer.status, json: JSON.parse(answer.body) as unknown };
}
