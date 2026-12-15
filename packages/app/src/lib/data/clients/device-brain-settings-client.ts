import { LOCAL_ENDPOINT_HOST, localEndpointContract } from '@inkeep/openknowledge-core/local-api';
import { type BrainRef, brainKey, identityOf } from '@inkeep/openknowledge-core/names';
import { createContractClient } from '@inkeep/openknowledge-core/public-api/contract-client';
import {
  DEVICE_BRAIN_SETTINGS,
  type DeviceBrainSettingsList,
  type SettingsChange,
  type SettingsReading,
} from '@inkeep/openknowledge-core/settings';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { decodeSettingsResponse } from '../settings-reads';
import type { CloudFetch, ReadAgainSignals } from './clients';
import type { LocalEndpointSource } from './desktop-clients';

export interface DeviceBrainSettingsClient {
  read(signal?: AbortSignal): Promise<SettingsReading<DeviceBrainSettingsList>>;
  change(
    change: SettingsChange<DeviceBrainSettingsList>,
    closing: boolean,
  ): Promise<SettingsReading<DeviceBrainSettingsList>>;
  subscribe(notify: () => void): () => void;
  isUnavailable(): boolean;
  subscribeAvailability(notify: () => void): () => void;
}

export interface DeviceBrainSettingsPlace {
  readonly deviceBrain: BrainRef;
  readonly client: DeviceBrainSettingsClient;
  readonly unavailable: boolean;
}

export function createDeviceBrainSettingsClient(
  send: CloudFetch,
  closingPageSend: CloudFetch,
  endpoint: LocalEndpointSource,
  signals: ReadAgainSignals,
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
    ).device.brains.settings;
  const api = connect(send);
  const closingPage = connect(closingPageSend);
  return (brain: BrainRef): DeviceBrainSettingsClient => {
    const params = { brainKey: brainKey(identityOf(brain)) };
    return {
      isUnavailable: () => endpoint.current().state !== 'available',
      subscribeAvailability: (notify) => endpoint.subscribe(notify),
      subscribe: (notify) =>
        signals.subscribe((signal) => {
          if (signal === 'resync' || signal === 'settings') notify();
        }),
      read: async (signal) =>
        decodeSettingsResponse(
          DEVICE_BRAIN_SETTINGS,
          await api.get(params, { signal }),
          'device.brains.settings.get',
        ),
      change: async (body, closing) =>
        decodeSettingsResponse(
          DEVICE_BRAIN_SETTINGS,
          await (closing ? closingPage : api).update({ params, body }),
          'device.brains.settings.update',
        ),
    };
  };
}
