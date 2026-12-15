import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReadAgainSignals } from '@/lib/data/clients/clients';
import type { DeviceSettingsClient } from '@/lib/data/clients/device-settings-client';
import { clients } from '@/lib/data/clients/installed-clients';
import { refreshReads } from '@/lib/data/query-client';
import { browserDeviceSettings } from './browser-device-settings';
import { moveBrowserChoicesToDevice } from './device-choices';
import { DEVICE_SETTINGS_KEY, deviceSettingsReadOptions } from './device-settings';
import { type DeviceSettingsPlace, SettingsRoot } from './settings-root';

export function DeviceSettingsHost({ children }: { readonly children: ReactNode }) {
  const connections = clients();
  if (connections.thisComputer === null) return children;
  return (
    <MountedDeviceSettings
      client={connections.thisComputer.deviceSettings}
      signals={connections.signals}
    >
      {children}
    </MountedDeviceSettings>
  );
}

function MountedDeviceSettings({
  client,
  signals,
  children,
}: {
  readonly client: DeviceSettingsClient;
  readonly signals: ReadAgainSignals;
  readonly children: ReactNode;
}) {
  const unavailable = useSyncExternalStore(client.subscribeAvailability, client.isUnavailable);
  const place: DeviceSettingsPlace = { computer: 'device', client, unavailable };
  const queries = useQueryClient();
  const { data: answer, dataUpdatedAt: answeredAt } = useQuery(deviceSettingsReadOptions(place));
  useEffect(
    () =>
      signals.subscribe((signal) => {
        if (signal === 'resync' || signal === 'settings')
          refreshReads(queries, [DEVICE_SETTINGS_KEY]);
      }),
    [signals, queries],
  );
  const moving = useRef(false);
  const readWhileMoving = useRef(false);
  const [moveAgain, setMoveAgain] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: answeredAt and moveAgain rerun the move on each fresh read, including one equal to the last or one that landed while a move was in flight.
  useEffect(() => {
    if (answer === undefined) return;
    if (moving.current) {
      readWhileMoving.current = true;
      return;
    }
    moving.current = true;
    moveBrowserChoicesToDevice(client, answer)
      .then(
        (wrote) => {
          if (wrote) refreshReads(queries, [DEVICE_SETTINGS_KEY]);
        },
        (error: unknown) => {
          console.warn('[device-choices] moving browser choices onto this Mac failed:', error);
        },
      )
      .finally(() => {
        moving.current = false;
        if (!readWhileMoving.current) return;
        readWhileMoving.current = false;
        setMoveAgain((count) => count + 1);
      });
  }, [answer, answeredAt, moveAgain, client, queries]);
  return <SettingsRoot place={place}>{children}</SettingsRoot>;
}

export function BrowserDeviceSettingsHost({ children }: { readonly children: ReactNode }) {
  const queries = useQueryClient();
  const { place } = browserDeviceSettings;
  useQuery(deviceSettingsReadOptions(place));
  useEffect(() => {
    const refresh = () => refreshReads(queries, [DEVICE_SETTINGS_KEY]);
    const stop = browserDeviceSettings.subscribe(refresh);
    refresh();
    return stop;
  }, [queries]);
  return <SettingsRoot place={place}>{children}</SettingsRoot>;
}
