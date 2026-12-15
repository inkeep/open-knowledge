export { shellBrainPath } from '@/lib/cloud-brain-path';

export function leavesBrain(pathname: string, brainPath: string): boolean {
  return pathname !== brainPath && !pathname.startsWith(`${brainPath}/`);
}

export function workspaceHomePath(workspace: string): string {
  return `/${workspace}`;
}

export function workspaceSettingsPath(workspace: string, section: string): string {
  return `/${workspace}/~/settings/${section}`;
}
