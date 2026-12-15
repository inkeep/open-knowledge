import { ATOMIC_TEMP_PATH_RE } from './atomic-temp-name.ts';

export function isAppleDoubleSidecarPath(relPath: string): boolean {
  return relPath.slice(relPath.lastIndexOf('/') + 1).startsWith('._');
}

export function isTransientName(relPath: string): boolean {
  return isAppleDoubleSidecarPath(relPath) || ATOMIC_TEMP_PATH_RE.test(relPath);
}
