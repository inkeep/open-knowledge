import { posix } from 'node:path';

export const BRAIN_ROOT = '/brain';
export const PREVIOUS_PROJECT_ROOT = '/project';

export function currentMountPath(path: string): string | undefined {
  if (!path.startsWith('/')) return undefined;
  const normalized = posix.normalize(path);
  if (normalized !== PREVIOUS_PROJECT_ROOT && !normalized.startsWith(`${PREVIOUS_PROJECT_ROOT}/`))
    return undefined;
  return `${BRAIN_ROOT}${normalized.slice(PREVIOUS_PROJECT_ROOT.length)}`;
}
