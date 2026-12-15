import {
  type BrainIdentity,
  type BrainRef,
  type CloudAccountRef,
  CloudAccountRefSchema,
  CloudBrainIdentitySchema,
  CloudBrainIdSchema,
  type CloudPlaceRef,
  CloudPlaceRefSchema,
  DeviceBrainIdSchema,
} from '@inkeep/openknowledge-core/names';

export const CLOUD_SERVER = 'https://app.example';

export const ACCOUNT: CloudAccountRef = CloudAccountRefSchema.parse({
  server: CLOUD_SERVER,
  accountId: 'acct_one',
});

type CloudBrainIdentity = Extract<BrainIdentity, { readonly host: 'cloud' }>;
type DeviceBrainIdentity = Extract<BrainIdentity, { readonly host: 'device' }>;
type CloudBrainRef = Extract<BrainRef, { readonly host: 'cloud' }>;

export function workspace(workspaceId: string): CloudPlaceRef {
  return CloudPlaceRefSchema.parse({ host: 'cloud', account: ACCOUNT, workspaceId });
}

export function brainId(n: number): string {
  return `3f2504e0-4f89-41d3-9a0c-${n.toString().padStart(12, '0')}`;
}

export function localBrain(n: number): DeviceBrainIdentity {
  return { host: 'device', brainId: DeviceBrainIdSchema.parse(brainId(n)) };
}

export function cloudBrain(n: number): CloudBrainIdentity {
  return CloudBrainIdentitySchema.parse({
    host: 'cloud',
    server: CLOUD_SERVER,
    brainId: brainId(n),
  });
}

export function localBrainRef(n: number): BrainRef {
  return localBrain(n);
}

export function cloudBrainRef(n: number, workspaceId = 'ws_one'): CloudBrainRef {
  return {
    host: 'cloud',
    account: ACCOUNT,
    workspaceId,
    brainId: CloudBrainIdSchema.parse(brainId(n)),
  };
}
