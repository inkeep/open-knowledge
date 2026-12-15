import type * as z from 'zod';
import { LOCAL_BRAIN_ALIAS } from '../public-api-values.ts';
import type { ResourceId } from '../resource-id-format.ts';

export type DeviceBrainId = ResourceId<'brain'> & z.$brand<'brain-host:device'>;

export type CloudBrainId = ResourceId<'brain'> & z.$brand<'brain-host:cloud'>;

export type CloudServer = string & z.$brand<'cloud-server'>;

export interface CloudAccountRef {
  readonly server: CloudServer;
  readonly accountId: string;
}

export type BrainIdentity =
  | { readonly host: 'device'; readonly brainId: DeviceBrainId }
  | { readonly host: 'cloud'; readonly server: CloudServer; readonly brainId: CloudBrainId };

export type PlaceRef =
  | { readonly host: 'device' }
  | { readonly host: 'cloud'; readonly account: CloudAccountRef; readonly workspaceId: string };

export type CloudPlaceRef = Extract<PlaceRef, { readonly host: 'cloud' }>;

export type BrainRef =
  | { readonly host: 'device'; readonly brainId: DeviceBrainId }
  | {
      readonly host: 'cloud';
      readonly account: CloudAccountRef;
      readonly workspaceId: string;
      readonly brainId: CloudBrainId;
    };

export function parseDeviceBrainId(value: string): DeviceBrainId | undefined {
  return value === '' ? undefined : (value as DeviceBrainId);
}

export function parseCloudBrainId(value: string): CloudBrainId | undefined {
  return value === '' ? undefined : (value as CloudBrainId);
}

export function parseCloudServer(value: string): CloudServer | undefined {
  const url = URL.parse(value);
  return url !== null && (url.protocol === 'https:' || url.protocol === 'http:')
    ? (url.origin as CloudServer)
    : undefined;
}

export function identityOf(brain: BrainRef): BrainIdentity {
  switch (brain.host) {
    case 'device':
      return { host: 'device', brainId: brain.brainId };
    case 'cloud':
      return { host: 'cloud', server: brain.account.server, brainId: brain.brainId };
  }
}

export function placeOf(brain: BrainRef): PlaceRef {
  switch (brain.host) {
    case 'device':
      return { host: 'device' };
    case 'cloud':
      return { host: 'cloud', account: brain.account, workspaceId: brain.workspaceId };
  }
}

export function brainIdOnWire(
  brain: BrainIdentity | BrainRef,
): typeof LOCAL_BRAIN_ALIAS | CloudBrainId {
  switch (brain.host) {
    case 'device':
      return LOCAL_BRAIN_ALIAS;
    case 'cloud':
      return brain.brainId;
  }
}
