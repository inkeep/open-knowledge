import type { AccountTokenResult, NativeAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import { readFederatedMcpPointer } from '@inkeep/openknowledge-core/server';

export interface CliSignIn {
  apiToken(origin: string): Promise<AccountTokenResult>;
}

export type SyncFrontDoor = Pick<NativeAccountAuth, 'apiToken'>;

export function appAccountOwnsSync(home: string): boolean {
  return readFederatedMcpPointer(home) !== undefined;
}

export function cliSyncFrontDoor(home: string, signIn: () => Promise<CliSignIn>): SyncFrontDoor {
  return {
    apiToken: async (origin) => {
      if (appAccountOwnsSync(home)) return { kind: 'signed-out' };
      return (await signIn()).apiToken(origin);
    },
  };
}
