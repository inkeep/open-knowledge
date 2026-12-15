import { portableNameKey } from '@inkeep/openknowledge-core/case-fold';

export { portableNameKey };

export const PORTABLE_NAME_VERSION = 1;

export function portablePathKey(path: string): string {
  return path.split('/').map(portableNameKey).join('/');
}
