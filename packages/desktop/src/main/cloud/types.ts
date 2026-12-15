import type { CloudSignOutOutcome } from '@inkeep/openknowledge-core/desktop-bridge';

export interface CloudWindowSpec {
  readonly origin: string;
  readonly projectId: string;
  readonly projectUrl: string;
  readonly issuer?: string;
  readonly projectName: string;
}

export function isCloudBrainKey(key: string): boolean {
  return key.startsWith('https://') || key.startsWith('http://');
}

export interface CloudRuntime {
  signOutOrigin(origin: string): Promise<CloudSignOutOutcome>;
}

export interface CloudWindowLookup {
  cloudWindowSpec(webContentsId: number | undefined): CloudWindowSpec | null;
}
