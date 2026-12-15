import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { cloudCheckedReleaseVersion } from '@inkeep/openknowledge-core/constants/product';
import type { AgentEnvironment } from './identity.ts';

export function cloudAppVersionHeaders(
  env: AgentEnvironment = process.env,
): Readonly<Record<string, string>> {
  const version = cloudCheckedReleaseVersion(env);
  return version === undefined ? {} : { [CLOUD_REQUEST_HEADER.appVersion]: version };
}
