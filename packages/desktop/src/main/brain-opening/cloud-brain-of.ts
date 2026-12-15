import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import {
  type CloudBrainId,
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';

export function cloudBrainOf(
  brainUrl: string,
): { readonly server: CloudServer; readonly brainId: CloudBrainId } | null {
  const parts = parseCloudBrainUrl(brainUrl);
  if (parts === null) return null;
  const server = parseCloudServer(parts.origin);
  const brainId = parseCloudBrainId(parts.projectId);
  return server === undefined || brainId === undefined ? null : { server, brainId };
}
