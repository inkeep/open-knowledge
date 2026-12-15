import { DESKTOP_PRODUCTS, type PackagedDesktopProductName } from '@inkeep/openknowledge-core';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';

export const NO_CLOUD_SERVER_AT_START =
  'This app has no valid OpenKnowledge Cloud server configured, so it does not start. Set OK_CLOUD_ORIGIN to the Cloud server it signs in to.';

export interface StartWithCloudServerDeps {
  readonly variant: PackagedDesktopProductName;
  readonly configuredOrigin: () => string | undefined;
  readonly refuse: (message: string) => void;
  readonly start: () => Promise<void>;
}

export async function startWithCloudServer(deps: StartWithCloudServerDeps): Promise<void> {
  if (
    DESKTOP_PRODUCTS[deps.variant].backgroundHost &&
    parseCloudServer(deps.configuredOrigin() ?? '') === undefined
  ) {
    deps.refuse(NO_CLOUD_SERVER_AT_START);
    return;
  }
  await deps.start();
}
