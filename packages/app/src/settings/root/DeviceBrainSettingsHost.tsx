import type { BrainRef } from '@inkeep/openknowledge-core/names';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useState, useSyncExternalStore } from 'react';
import type { DeviceBrainSettingsPlace } from '@/lib/data/clients/device-brain-settings-client';
import { clients } from '@/lib/data/clients/installed-clients';
import { refreshReads } from '@/lib/data/query-client';
import { browserDeviceBrainSettings } from './browser-device-brain-settings';
import { deviceBrainSettingsReadOptions } from './device-brain-settings';
import { deviceBrainSettingsKey, SettingsRoot } from './settings-root';

interface Props {
  readonly brain: BrainRef;
  readonly children: ReactNode;
}

export function DeviceBrainSettingsHost({ brain, children }: Props) {
  return (
    <MountedDeviceBrainSettings key={JSON.stringify(deviceBrainSettingsKey(brain))} brain={brain}>
      {children}
    </MountedDeviceBrainSettings>
  );
}

function MountedDeviceBrainSettings({ brain, children }: Props) {
  const [client] = useState(() => {
    const computer = clients().thisComputer;
    if (computer) return computer.deviceBrainSettings(brain);
    if (brain.host === 'cloud') return browserDeviceBrainSettings(brain);
    throw new Error('A local brain has a desktop settings client.');
  });
  const unavailable = useSyncExternalStore(client.subscribeAvailability, client.isUnavailable);
  const place: DeviceBrainSettingsPlace = { deviceBrain: brain, client, unavailable };
  const queries = useQueryClient();
  useQuery({ ...deviceBrainSettingsReadOptions(place), refetchOnMount: 'always' });
  useEffect(
    () => client.subscribe(() => refreshReads(queries, [deviceBrainSettingsKey(brain)])),
    [brain, client, queries],
  );
  return <SettingsRoot place={place}>{children}</SettingsRoot>;
}
