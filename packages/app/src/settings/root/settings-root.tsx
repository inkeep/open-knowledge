import {
  type BrainIdentity,
  type BrainRef,
  brainKey,
  identityOf,
} from '@inkeep/openknowledge-core/names';
import type { BrainCapabilityList, PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { createContext, type ReactNode, use } from 'react';
import type { DeviceBrainSettingsPlace } from '@/lib/data/clients/device-brain-settings-client';
import type { DeviceSettingsPlace } from '@/lib/data/clients/device-settings-client';
import type { PersonalSettingsPlace } from '@/lib/data/clients/personal-settings-client';
import { accountRoot, DEVICE_ROOT } from '@/lib/data/query-roots';

export type { DeviceSettingsPlace } from '@/lib/data/clients/device-settings-client';
export type { PersonalSettingsPlace } from '@/lib/data/clients/personal-settings-client';

export interface BrainConnection {
  readonly api: PublicApiClient;
  readonly brainId: string;
}

export type ConnectBrain = (
  brain: BrainIdentity,
  closingPage?: boolean,
) => Promise<BrainConnection>;

type DeviceBrain = Extract<BrainIdentity, { readonly host: 'device' }>;
type CloudBrain = Extract<BrainIdentity, { readonly host: 'cloud' }>;

export type BrainSettingsPlace =
  | {
      readonly brain: DeviceBrain;
      readonly accountId?: never;
      readonly connect: ConnectBrain;
      readonly capabilities?: never;
    }
  | {
      readonly brain: CloudBrain;
      readonly accountId: string;
      readonly connect: ConnectBrain;
      readonly capabilities?: BrainCapabilityList;
    };

export type SettingsPlace =
  | BrainSettingsPlace
  | PersonalSettingsPlace
  | DeviceSettingsPlace
  | DeviceBrainSettingsPlace;

export function deviceBrainSettingsKey(brain: BrainRef): readonly string[] {
  const root = brain.host === 'device' ? DEVICE_ROOT : accountRoot(brain.account);
  return [root, 'device-brain-settings', brainKey(identityOf(brain))];
}

export function settingsPlaceKey(place: SettingsPlace): readonly string[] {
  if ('deviceBrain' in place) return deviceBrainSettingsKey(place.deviceBrain);
  if ('computer' in place) return [DEVICE_ROOT];
  if ('person' in place)
    return [place.person === 'device' ? DEVICE_ROOT : accountRoot(place.person)];
  return place.accountId === undefined
    ? [DEVICE_ROOT, brainKey(place.brain)]
    : [
        accountRoot({ server: place.brain.server, accountId: place.accountId }),
        brainKey(place.brain),
      ];
}

export function connectSettingsPlace(place: BrainSettingsPlace | null): Promise<BrainConnection> {
  return place === null
    ? Promise.reject(new Error('No brain is known for these settings yet.'))
    : place.connect(place.brain);
}

export interface SettingsPlaces {
  readonly brain: BrainSettingsPlace | null;
  readonly account: PersonalSettingsPlace | null | undefined;
  readonly device: DeviceSettingsPlace | null;
  readonly deviceBrain: DeviceBrainSettingsPlace | null;
}

const SettingsRootContext = createContext<SettingsPlaces>({
  brain: null,
  account: undefined,
  device: null,
  deviceBrain: null,
});

export function useSettingsPlaces(): SettingsPlaces {
  return use(SettingsRootContext);
}

interface SettingsRootProps {
  readonly place: SettingsPlace | null;
  readonly children: ReactNode;
}

export function SettingsPlaceProvider({ place, children }: SettingsRootProps) {
  const inherited = useSettingsPlaces();
  const places: SettingsPlaces =
    place === null
      ? { ...inherited, brain: null, deviceBrain: null, account: inherited.account ?? null }
      : 'deviceBrain' in place
        ? { ...inherited, deviceBrain: place }
        : 'person' in place
          ? { ...inherited, account: place }
          : 'computer' in place
            ? { ...inherited, device: place }
            : { ...inherited, brain: place };
  return <SettingsRootContext value={places}>{children}</SettingsRootContext>;
}

export function SettingsRoot({ place, children }: SettingsRootProps) {
  return (
    <SettingsPlaceProvider
      key={place === null ? '' : JSON.stringify(settingsPlaceKey(place))}
      place={place}
    >
      {children}
    </SettingsPlaceProvider>
  );
}

export function useKnownSettingsPlace(): BrainSettingsPlace | null {
  return useSettingsPlaces().brain;
}

export function useSettingsPlace(): BrainSettingsPlace {
  const place = useKnownSettingsPlace();
  if (place === null)
    throw new Error('A setting is changed inside a SettingsRoot that knows its brain.');
  return place;
}
