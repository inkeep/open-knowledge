import { isCloudBrainPath } from '../cloud-brain-url.ts';

export const CLOUD_STARTUP_ROUTE = {
  operationId: 'brains_startup_get',
  path: '/v1/brains/{brainId}/startup',
  workspacePath: '/v1/workspaces/{workspaceId}/brains/{brainId}/startup',
} as const;

export function cloudStartupPath(brainPath: string): string {
  const segments = brainPath.split('/');
  const workspaceId = segments[1];
  const brainId = segments[2];
  if (segments.length !== 3 || !workspaceId || !brainId)
    throw new Error('The startup address must name one brain.');
  const path = isCloudBrainPath(brainPath)
    ? CLOUD_STARTUP_ROUTE.path
    : CLOUD_STARTUP_ROUTE.workspacePath.replace('{workspaceId}', encodeURIComponent(workspaceId));
  return path.replace('{brainId}', encodeURIComponent(brainId));
}
