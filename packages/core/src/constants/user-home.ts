import { currentDesktopProduct, userHomeDisplayPath } from './product.ts';

const MANAGED_BIN_DIRNAME = 'bin';

export function posixOpenKnowledgeManagedBinDir(
  homeDir: string,
  userHomeDirName: string = currentDesktopProduct().userHomeDirName,
): string {
  const base = homeDir.replace(/\/+/g, '/').replace(/\/+$/, '');
  return `${base}/${userHomeDirName}/${MANAGED_BIN_DIRNAME}`;
}

export function openKnowledgeUserHomeDisplayPath(...segments: string[]): string {
  return userHomeDisplayPath(currentDesktopProduct(), ...segments);
}
