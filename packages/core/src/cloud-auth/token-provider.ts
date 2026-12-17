import { DEV_LOOPBACK_HOSTS } from '../cloud-brain-url.ts';
import type { AppTokenResult } from '../cloud-token-protocol.ts';
import { NATIVE_SIGN_IN_RESOURCE_PATH } from '../constants/cloud.ts';
import { ISOLATED_PROFILE } from '../constants/isolated-profile.ts';
import type { FederatedMcpPointer } from '../federated-mcp-pointer.ts';
import type { NativeAccountAuth as FrontDoorAuth } from './native-account-auth.ts';

export function createCloudTokenProvider(
  frontDoor: Pick<FrontDoorAuth, 'accountTokenResult'>,
  api?: {
    readonly readPointer: () => FederatedMcpPointer | undefined;
  },
) {
  return async (resource: string): Promise<AppTokenResult> => {
    let url: URL;
    try {
      url = new URL(resource);
    } catch {
      return { kind: 'bad-request' };
    }
    if (ISOLATED_PROFILE && url.origin !== ISOLATED_PROFILE.cloudOrigin)
      return { kind: 'bad-request' };
    if (
      !(
        url.protocol === 'https:' ||
        (url.protocol === 'http:' && DEV_LOOPBACK_HOSTS.has(url.hostname))
      )
    )
      return { kind: 'bad-request' };
    try {
      let origin = url.origin;
      const apiRequest = resource !== `${origin}${NATIVE_SIGN_IN_RESOURCE_PATH}`;
      if (apiRequest) {
        if (!api || resource !== `${origin}/v1`) return { kind: 'bad-request' };
        const pointer = api.readPointer();
        if (!pointer) return { kind: 'signed-out' };
        if (resource !== `${new URL(pointer.issuer).origin}/v1`) return { kind: 'bad-request' };
        origin = new URL(pointer.resource).origin;
      }
      const result = await frontDoor.accountTokenResult(origin);
      if (result.kind === 'sign-in-required') return { kind: 'signed-out' };
      if (result.kind !== 'token') return { kind: result.kind };
      const token = result.token;
      if (apiRequest && resource !== `${new URL(token.issuer).origin}/v1`)
        return { kind: 'unavailable' };
      const { accessToken, expiresAt, accountId } = token;
      if (!accessToken || !Number.isFinite(expiresAt)) return { kind: 'unavailable' };
      return {
        kind: 'token',
        token: accountId
          ? { token: accessToken, expiresAt, accountId }
          : { token: accessToken, expiresAt },
      };
    } catch {
      return { kind: 'unavailable' };
    }
  };
}
