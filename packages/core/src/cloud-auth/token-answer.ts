import type { AppCloudToken } from '../cloud-token-protocol.ts';
import { NATIVE_SIGN_IN_RESOURCE_PATH } from '../constants/cloud.ts';
import type { FederatedMcpPointer } from '../federated-mcp-pointer.ts';
import { accountTokenOrThrow } from './account-token.ts';
import type { AccountToken, NativeAccountAuth as FrontDoorAuth } from './native-account-auth.ts';

const QUIET = { interactive: false } as const;

export interface CloudTokenAnswerDeps {
  readonly readPointer: () => FederatedMcpPointer | undefined;
  readonly frontDoor: Pick<FrontDoorAuth, 'apiToken'>;
}

function answered(token: AccountToken | null): AppCloudToken | null {
  return token && { token: token.accessToken, expiresAt: token.expiresAt };
}

export function cloudTokenAnswer({
  readPointer,
  frontDoor,
}: CloudTokenAnswerDeps): (resource: string) => Promise<AppCloudToken | null> {
  return async (resource) => {
    const origin = new URL(resource).origin;
    if (resource === `${origin}${NATIVE_SIGN_IN_RESOURCE_PATH}`)
      return answered(accountTokenOrThrow(await frontDoor.apiToken(origin, QUIET)));
    const pointer = readPointer();
    if (!pointer) return null;
    const frontDoorOrigin = new URL(pointer.resource).origin;
    if (resource === `${new URL(pointer.issuer).origin}/v1`)
      return answered(accountTokenOrThrow(await frontDoor.apiToken(frontDoorOrigin, QUIET)));
    return null;
  };
}

export function cloudTokenReject({
  readPointer,
  frontDoor,
}: {
  readonly readPointer: CloudTokenAnswerDeps['readPointer'];
  readonly frontDoor: Pick<FrontDoorAuth, 'rejectToken'>;
}): (resource: string, token: string) => void {
  return (resource, token) => {
    const pointer = readPointer();
    if (!pointer) return;
    const origin = new URL(pointer.resource).origin;
    if (resource !== pointer.resource && resource !== `${new URL(pointer.issuer).origin}/v1`)
      return;
    frontDoor.rejectToken(origin, token);
  };
}
