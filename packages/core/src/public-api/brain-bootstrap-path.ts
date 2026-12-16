export const BRAIN_BOOTSTRAP_PATH = '/v1/brains/{brainId}/bootstrap';
const WORKSPACE_BOOTSTRAP_PATH = '/v1/workspaces/{workspaceId}/brains/{brainId}/bootstrap';
const BOOTSTRAP_PATHS = [BRAIN_BOOTSTRAP_PATH, WORKSPACE_BOOTSTRAP_PATH].map(
  (path) => new RegExp(`${path.replace(/\{[^}]+\}/g, '[^/]+')}$`),
);

export function isBrainBootstrapPath(pathname: string): boolean {
  return BOOTSTRAP_PATHS.some((path) => path.test(pathname));
}

export function brainBootstrapPath(brainId: string, workspaceId?: string): string {
  const path = BRAIN_BOOTSTRAP_PATH.replace('{brainId}', encodeURIComponent(brainId));
  return workspaceId === undefined
    ? path
    : WORKSPACE_BOOTSTRAP_PATH.replace('{brainId}', encodeURIComponent(brainId)).replace(
        '{workspaceId}',
        encodeURIComponent(workspaceId),
      );
}
