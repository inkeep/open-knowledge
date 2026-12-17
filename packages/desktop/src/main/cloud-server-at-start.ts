import { DESKTOP_PRODUCTS, type InstalledDesktopProductName } from '@inkeep/openknowledge-core';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';

export const NO_CLOUD_SERVER_AT_START =
  'This app has no valid OpenKnowledge Cloud server configured, so it does not start. Set OK_CLOUD_ORIGIN to the Cloud server it signs in to.';

export interface StartWithCloudServerDeps {
  readonly variant: InstalledDesktopProductName;
  readonly configuredOrigin: () => string | undefined;
  readonly refuse: (message: string) => void;
  readonly start: () => Promise<void>;
}

export async function startWithCloudServer(deps: StartWithCloudServerDeps): Promise<void> {
  const origin = deps.configuredOrigin()?.trim();
  if (
    !(deps.variant === 'oss' && !origin) &&
    DESKTOP_PRODUCTS[deps.variant].backgroundHost &&
    parseCloudServer(origin ?? '') === undefined
  ) {
    deps.refuse(NO_CLOUD_SERVER_AT_START);
    return;
  }
  await deps.start();
}

export function acceptSecondInstance(
  service: { kind: 'device' } | { kind: 'configured'; server: string } | undefined,
  data: unknown,
): boolean {
  if (typeof data !== 'object' || data === null || !('explicitOrigin' in data)) return true;
  if (data.explicitOrigin === null) return service?.kind === 'device';
  if (typeof data.explicitOrigin !== 'string') return false;
  return service?.kind === 'configured' && parseCloudServer(data.explicitOrigin) === service.server;
}
