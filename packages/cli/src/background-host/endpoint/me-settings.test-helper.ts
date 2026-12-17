import {
  LOCAL_ENDPOINT_EVENT_TYPES,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_STATE_HEADER,
  LOCAL_ME_SETTINGS_PATH,
  type LocalMySettings,
  LocalMySettingsSchema,
} from '@inkeep/openknowledge-core/local-api';
import type { LocalEndpointValue } from '@inkeep/openknowledge-core/server';
import type WebSocket from 'ws';
import type { LocalEndpointDeviceSettings } from './device-settings.ts';
import type { LocalEndpointMySettings } from './me-settings.ts';
import {
  openPageSocket,
  type PageSession,
  type StandInAnswer,
} from './page-stand-in.test-helper.ts';

export const NO_DEVICE_SETTINGS_CALLS: LocalEndpointDeviceSettings = {
  validateChange: () => {
    throw new Error('this test does not validate changes to settings kept on this device');
  },
  read: async () => {
    throw new Error('this test does not read settings kept on this device');
  },
  change: async () => {
    throw new Error('this test does not change settings kept on this device');
  },
};

export const NO_SETTINGS_CALLS: LocalEndpointMySettings = {
  read: async () => {
    throw new Error('this test does not read your settings');
  },
  change: async () => {
    throw new Error('this test does not change your settings');
  },
  listThemes: async () => {
    throw new Error('this test does not list your custom themes');
  },
  readTheme: async () => {
    throw new Error('this test does not read your custom themes');
  },
  writeTheme: async () => {
    throw new Error('this test does not change your custom themes');
  },
};

export interface MySettingsAnswer extends StandInAnswer {
  readonly state: string | string[] | undefined;
  readonly json: unknown;
}

function withJson(answer: StandInAnswer): MySettingsAnswer {
  return {
    ...answer,
    state: answer.headers[LOCAL_ENDPOINT_STATE_HEADER],
    json: answer.body === '' ? undefined : JSON.parse(answer.body),
  };
}

export async function readMySettings(page: PageSession): Promise<MySettingsAnswer> {
  return withJson(await page.request({ path: LOCAL_ME_SETTINGS_PATH }));
}

export async function mySettingsOf(page: PageSession): Promise<LocalMySettings> {
  const answer = await readMySettings(page);
  if (answer.status !== 200) throw new Error(`the read answered ${answer.status}: ${answer.body}`);
  return LocalMySettingsSchema.parse(answer.json);
}

export async function changeMySettings(
  page: PageSession,
  body: string | Buffer,
): Promise<MySettingsAnswer> {
  return withJson(
    await page.request({
      method: 'PATCH',
      path: LOCAL_ME_SETTINGS_PATH,
      headers: { 'content-type': 'application/json' },
      body,
    }),
  );
}

export interface SettingsStream {
  readonly socket: WebSocket;
  next(): Promise<void>;
}

export async function openSettingsStream(endpoint: LocalEndpointValue): Promise<SettingsStream> {
  const opened = await openPageSocket(endpoint, { path: LOCAL_ENDPOINT_EVENTS_PATH });
  if (opened.kind !== 'open') throw new Error(`the event stream was refused (${opened.status})`);
  const waiting = new Set<() => void>();
  opened.socket.on('message', (data) => {
    const { type } = JSON.parse(String(data)) as { readonly type: string };
    if (type !== LOCAL_ENDPOINT_EVENT_TYPES.settingsChanged) return;
    for (const heard of waiting) heard();
  });
  return {
    socket: opened.socket,
    next: () =>
      new Promise<void>((resolve, reject) => {
        const heard = () => {
          waiting.delete(heard);
          opened.socket.off('close', closed);
          resolve();
        };
        const closed = () => {
          waiting.delete(heard);
          reject(new Error('the event stream closed before settings was sent'));
        };
        waiting.add(heard);
        opened.socket.once('close', closed);
      }),
  };
}
