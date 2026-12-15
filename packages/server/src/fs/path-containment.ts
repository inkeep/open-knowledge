import * as nativePath from 'node:path';

export function isRelativePathOutsideRoot(path: string, syntax: 'native' | 'posix'): boolean {
  const pathApi = syntax === 'posix' ? nativePath.posix : nativePath;
  return pathApi.isAbsolute(path) || path === '..' || path.startsWith(`..${pathApi.sep}`);
}
