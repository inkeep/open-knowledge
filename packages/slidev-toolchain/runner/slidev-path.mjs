import nodePath from 'node:path';

export const slidevPackageRoot = (packageJsonPath, path = nodePath) =>
  path.dirname(packageJsonPath).split(path.sep).join('/');
