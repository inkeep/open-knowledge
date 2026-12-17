import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import type { LocalEndpointClient } from '@inkeep/openknowledge-core/local-api';
import type { BrainRef, CloudAccountRef, CloudServer } from '@inkeep/openknowledge-core/names';
import type {
  PublicApiClient,
  PublicApiClientOptions,
} from '@inkeep/openknowledge-core/public-api';
import type { DeviceBrainSettingsClient } from './device-brain-settings-client';
import type { DeviceSettingsClient } from './device-settings-client';
import type { PersonalSettingsClient } from './personal-settings-client';

export type CloudBrainRef = Extract<BrainRef, { readonly host: 'cloud' }>;

export type DeviceBrainRef = Extract<BrainRef, { readonly host: 'device' }>;

export type CloudFetch = NonNullable<PublicApiClientOptions['fetch']>;

export interface CloudTransport {
  readonly origin: CloudServer;
  readonly basePath?: `/${string}`;
  readonly fetch: CloudFetch;
}

export interface CloudClients {
  readonly api: PublicApiClient;
  readonly closingPage: PublicApiClient;
  readonly transport: CloudTransport;
}

export interface LocalBrainTransport {
  readonly origin: string;
  readonly fetch: NonNullable<PublicApiClientOptions['fetch']>;
}

export interface LocalBrainClients {
  readonly api: PublicApiClient;
  readonly closingPage: PublicApiClient;
  readonly transport: LocalBrainTransport;
}

export type RelayedCollaborationSocketClass = new (
  url: string | URL,
) => EventTarget & {
  binaryType: BinaryType;
  readonly readyState: number;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
};

export interface BackgroundProcessState {
  current(): BackgroundHostStatus | null;
  subscribe(listener: () => void): () => void;
}

export interface StartAtLoginOffered {
  current(): boolean | undefined;
  subscribe(listener: () => void): () => void;
}

export interface ThisComputerClients {
  readonly api: LocalEndpointClient;
  readonly deviceSettings: DeviceSettingsClient;
  deviceBrainSettings(brain: BrainRef): DeviceBrainSettingsClient;
  readonly personalSettings: PersonalSettingsClient;
  brain(brain: DeviceBrainRef): LocalBrainClients;
  readonly backgroundProcess: BackgroundProcessState;
  readonly startAtLoginOffered: StartAtLoginOffered;
  readonly relayedCollaborationSocket: RelayedCollaborationSocketClass;
}

export type SessionAnswer =
  | { readonly status: 'signed-out' }
  | { readonly status: 'signed-in'; readonly account: CloudAccountRef };

export interface SessionReader {
  read(signal: AbortSignal): Promise<SessionAnswer>;
}

export type ReadAgainSignal = 'account' | 'brains' | 'settings' | 'resync';

export interface ReadAgainSignals {
  subscribe(listener: (signal: ReadAgainSignal) => void): () => void;
}

export type Clients = DeviceClients | ConfiguredClients;

export interface DeviceClients {
  readonly kind: 'device';
  readonly cloudServer: null;
  readonly thisComputer: ThisComputerClients;
  readonly signals: ReadAgainSignals;
}
export interface ConfiguredClients {
  readonly kind: 'configured';
  readonly cloudServer: CloudServer;
  account(account: CloudAccountRef): CloudClients;
  cloudBrain(brain: CloudBrainRef): CloudClients;
  readonly thisComputer: ThisComputerClients | null;
  readonly session: SessionReader;
  readonly signals: ReadAgainSignals;
}
