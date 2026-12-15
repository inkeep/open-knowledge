import { LOCAL_ENDPOINT_HOST, localEndpointContract } from '@inkeep/openknowledge-core/local-api';
import { createContractClient } from '@inkeep/openknowledge-core/public-api/contract-client';
import {
  DEVICE_SETTINGS,
  type DeviceSettingsList,
  type SettingsChange,
} from '@inkeep/openknowledge-core/settings';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { decodeSettingsResponse } from '../settings-reads';
import type { CloudFetch } from './clients';
import type { LocalEndpointSource } from './desktop-clients';

export function createDeviceSettingsClient(
  send: CloudFetch,
  closingPageSend: CloudFetch,
  endpoint: LocalEndpointSource,
) {
  const connect = (fetch: CloudFetch) =>
    createContractClient(
      { device: localEndpointContract.device },
      {
        connection: { connectionType: APP_CONNECTION_TYPE },
        origin: `https://${LOCAL_ENDPOINT_HOST}`,
        fetch,
        validation: 'except-outputs',
      },
    ).device.settings;
  const api = connect(send);
  const closingPage = connect(closingPageSend);
  return {
    isUnavailable: () => endpoint.current().state === 'unavailable',
    subscribeAvailability: (notify: () => void) => endpoint.subscribe(notify),
    read: async (signal?: AbortSignal) =>
      decodeSettingsResponse(
        DEVICE_SETTINGS,
        await api.get(undefined, { signal }),
        'device.settings.get',
      ),
    change: async (change: SettingsChange<DeviceSettingsList>, closing: boolean) =>
      decodeSettingsResponse(
        DEVICE_SETTINGS,
        await (closing ? closingPage : api).update(change),
        'device.settings.update',
      ),
  };
}

export type DeviceSettingsClient = ReturnType<typeof createDeviceSettingsClient>;

export interface DeviceSettingsPlace {
  readonly computer: 'device';
  readonly unavailable: boolean;
  readonly client: DeviceSettingsClient;
}
