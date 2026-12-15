import { isAbsolute, normalize } from 'node:path';

export function isPlainAbsolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !value.includes('\0') &&
    isAbsolute(value) &&
    normalize(value) === value
  );
}
